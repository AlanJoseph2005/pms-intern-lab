# Implementation Notes

## 1. Overview

The objective of this implementation was to improve the reliability and consistency of the hotel booking system, particularly when multiple booking requests arrive concurrently.

The implementation addresses the three seeded defects and adds booking lifecycle management, maintenance blocks, OTA webhook processing, guest deduplication, idempotency and audit logging.

## 2. Seeded Defects

### D1 — Incorrect Date Overlap

The original overlap function treated both ends of a stay as inclusive. This incorrectly marked the checkout date as occupied.

I corrected the overlap condition to follow the half-open interval `[check_in, check_out)`.

This allows a new guest to check in on the same day that another guest checks out.

### D2 — Invalid Booking Dates

I introduced booking date validation in `booking-validation.ts` to reject:

- Invalid calendar dates.
- Inverted and zero-night stays.
- Check-in dates in the past.
- Stays exceeding 30 nights.
- Check-in dates beyond the 365-day booking horizon.

The limits are imported from `@pms/contracts`. The current date is calculated using the property's timezone rather than the server's UTC date.

Invalid booking dates return HTTP 422 with field-level validation errors.

### D3 — Concurrent Booking Race Condition

The original implementation checked room availability before inserting a booking without protecting the complete operation.

I introduced a PostgreSQL transaction-level advisory lock in `booking-lock.ts`.

The availability check, room allocation, guest lookup, booking insertion and audit event insertion are performed within a transaction.

Concurrent requests for the same property are serialized, preventing multiple requests from independently allocating the same available room.

Unavailable rooms return HTTP 409 instead of an unexpected database error.

## 3. Answers to the Required Questions

### Q1. Why is SELECT FOR UPDATE not enough when choosing a free room?

`SELECT FOR UPDATE` locks existing rows returned by a query. However, when checking whether a room has an overlapping booking, the query may return no rows.

If two transactions simultaneously find no overlapping bookings, neither transaction has locked a booking row that prevents the other from inserting a new reservation.

It is possible to lock existing room rows using `SELECT FOR UPDATE`, but all competing operations must consistently follow that locking strategy.

In my implementation, I used a property-level transaction advisory lock through `lockProperty()` in `booking-lock.ts`.

This ensures that booking creation, OTA updates, maintenance operations and booking state changes use a common locking mechanism.

The lock is automatically released when the transaction commits or rolls back.

### Q2. What happens if the process crashes between inserting the bookings row and the booking_events row?

Both operations are performed within the same database transaction.

If the process crashes after inserting the booking but before inserting its audit event, the uncommitted transaction is rolled back when the database connection terminates.

Therefore, a booking cannot be committed without its corresponding creation event through this transaction.

The same approach is used for booking state transitions.

If the transaction commits successfully but the response is lost, an idempotent retry can retrieve the stored booking response instead of creating another booking.

### Q3. How does a stale hold get released if no cron job runs?

I implemented lazy hold expiration in `hold-expiry.ts`.

The `releaseExpiredHolds()` function identifies held bookings whose expiration time has passed.

It changes their status to cancelled, clears the expiration timestamp, increments the booking version and records a cancellation event in `booking_events`.

This function is invoked during relevant booking, availability, maintenance and channel operations.

When a guest attempts to confirm an expired hold, the system rejects the confirmation with HTTP 409.

The expiration update is committed before returning the conflict response, allowing the room to become available again.

This approach does not require a background cron job. An expired hold may remain in the database until a relevant request triggers cleanup.

### Q4. If the service already checks availability, why is the exclusion constraint still necessary?

Application-level availability checks alone cannot provide a complete database-level guarantee.

A programming error, another application or a direct database operation could bypass the application's locking mechanism.

The PostgreSQL exclusion constraint provides an additional layer of protection by rejecting overlapping active bookings for the same room.

I retained both existing constraints:

- `bookings_no_overlap`
- `room_blocks_no_overlap`

The application-level checks provide meaningful conflict responses, while the database constraints protect the underlying data.

PostgreSQL exclusion violations are handled as HTTP 409 conflicts.

## 4. Additional Features Implemented

### Booking Lifecycle

Implemented confirmation, cancellation, check-in, check-out and no-show operations using the existing booking state machine.

Invalid transitions return HTTP 409 with the allowed transitions. Repeated actions that already reached their requested state do not create unnecessary state changes.

