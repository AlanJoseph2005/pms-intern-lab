import { and, eq, lte, sql } from "drizzle-orm"
import { bookings, bookingEvents } from "@pms/db"
import type { BookingTransaction } from "./booking-lock"

export async function releaseExpiredHolds(
  tx: BookingTransaction,
  propertyId: number,
) {
  const now = new Date()

  const expired = await tx
    .update(bookings)
    .set({
      status: "cancelled",
      holdExpiresAt: null,
      updatedAt: now,
      version: sql`${bookings.version} + 1`,
    })
    .where(
      and(
        eq(bookings.propertyId, propertyId),
        eq(bookings.status, "hold"),
        lte(bookings.holdExpiresAt, now),
      ),
    )
    .returning()

  for (const booking of expired) {
    await tx.insert(bookingEvents).values({
      bookingId: booking.id,
      propertyId,
      type: "cancelled",
      actor: "system",
      payload: {
        from: "hold",
        to: "cancelled",
        reason: "hold_expired",
      },
    })
  }

  return expired
}