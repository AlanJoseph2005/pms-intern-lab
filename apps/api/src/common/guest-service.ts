import { eq, or, sql } from "drizzle-orm"
import { guests } from "@pms/db"
import type { BookingTransaction } from "./booking-lock"

interface GuestInput {
  name: string
  email?: string
  phone?: string
}

export async function findOrCreateGuest(
  tx: BookingTransaction,
  input: GuestInput,
): Promise<number> {
  const email = input.email?.trim().toLowerCase()
  const phone = input.phone?.trim()

  if (email || phone) {
    const [existing] = await tx
      .select()
      .from(guests)
      .where(
        or(
          email
            ? sql`lower(${guests.email}) = ${email}`
            : undefined,
          phone
            ? eq(guests.phone, phone)
            : undefined,
        ),
      )
      .orderBy(guests.id)
      .limit(1)

    if (existing) {
      return existing.id
    }
  }

  const [guest] = await tx
    .insert(guests)
    .values({
      name: input.name,
      email: email ?? null,
      phone: phone ?? null,
    })
    .returning()

  return guest!.id
}