### Maintenance Blocks

Maintenance blocks are checked against active bookings and existing maintenance blocks.

The booking allocation logic also excludes rooms with overlapping maintenance blocks.

Both operations use the same property-level locking mechanism.

### OTA Webhook Processing

Implemented signed channel webhook processing using HMAC-SHA256 verification against the raw request body.

The implementation supports:

- Duplicate event detection.
- Retry handling.
- Parking events for bookings that do not yet exist.
- Synchronous replay of parked events after booking creation.
- Ignoring stale modifications on cancelled bookings.
- Concurrent room allocation.
- Appropriate HTTP responses for unavailable rooms and invalid signatures.

### Guest Deduplication

A shared guest lookup function is used by both direct booking and channel booking operations.

Existing guests are identified using their email address or phone number. Email addresses are normalized before comparison.

### Idempotency

The direct booking endpoint supports the `Idempotency-Key` header.

The request hash and booking response are stored within the booking transaction.

Repeated requests with the same key and equivalent input return the stored booking response. Reusing the key with different input returns HTTP 409.

### Availability and Audit Logging

The availability endpoint uses the same half-open date overlap logic and considers both active bookings and maintenance blocks.

Expired holds are released before availability is calculated.

Booking creation and state changes write corresponding audit records to `booking_events` within the same transaction.

## 5. Concurrency Guarantees

The implementation is designed to provide the following guarantees when requests follow the implemented service paths:

- Concurrent requests cannot independently allocate the same room.
- Booking creation and its audit event are committed atomically.
- Repeated idempotent booking requests do not create additional bookings.
- Duplicate OTA event IDs do not apply the same reservation operation twice.
- Maintenance blocks and active bookings cannot overlap through the implemented API operations.
- Availability calculations are consistent with the room allocation logic at the time of the request.

These guarantees depend on all relevant operations following the same transaction and locking strategy.

## 6. Limitations and What Can Break These Guarantees

- Property-level locking serializes operations within a property. This simplifies concurrency control but may reduce throughput under heavy traffic.
- Direct database modifications or future services that bypass the advisory lock may violate application-level guarantees.
- The existing exclusion constraints protect overlaps within their respective tables but do not independently enforce conflicts between bookings and maintenance blocks.
- Lazy hold expiration depends on incoming requests. It does not provide immediate background cleanup when the system is idle.
- Availability represents the inventory at the time of calculation. It does not reserve a room for a future request.
- Guest deduplication depends on the supplied email address or phone number and the current single-property locking strategy.
- Webhook signatures are verified, but a separate timestamp freshness window is not enforced.
- The hidden acceptance tests were not available locally, so their results cannot be guaranteed.

## 7. Testing and Verification

The three seeded defects were reproduced before making changes.

After implementation, the original demonstration script produced the following results:

| Test | Before | After |
|---|---|---|
| Date availability | 2, 2, 2 | 2, 3, 4 |
| Inverted dates | HTTP 500 | HTTP 422 |
| Zero-night stay | HTTP 201 | HTTP 422 |
| Concurrent direct bookings | 3 successful, 2 conflicts, 3 server errors | 3 successful, 5 conflicts, 0 server errors |

### OTA Last-Room Concurrency Test

Six simultaneous OTA requests competed for the last available SUITE room.

Results:

- HTTP 200 applied: 1
- HTTP 409 sold_out: 5
- HTTP 500: 0

### Additional Local Verification

Local testing also covered booking lifecycle operations, expired holds, maintenance conflicts, guest deduplication, idempotent requests and mock channel scenarios.

Five concurrent direct requests using the same idempotency key returned one unique booking ID.

The existing automated test suite completed with:

- Domain tests: 4 passed.
- API tests: 2 passed.
- Failed tests: 0.

Project-wide type checking and build were also completed.

## 8. Development Environment

The project was developed on Windows using VS Code, Node.js, pnpm and PostgreSQL.

Native PostgreSQL was used instead of Docker because of a local WSL startup issue. The existing database schema and migrations were retained.

The local database configuration was supplied through the `.env` file, which is excluded from version control.

## 9. Conclusion

The implementation improves booking consistency through transaction-based operations, property-level advisory locking, database exclusion constraints, idempotency and audit logging.

The original seeded defects were corrected, and local concurrency testing demonstrated that competing requests receive appropriate conflict responses without producing server errors.