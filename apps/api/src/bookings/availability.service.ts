
import { Inject, Injectable } from "@nestjs/common"
import { and, eq, inArray } from "drizzle-orm"

import {
  addDays,
  eachNight,
  overlaps,
  occupyingStatuses,
} from "@pms/domain"

import type { Database } from "@pms/db"

import {
  bookings,
  roomBlocks,
  rooms,
  roomTypes,
  properties,
} from "@pms/db"

import { DRIZZLE } from "../db.module"
import { DomainError } from "../common/domain-error"
import { lockProperty } from "../common/booking-lock"
import { releaseExpiredHolds } from "../common/hold-expiry"

export interface DayAvailability {
  date: string
  total: number
  available: number
}

@Injectable()
export class AvailabilityService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
  ) {}

  async forRange(
    roomTypeId: number,
    from: string,
    to: string,
  ): Promise<DayAvailability[]> {

    const [property] = await this.db
      .select()
      .from(properties)
      .limit(1)

    if (!property) {
      throw new DomainError(
        "property_missing",
        "No property configured",
        500,
      )
    }

    return this.db.transaction(async (tx) => {

      // Use the same lock as booking creation
      await lockProperty(tx, property.id)

      // Release expired holds
      await releaseExpiredHolds(tx, property.id)

      // Validate room category
      const type = await tx.query.roomTypes.findFirst({
        where: and(
          eq(roomTypes.id, roomTypeId),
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

      // Find rooms belonging to the property and category
      const candidates = await tx
        .select({ id: rooms.id })
        .from(rooms)
        .where(
          and(
            eq(rooms.propertyId, property.id),
            eq(rooms.roomTypeId, roomTypeId),
            eq(rooms.status, "in_service"),
          ),
        )

      const ids = candidates.map((c) => c.id)

      if (ids.length === 0) {
        return eachNight(from, to).map((date) => ({
          date,
          total: 0,
          available: 0,
        }))
      }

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

      return eachNight(from, to).map((night) => {
        const day = {
          from: night,
          to: addDays(night, 1),
        }

        const busy = new Set<number>()

        for (const stay of stays) {
          if (stay.roomId === null) continue

          if (
            overlaps(day, {
              from: stay.checkIn,
              to: stay.checkOut,
            })
          ) {
            busy.add(stay.roomId)
          }
        }

        for (const block of blocks) {
          if (
            overlaps(day, {
              from: block.startsOn,
              to: block.endsOn,
            })
          ) {
            busy.add(block.roomId)
          }
        }

        return {
          date: night,
          total: ids.length,
          available: Math.max(
            0,
            ids.length - busy.size,
          ),
        }
      })
    })
  }
}
