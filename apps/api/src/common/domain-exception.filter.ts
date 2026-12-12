import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  Logger,
} from "@nestjs/common"

import type { FastifyReply } from "fastify"
import { ZodError } from "zod"
import { DomainError } from "./domain-error"

@Catch()
export class DomainExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(
    DomainExceptionFilter.name,
  )

  catch(exception: unknown, host: ArgumentsHost) {
    const reply = host
      .switchToHttp()
      .getResponse<FastifyReply>()

    // Input validation errors
    if (exception instanceof ZodError) {
      return reply.status(422).send({
        error: "validation_error",
        message: "Request failed validation",
        details: exception.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      })
    }

    // Application-level errors
    if (exception instanceof DomainError) {
      return reply.status(exception.status).send({
        error: exception.code,
        message: exception.message,
        details: exception.details,
      })
    }

    // NestJS HTTP errors
    if (exception instanceof HttpException) {
      const status = exception.getStatus()
      const response = exception.getResponse()

      return reply.status(status).send(
        typeof response === "string"
          ? { error: "http_error", message: response }
          : { error: "http_error", ...(response as object) },
      )
    }

    // Inspect database errors, including wrapped errors
    let current: unknown = exception
    const visited = new Set<unknown>()

    while (
      current !== null &&
      typeof current === "object" &&
      !visited.has(current)
    ) {
      visited.add(current)

      const pg = current as {
        code?: string
        constraint?: string
        constraint_name?: string
        cause?: unknown
      }

      const constraint =
        pg.constraint_name ?? pg.constraint

      // PostgreSQL exclusion constraint violation
      if (
        pg.code === "23P01" &&
        (
          constraint === "bookings_no_overlap" ||
          constraint === "room_blocks_no_overlap"
        )
      ) {
        return reply.status(409).send({
          error: "room_unavailable",
          message: "The room is unavailable for the selected dates",
        })
      }

      current = pg.cause
    }

    // Unexpected errors
    const pg = exception as {
      code?: string
      message?: string
      constraint?: string
    } | null

    this.logger.error(
      `unhandled ${pg?.code ?? "error"} ${
        pg?.constraint ?? ""
      }: ${pg?.message ?? String(exception)}`,
    )

    return reply.status(500).send({
      error: "internal_error",
      message: "Unexpected server error",
    })
  }
}