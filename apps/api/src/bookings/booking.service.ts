
import { createHash } from "node:crypto"
import { Inject, Injectable } from "@nestjs/common"
import { and, desc, eq, inArray, sql } from "drizzle-orm"

import type {
  CreateBookingInput,
  CreateBlockInput,
  BookingAction,
  BookingStatus,
} from "@pms/contracts"

import { HOLD_TTL_MINUTES } from "@pms/contracts"
import type { Database } from "@pms/db"

import {
  bookingEvents,
  bookings,
  channels,
  guests,
  properties,
  roomBlocks,
  roomTypes,
  rooms,
  idempotencyKeys,
} from "@pms/db"

import {
  nightsBetween,
  overlaps,
  occupyingStatuses,
  allowedTransitions,
  canTransition,
} from "@pms/domain"

import { DomainError } from "../common/domain-error"
import { DRIZZLE } from "../db.module"
import { validateBookingDates } from "./booking-validation"
import { releaseExpiredHolds } from "../common/hold-expiry"
import { createRoomBlock } from "./room-block"
import { findOrCreateGuest } from "../common/guest-service"

import {
  lockProperty,
  type BookingTransaction,
} from "../common/booking-lock"

@Injectable()
export class BookingService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
  ) {}

  // Create a new booking with optional idempotency
  async createBooking(
    input: CreateBookingInput,
    idempotencyKey?: string,
  ) {
    const property = await this.property()

    const key = idempotencyKey?.trim()

    if (
      idempotencyKey !== undefined &&
      (!key || key.length > 200)
    ) {
      throw new DomainError(
        "validation_error",
        "Invalid Idempotency-Key",
        422,
        [{
          path: "Idempotency-Key",
          message: "Key must contain 1 to 200 characters",
        }],
      )
    }

    const scope = `booking:create:${property.id}`

    const requestHash = createHash("sha256")
      .update(JSON.stringify(input))
      .digest("hex")

    const channelCode =
      input.source === "walkin" ? "walkin" : "direct"

    const channel = await this.channel(channelCode)

    if (!channel) {
      throw new DomainError(
        "channel_unknown",
        "Channel not configured",
        500,
      )
    }

    return this.db.transaction(async (tx) => {
      await lockProperty(tx, property.id)

      // Check whether this request was already completed
      if (key) {
        const [previous] = await tx
          .select()
          .from(idempotencyKeys)
          .where(eq(idempotencyKeys.key, key))

        if (previous) {
          if (
            previous.scope !== scope ||
            previous.requestHash !== requestHash
          ) {
            throw new DomainError(
              "idempotency_conflict",
              "Idempotency-Key already used with a different request",
              409,
            )
          }

          return previous.responseBody
        }
      }

      // Validate new requests only
      validateBookingDates(
        input.checkIn,
        input.checkOut,
        property.timezone,
      )

      await releaseExpiredHolds(tx, property.id)

      const type = await tx.query.roomTypes.findFirst({
        where: and(
          eq(roomTypes.id, input.roomTypeId),
          eq(roomTypes.propertyId, property.id),
        ),
      })

      if (!type) {
        throw new DomainError(
          "not_found",
          "Room category not found",
          404,
        )
      }

      const room = await this.findFreeRoom(
        tx,
        property.id,
        input.roomTypeId,
        input.checkIn,
        input.checkOut,
      )

      if (!room) {
        throw new DomainError(
          "room_unavailable",
          "No room of that category is free for those dates",
          409,
        )
      }

      // Reuse existing guest when possible
      const guestId = await findOrCreateGuest(
        tx,
        input.guest,
      )

      const holdExpiresAt = input.hold
        ? new Date(Date.now() + HOLD_TTL_MINUTES * 60_000)
        : null

      const [booking] = await tx
        .insert(bookings)
        .values({
          propertyId: property.id,
          roomId: room.id,
          roomTypeId: input.roomTypeId,
          guestId,
          channelId: channel.id,
          checkIn: input.checkIn,
          checkOut: input.checkOut,
          status: input.hold ? "hold" : "confirmed",
          adults: input.adults,
          children: input.children,
          rateCents:
            type.baseRateCents *
            nightsBetween(input.checkIn, input.checkOut),
          currency: property.currency,
          holdExpiresAt,
          notes: input.notes ?? null,
        })
        .returning()

      await tx.insert(bookingEvents).values({
        bookingId: booking!.id,
        propertyId: property.id,
        type: "created",
        actor:
          input.source === "channel"
            ? "channel"
            : "front-desk",
        payload: {
          status: booking!.status,
          roomId: room.id,
        },
      })

      // Read the complete response inside the transaction
      const response = await this.getById(
        booking!.id,
        tx,
      )

      // Convert Date objects to their JSON representation
      const responseBody = JSON.parse(
        JSON.stringify(response),
      )

      // Save the response atomically with the booking
      if (key) {
        await tx.insert(idempotencyKeys).values({
          key,
          scope,
          requestHash,
          responseStatus: 201,
          responseBody,
        })
      }

      return responseBody
    })
  }

  async createBlock(input: CreateBlockInput) {
    return createRoomBlock(this.db, input)
  }

  // Handle booking state transitions
  async transitionBooking(
    id: string,
    action: BookingAction,
    reason?: string,
  ) {
    const property = await this.property()

    const targets: Record<BookingAction, BookingStatus> = {
      confirm: "confirmed",
      cancel: "cancelled",
      "check-in": "checked_in",
      "check-out": "checked_out",
      "no-show": "no_show",
    }

    const target = targets[action]

    const result = await this.db.transaction(async (tx) => {
      await lockProperty(tx, property.id)

      const [booking] = await tx
        .select()
        .from(bookings)
        .where(
          and(
            eq(bookings.id, id),
            eq(bookings.propertyId, property.id),
          ),
        )

      if (!booking) {
        throw new DomainError(
          "not_found",
          "Booking not found",
          404,
        )
      }

      const expired = await releaseExpiredHolds(
        tx,
        property.id,
      )

      const wasExpired = expired.some(
        (item) => item.id === id,
      )

      if (wasExpired && action === "confirm") {
        return {
          error: new DomainError(
            "hold_expired",
            "The booking hold has expired",
            409,
          ),
        }
      }

      const current: BookingStatus = wasExpired
        ? "cancelled"
        : (booking.status as BookingStatus)

      if (current === target) {
        return { error: null }
      }

      if (!canTransition(current, target)) {
        return {
          error: new DomainError(
            "invalid_transition",
            `Cannot transition from ${current} to ${target}`,
            409,
            {
              current,
              requested: target,
              allowed: allowedTransitions[current],
            },
          ),
        }
      }

      await tx
        .update(bookings)
        .set({
          status: target,
          holdExpiresAt: null,
          updatedAt: new Date(),
          version: sql`${bookings.version} + 1`,
        })
        .where(eq(bookings.id, id))

      await tx.insert(bookingEvents).values({
        bookingId: id,
        propertyId: property.id,
        type: target,
        actor: "front-desk",
        payload: {
          from: current,
          to: target,
          reason: reason ?? null,
        },
      })

      return { error: null }
    })

    if (result.error) {
      throw result.error
    }

    return this.getById(id)
  }

  // List bookings
  async list(filters: {
    from?: string
    to?: string
    status?: string
  }) {
    const where = []

    if (filters.status) {
      where.push(eq(bookings.status, filters.status))
    }

    if (filters.from && filters.to) {
      where.push(
        sql`daterange(
          ${bookings.checkIn},
          ${bookings.checkOut},
          '[)'
        ) && daterange(
          ${filters.from},
          ${filters.to},
          '[)'
        )`,
      )
    }

    const rows = await this.db
      .select({
        booking: bookings,
        guestName: guests.name,
        roomNumber: rooms.number,
        roomTypeCode: roomTypes.code,
        channelCode: channels.code,
      })
      .from(bookings)
      .innerJoin(guests, eq(guests.id, bookings.guestId))
      .leftJoin(rooms, eq(rooms.id, bookings.roomId))
      .innerJoin(
        roomTypes,
        eq(roomTypes.id, bookings.roomTypeId),
      )
      .innerJoin(
        channels,
        eq(channels.id, bookings.channelId),
      )
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(bookings.checkIn))
      .limit(500)

    return rows.map((r) => ({
      ...r.booking,
      guestName: r.guestName,
      roomNumber: r.roomNumber,
      roomTypeCode: r.roomTypeCode,
      channelCode: r.channelCode,
    }))
  }

  // Retrieve booking using either the database or transaction
  async getById(
    id: string,
    executor: Database | BookingTransaction = this.db,
  ) {
    const [row] = await executor
      .select({
        booking: bookings,
        guestName: guests.name,
        roomNumber: rooms.number,
        roomTypeCode: roomTypes.code,
        channelCode: channels.code,
      })
      .from(bookings)
      .innerJoin(guests, eq(guests.id, bookings.guestId))
      .leftJoin(rooms, eq(rooms.id, bookings.roomId))
      .innerJoin(
        roomTypes,
        eq(roomTypes.id, bookings.roomTypeId),
      )
      .innerJoin(
        channels,
        eq(channels.id, bookings.channelId),
      )
      .where(eq(bookings.id, id))

    if (!row) {
      throw new DomainError(
        "not_found",
        "Booking not found",
        404,
      )
    }

    return {
      ...row.booking,
      guestName: row.guestName,
      roomNumber: row.roomNumber,
      roomTypeCode: row.roomTypeCode,
      channelCode: row.channelCode,
    }
  }

  // Find an available room
  private async findFreeRoom(
    tx: BookingTransaction,
    propertyId: number,
    roomTypeId: number,
    checkIn: string,
    checkOut: string,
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

    if (candidates.length === 0) {
      return null
    }

    const ids = candidates.map((c) => c.id)

    const [stays, blocks] = await Promise.all([
      tx
        .select({
          roomId: bookings.roomId,
          checkIn: bookings.checkIn,
          checkOut: bookings.checkOut,
        })
        .from(bookings)
        .where(
          and(
            inArray(bookings.roomId, ids),
            inArray(bookings.status, occupyingStatuses),
          ),
        ),

      tx
        .select({
          roomId: roomBlocks.roomId,
          startsOn: roomBlocks.startsOn,
          endsOn: roomBlocks.endsOn,
        })
        .from(roomBlocks)
        .where(inArray(roomBlocks.roomId, ids)),
    ])

    const wanted = {
      from: checkIn,
      to: checkOut,
    }

    return (
      candidates.find(
        (room) =>
          !(
            stays.some(
              (s) =>
                s.roomId === room.id &&
                overlaps(wanted, {
                  from: s.checkIn,
                  to: s.checkOut,
                }),
            ) ||
            blocks.some(
              (b) =>
                b.roomId === room.id &&
                overlaps(wanted, {
                  from: b.startsOn,
                  to: b.endsOn,
                }),
            )
          ),
      ) ?? null
    )
  }

  private async property() {
    const [row] = await this.db
      .select()
      .from(properties)
      .limit(1)

    if (!row) {
      throw new DomainError(
        "property_missing",
        "No property configured",
        500,
      )
    }

    return row
  }

  private async channel(code: string) {
    const [row] = await this.db
      .select()
      .from(channels)
      .where(eq(channels.code, code))

    return row ?? null
  }

  async eventsFor(bookingId: string) {
    return this.db
      .select()
      .from(bookingEvents)
      .where(eq(bookingEvents.bookingId, bookingId))
      .orderBy(bookingEvents.createdAt)
  }
}
