import { sql } from "drizzle-orm"
import type { Database } from "@pms/db"

export type BookingTransaction = Parameters<
  Parameters<Database["transaction"]>[0]
>[0]

export async function lockProperty(
  tx: BookingTransaction,
  propertyId: number,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(1001, ${propertyId}::integer)`
  )
}