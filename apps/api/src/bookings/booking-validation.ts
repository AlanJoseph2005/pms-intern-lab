import {
  MAX_STAY_NIGHTS,
  MAX_BOOKING_HORIZON_DAYS,
} from "@pms/contracts"

import {
  todayIn,
  addDays,
  nightsBetween,
  isValidStay,
} from "@pms/domain"

import { DomainError } from "../common/domain-error"

function isCalendarDate(value: string): boolean {
  const date = new Date(`${value}T00:00:00Z`)

  return (
    !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
  )
}

export function validateBookingDates(
  checkIn: string,
  checkOut: string,
  timeZone: string,
): void {
  const errors: { path: string; message: string }[] = []

  const today = todayIn(timeZone)
  const maxDate = addDays(today, MAX_BOOKING_HORIZON_DAYS)

  if (!isCalendarDate(checkIn)) {
    errors.push({
      path: "checkIn",
      message: "Invalid calendar date",
    })
  }

  if (!isCalendarDate(checkOut)) {
    errors.push({
      path: "checkOut",
      message: "Invalid calendar date",
    })
  }

  if (errors.length === 0) {
    if (!isValidStay({ from: checkIn, to: checkOut })) {
      errors.push({
        path: "checkOut",
        message: "Checkout must be after check-in",
      })
    }

    if (checkIn < today) {
      errors.push({
        path: "checkIn",
        message: "Check-in cannot be in the past",
      })
    }

    if (nightsBetween(checkIn, checkOut) > MAX_STAY_NIGHTS) {
      errors.push({
        path: "checkOut",
        message: `Stay cannot exceed ${MAX_STAY_NIGHTS} nights`,
      })
    }

    if (checkIn > maxDate) {
      errors.push({
        path: "checkIn",
        message: `Booking horizon cannot exceed ${MAX_BOOKING_HORIZON_DAYS} days`,
      })
    }
  }

  if (errors.length > 0) {
    throw new DomainError(
      "validation_error",
      "Request failed validation",
      422,
      errors,
    )
  }
}