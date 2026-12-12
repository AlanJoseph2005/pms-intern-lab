
import { and, eq, inArray } from "drizzle-orm"
import type { CreateBlockInput } from "@pms/contracts"
import type { Database } from "@pms/db"

import {
  bookings,
  rooms,
  roomBlocks,
  properties,
} from "@pms/db"

import {
  overlaps,
  occupyingStatuses,
} from "@pms/domain"

import { DomainError } from "../common/domain-error"
import { lockProperty } from "../common/booking-lock"
import { releaseExpiredHolds } from "../common/hold-expiry"

function isCalendarDate(value: string): boolean {
  const date = new Date(`${value}T00:00:00Z`)

  return (
    !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
  )
}

export async function createRoomBlock(
  db: Database,
  input: CreateBlockInput,
) {
  // Validate maintenance dates
  const errors: { path: string; message: string }[] = []

  if (!isCalendarDate(input.startsOn)) {
    errors.push({
      path: "startsOn",
      message: "Invalid calendar date",
    })
  }

  if (!isCalendarDate(input.endsOn)) {
    errors.push({
      path: "endsOn",
      message: "Invalid calendar date",
    })
  }

  if (input.endsOn <= input.startsOn) {
    errors.push({
      path: "endsOn",
      message: "End date must be after start date",
    })
  }

  if (errors.length > 0) {
    throw new DomainError(
      "validation_error",
      "Request failed validation",
      422,
      errors,
    )
  }

  const [property] = await db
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

  return db.transaction(async (tx) => {
    // Same lock used by booking creation
    await lockProperty(tx, property.id)

    await releaseExpiredHolds(tx, property.id)

    // Verify room belongs to the property
    const [room] = await tx
      .select()
      .from(rooms)
      .where(
        and(
          eq(rooms.id, input.roomId),
          eq(rooms.propertyId, property.id),
        ),
      )

    if (!room) {
      throw new DomainError(
        "not_found",
        "Room not found",
        404,
      )
    }

    const wanted = {
      from: input.startsOn,
      to: input.endsOn,
    }

    // Check existing active bookings
    const stays = await tx
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.roomId, input.roomId),
          inArray(bookings.status, occupyingStatuses),
        ),
      )

    const bookingConflict = stays.some((stay) =>
      overlaps(wanted, {
        from: stay.checkIn,
        to: stay.checkOut,
      }),
    )

    if (bookingConflict) {
      throw new DomainError(
        "room_unavailable",
        "Maintenance block overlaps an active booking",
        409,
      )
    }

    // Check existing maintenance blocks
    const blocks = await tx
      .select()
      .from(roomBlocks)
      .where(eq(roomBlocks.roomId, input.roomId))

    const blockConflict = blocks.some((block) =>
      overlaps(wanted, {
        from: block.startsOn,
        to: block.endsOn,
      }),
    )

    if (blockConflict) {
      throw new DomainError(
        "room_unavailable",
        "Maintenance block overlaps an existing block",
        409,
      )
    }

    // Create maintenance block
    const [block] = await tx
      .insert(roomBlocks)
      .values({
        roomId: input.roomId,
        startsOn: input.startsOn,
        endsOn: input.endsOn,
        reason: input.reason,
        createdBy: "front-desk",
      })
      .returning()

    return block!
  })
}
