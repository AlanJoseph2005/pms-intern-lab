import { createHmac, timingSafeEqual } from "node:crypto"
import { DomainError } from "../common/domain-error"

export function verifyChannelSignature(
  rawBody: Buffer | undefined,
  timestamp: string | undefined,
  signature: string | undefined,
): void {
  const secret =
    process.env.CHANNEL_WEBHOOK_SECRET ?? "dev-shared-secret"

  const invalid = () =>
    new DomainError(
      "invalid_signature",
      "Invalid webhook signature",
      401,
    )

  if (
    !rawBody ||
    !timestamp ||
    !/^\d+$/.test(timestamp) ||
    !signature ||
    !/^sha256=[a-f0-9]{64}$/i.test(signature)
  ) {
    throw invalid()
  }

  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest()

  const received = Buffer.from(signature.slice(7), "hex")

  if (
    received.length !== expected.length ||
    !timingSafeEqual(expected, received)
  ) {
    throw invalid()
  }
}