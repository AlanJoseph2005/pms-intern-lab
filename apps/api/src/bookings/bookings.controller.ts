
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  ParseUUIDPipe,
} from "@nestjs/common"

import {
  availabilityQuery,
  createBookingInput,
  listBookingsQuery,
  bookingAction,
  transitionInput,
  createBlockInput,
} from "@pms/contracts"

import { AvailabilityService } from "./availability.service"
import { BookingService } from "./booking.service"

@Controller("api")
export class BookingsController {
  constructor(
    @Inject(BookingService)
    private readonly bookings: BookingService,

    @Inject(AvailabilityService)
    private readonly availability: AvailabilityService,
  ) {}

  @Post("bookings")
  @HttpCode(201)
  async create(
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    const input = createBookingInput.parse(body)

    return this.bookings.createBooking(
      input,
      idempotencyKey,
    )
  }

  @Post("bookings/:id/:action")
  @HttpCode(200)
  async action(
    @Param("id", ParseUUIDPipe) id: string,
    @Param("action") action: string,
    @Body() body: unknown,
  ) {
    const parsedAction = bookingAction.parse(action)
    const input = transitionInput.parse(body ?? {})

    return this.bookings.transitionBooking(
      id,
      parsedAction,
      input.reason,
    )
  }

  @Post("room-blocks")
  async createBlock(@Body() body: unknown) {
    const input = createBlockInput.parse(body)
    return this.bookings.createBlock(input)
  }

  @Get("bookings")
  async list(@Query() query: unknown) {
    return this.bookings.list(
      listBookingsQuery.parse(query),
    )
  }

  @Get("availability")
  async availabilityFor(@Query() query: unknown) {
    const q = availabilityQuery.parse(query)

    return this.availability.forRange(
      q.roomTypeId,
      q.from,
      q.to,
    )
  }
}
