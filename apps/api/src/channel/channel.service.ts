
import { Inject, Injectable } from "@nestjs/common"
import { and, eq, inArray, sql } from "drizzle-orm"

import {
  channelEvent,
  HOLD_TTL_MINUTES,
  type ChannelEvent,
} from "@pms/contracts"

import type { Database } from "@pms/db"

import {
  bookings,
  bookingEvents,
  channels,
  channelEvents,
  properties,
  roomTypes,
  rooms,
  roomBlocks,
} from "@pms/db"

import {
  nightsBetween,
  overlaps,
  occupyingStatuses,
} from "@pms/domain"

import { DRIZZLE } from "../db.module"
import { DomainError } from "../common/domain-error"

import {
  lockProperty,
  type BookingTransaction,
} from "../common/booking-lock"

import { releaseExpiredHolds } from "../common/hold-expiry"
import { validateBookingDates } from "../bookings/booking-validation"
import { findOrCreateGuest } from "../common/guest-service"

type Property = typeof properties.$inferSelect

type Outcome =
  | "applied"
  | "duplicate"
  | "parked"
  | "ignored"
  | "sold_out"

@Injectable()
export class ChannelService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
  ) {}

  async ingest(
    code: string,
    event: ChannelEvent,
  ): Promise<Outcome> {
    if (!Number.isFinite(Date.parse(event.occurred_at))) {
      throw new DomainError(
        "validation_error",
        "Invalid event timestamp",
        422,
        [{
          path: "occurred_at",
          message: "Invalid timestamp",
        }],
      )
    }

    const [property] = await this.db
      .select()
      .from(properties)
      .limit(1)

    const [channel] = await this.db
      .select()
      .from(channels)
      .where(eq(channels.code, code))

    if (!property || !channel) {
      throw new DomainError(
        "not_found",
        "Property or channel not found",
        404,
      )
    }

    return this.db.transaction(async (tx) => {
      await lockProperty(tx, property.id)
      await releaseExpiredHolds(tx, property.id)

      // Check for duplicate events
      const [existing] = await tx
        .select()
        .from(channelEvents)
        .where(
          and(
            eq(channelEvents.channelId, channel.id),
            eq(channelEvents.eventId, event.event_id),
          ),
        )

      if (existing) return "duplicate"

      // Store the incoming event
      const [stored] = await tx
        .insert(channelEvents)
        .values({
          channelId: channel.id,
          eventId: event.event_id,
          eventType: event.event_type,
          payload: event,
          status: "pending",
        })
        .returning()

      const outcome = await this.applyEvent(
        tx,
        property,
        channel.id,
        event,
      )

      await this.markEvent(tx, stored!.id, outcome)

      // Replay parked events synchronously
      if (
        event.event_type === "reservation.created" &&
        outcome === "applied"
      ) {
        const pending = await tx
          .select()
          .from(channelEvents)
          .where(
            and(
              eq(channelEvents.channelId, channel.id),
              eq(channelEvents.status, "pending"),
            ),
          )
          .orderBy(channelEvents.id)

        const matching = pending
          .map((row) => ({
            row,
            event: channelEvent.parse(row.payload),
          }))
          .filter(
            (item) =>
              item.event.payload.external_ref ===
              event.payload.external_ref,
          )
          .sort(
            (a, b) =>
              Date.parse(a.event.occurred_at) -
              Date.parse(b.event.occurred_at),
          )

        for (const item of matching) {
          let result: Outcome

          try {
            result = await tx.transaction(async (nested) =>
              this.applyEvent(
                nested,
                property,
                channel.id,
                item.event,
                true,
              ),
            )
          } catch (error) {
            if (
              error instanceof DomainError &&
              error.status < 500
            ) {
              result = "ignored"
            } else {
              throw error
            }
          }

          await this.markEvent(
            tx,
            item.row.id,
            result,
          )
        }
      }

      return outcome
    })
  }

  // Update channel event processing status
  private async markEvent(
    tx: BookingTransaction,
    id: number,
    outcome: Outcome,
  ) {
    await tx
      .update(channelEvents)
      .set({
        status:
          outcome === "parked"
            ? "pending"
            : outcome === "sold_out"
              ? "rejected"
              : "processed",

        error:
          outcome === "sold_out"
            ? "sold_out"
            : outcome === "ignored"
              ? "ignored"
              : null,

        processedAt:
          outcome === "parked"
            ? null
            : new Date(),
      })
      .where(eq(channelEvents.id, id))
  }

  // Apply an OTA event
  private async applyEvent(
    tx: BookingTransaction,
    property: Property,
    channelId: number,
    event: ChannelEvent,
    replay = false,
  ): Promise<Outcome> {
    const payload = event.payload

    const [booking] = await tx
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.propertyId, property.id),
          eq(bookings.channelId, channelId),
          eq(bookings.externalRef, payload.external_ref),
        ),
      )

    // CREATE RESERVATION
    if (event.event_type === "reservation.created") {
      if (booking) return "ignored"

      validateBookingDates(
        payload.check_in,
        payload.check_out,
        property.timezone,
      )

      const type = await this.getRoomType(
        tx,
        property.id,
        payload.room_type_code,
      )

      const room = await this.findRoom(
        tx,
        property.id,
        type.id,
        payload.check_in,
        payload.check_out,
      )

      if (!room) return "sold_out"

      // Use shared guest deduplication helper
      const guestId = await findOrCreateGuest(
        tx,
        payload.guest,
      )

      const [created] = await tx
        .insert(bookings)
        .values({
          propertyId: property.id,
          roomId: room.id,
          roomTypeId: type.id,
          guestId,
          channelId,
          externalRef: payload.external_ref,
          checkIn: payload.check_in,
          checkOut: payload.check_out,
          status: payload.hold ? "hold" : "confirmed",
          adults: payload.adults ?? 1,
          children: payload.children ?? 0,
          currency: property.currency,

          rateCents:
            type.baseRateCents *
            nightsBetween(
              payload.check_in,
              payload.check_out,
            ),

          holdExpiresAt: payload.hold
            ? new Date(
                Date.now() + HOLD_TTL_MINUTES * 60_000,
              )
            : null,
        })
        .returning()

      await tx.insert(bookingEvents).values({
        bookingId: created!.id,
        propertyId: property.id,
        type: "created",
        actor: "channel",
        payload: {
          eventId: event.event_id,
          occurredAt: event.occurred_at,
          status: created!.status,
          roomId: room.id,
        },
      })

      return "applied"
    }

    // Park events for reservations that do not exist
    if (!booking) return "parked"

    // Prevent cancelled or completed bookings
    // from being modified or resurrected
    if (
      booking.status !== "hold" &&
      booking.status !== "confirmed"
    ) {
      return "ignored"
    }

    // Reject stale events
    if (!replay) {
      const previous = await tx
        .select({
          payload: bookingEvents.payload,
        })
        .from(bookingEvents)
        .where(
          and(
            eq(bookingEvents.bookingId, booking.id),
            eq(bookingEvents.actor, "channel"),
          ),
        )

      const latest = previous.reduce((max, row) => {
        const data = row.payload as {
          occurredAt?: string
        } | null

        const time = Date.parse(
          data?.occurredAt ?? "",
        )

        return Number.isFinite(time)
          ? Math.max(max, time)
          : max
      }, 0)

      if (Date.parse(event.occurred_at) < latest) {
        return "ignored"
      }
    }

    // CANCEL RESERVATION
    if (event.event_type === "reservation.cancelled") {
      await tx
        .update(bookings)
        .set({
          status: "cancelled",
          holdExpiresAt: null,
          updatedAt: new Date(),
          version: sql`${bookings.version} + 1`,
        })
        .where(eq(bookings.id, booking.id))

      await tx.insert(bookingEvents).values({
        bookingId: booking.id,
        propertyId: property.id,
        type: "cancelled",
        actor: "channel",
        payload: {
          eventId: event.event_id,
          occurredAt: event.occurred_at,
          from: booking.status,
          to: "cancelled",
        },
      })

      return "applied"
    }

    // MODIFY RESERVATION
    validateBookingDates(
      payload.check_in,
      payload.check_out,
      property.timezone,
    )

    const type = await this.getRoomType(
      tx,
      property.id,
      payload.room_type_code,
    )

    const room = await this.findRoom(
      tx,
      property.id,
      type.id,
      payload.check_in,
      payload.check_out,
      booking.id,
    )

    if (!room) return "sold_out"

    // Use shared guest deduplication helper
    const guestId = await findOrCreateGuest(
      tx,
      payload.guest,
    )

    await tx
      .update(bookings)
      .set({
        roomId: room.id,
        roomTypeId: type.id,
        guestId,
        checkIn: payload.check_in,
        checkOut: payload.check_out,
        adults: payload.adults ?? booking.adults,
        children: payload.children ?? booking.children,

        rateCents:
          type.baseRateCents *
          nightsBetween(
            payload.check_in,
            payload.check_out,
          ),

        updatedAt: new Date(),
        version: sql`${bookings.version} + 1`,
      })
      .where(eq(bookings.id, booking.id))

    await tx.insert(bookingEvents).values({
      bookingId: booking.id,
      propertyId: property.id,
      type: "modified",
      actor: "channel",
      payload: {
        eventId: event.event_id,
        occurredAt: event.occurred_at,
        previousRoomId: booking.roomId,
        roomId: room.id,
        checkIn: payload.check_in,
        checkOut: payload.check_out,
      },
    })

    return "applied"
  }

  // Retrieve room category
  private async getRoomType(
    tx: BookingTransaction,
    propertyId: number,
    code: string,
  ) {
    const [type] = await tx
      .select()
      .from(roomTypes)
      .where(
        and(
          eq(roomTypes.propertyId, propertyId),
          eq(roomTypes.code, code),
        ),
      )

    if (!type) {
      throw new DomainError(
        "not_found",
        "Room category not found",
        404,
      )
    }

    return type
  }

  // Find an available room
  private async findRoom(
    tx: BookingTransaction,
    propertyId: number,
    roomTypeId: number,
    checkIn: string,
    checkOut: string,
    excludeBookingId?: string,
  ) {
    const candidates = await tx
      .select()
      .from(rooms)
      .where(
        and(
          eq(rooms.propertyId, propertyId),
          eq(rooms.roomTypeId, roomTypeId),
          eq(rooms.status, "in_service"),
        ),
      )
      .orderBy(rooms.id)

    const ids = candidates.map((room) => room.id)

    if (ids.length === 0) return null

    const stays = await tx
      .select()
      .from(bookings)
      .where(
        and(
          inArray(bookings.roomId, ids),
          inArray(
            bookings.status,
            occupyingStatuses,
          ),
        ),
      )

    const blocks = await tx
      .select()
      .from(roomBlocks)
      .where(inArray(roomBlocks.roomId, ids))

    const wanted = {
      from: checkIn,
      to: checkOut,
    }

    return candidates.find((room) => {
      const occupied = stays.some(
        (stay) =>
          stay.id !== excludeBookingId &&
          stay.roomId === room.id &&
          overlaps(wanted, {
            from: stay.checkIn,
            to: stay.checkOut,
          }),
      )

      const blocked = blocks.some(
        (block) =>
          block.roomId === room.id &&
          overlaps(wanted, {
            from: block.startsOn,
            to: block.endsOn,
          }),
      )

      return !occupied && !blocked
    }) ?? null
  }
}
