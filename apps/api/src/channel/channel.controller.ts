
import {
  Body,
  Controller,
  Headers,
  Inject,
  Param,
  Post,
  Req,
  Res,
  type RawBodyRequest,
} from "@nestjs/common"

import type {
  FastifyRequest,
  FastifyReply,
} from "fastify"

import { channelEvent } from "@pms/contracts"
import { ChannelService } from "./channel.service"
import { verifyChannelSignature } from "./channel-signature"
import { DomainError } from "../common/domain-error"

@Controller("webhooks")
export class ChannelController {
  constructor(
    @Inject(ChannelService)
    private readonly service: ChannelService,
  ) {}

  @Post("channel/:code")
  async inbound(
    @Param("code") code: string,
    @Body() body: unknown,
    @Headers("x-channel-timestamp") timestamp: string,
    @Headers("x-channel-signature") signature: string,
    @Req() request: RawBodyRequest<FastifyRequest>,
    @Res() reply: FastifyReply,
  ) {
    try {
      verifyChannelSignature(
        request.rawBody,
        timestamp,
        signature,
      )

      const event = channelEvent.parse(body)

      const result = await this.service.ingest(
        code,
        event,
      )

      if (result === "sold_out") {
        return reply.status(409).send({
          error: "sold_out",
        })
      }

      if (result === "parked") {
        return reply.status(202).send({
          status: "parked",
        })
      }

      return reply.status(200).send({
        status: result,
      })
    } catch (error) {
      if (
        error instanceof DomainError &&
        error.code === "invalid_signature"
      ) {
        return reply.status(401).send({
          error: "invalid_signature",
        })
      }

      // Translate database exclusion conflicts
      let current: unknown = error
      const visited = new Set<unknown>()

      while (
        current !== null &&
        typeof current === "object" &&
        !visited.has(current)
      ) {
        visited.add(current)

        const pg = current as {
          code?: string
          cause?: unknown
        }

        if (pg.code === "23P01") {
          return reply.status(409).send({
            error: "sold_out",
          })
        }

        current = pg.cause
      }

      throw error
    }
  }
}
