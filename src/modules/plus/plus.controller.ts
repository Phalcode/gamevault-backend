import { Controller, Get, HttpException, Post, Req, Res } from "@nestjs/common";
import { ApiExcludeController } from "@nestjs/swagger";
import type { Request, Response } from "express";

import { SkipGuards } from "../../decorators/skip-guards.decorator.js";
import { ApiKeyGuard } from "../auth/guards/api-key.guard.js";
import { AuthenticationGuard } from "../auth/guards/authentication.guard.js";
import { AuthorizationGuard } from "../auth/guards/authorization.guard.js";
import { PlusRateLimitError, PlusService } from "./plus.service.js";
import type { PlusLogoutResponse, PlusState } from "./plus.types.js";

/**
 * Same-origin GameVault+ BFF.
 *
 * These routes are public (they are the app's own login surface), must never
 * be reachable cross-origin, and never return a Phalcode token.
 */
@Controller("plus")
@ApiExcludeController()
@SkipGuards([
  AuthenticationGuard.name,
  AuthorizationGuard.name,
  ApiKeyGuard.name,
])
export class PlusController {
  constructor(private readonly plusService: PlusService) {}

  @Get("session")
  async getSession(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PlusState> {
    return this.plusService.sessionState(req, res);
  }

  @Get("auth/start")
  async start(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.plusService.start(req, res);
  }

  @Get("handoff")
  async handoff(@Req() req: Request, @Res() res: Response): Promise<void> {
    const result = await this.plusService.handoff(req, res);
    res
      .status(result.status)
      .type("html")
      .setHeader(
        "Content-Security-Policy",
        `default-src 'none'; script-src 'nonce-${result.nonce}'; style-src 'nonce-${result.nonce}'; base-uri 'none'; frame-ancestors 'none'`,
      )
      .setHeader("Referrer-Policy", "no-referrer")
      .setHeader("Cache-Control", "no-store")
      .send(result.html);
  }

  @Post("recheck")
  async recheck(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PlusState> {
    try {
      return await this.plusService.recheck(req, res);
    } catch (error) {
      if (error instanceof PlusRateLimitError) {
        throw new HttpException(
          { error: "rate_limited", retryAfterMs: error.retryAfterMs },
          429,
        );
      }
      throw error;
    }
  }

  @Post("logout")
  async logout(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PlusLogoutResponse> {
    return this.plusService.logout(req, res);
  }

  @Get("health")
  health(): { status: string } {
    return { status: "ok" };
  }
}
