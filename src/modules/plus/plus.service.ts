import { ForbiddenException, Injectable, Logger } from "@nestjs/common";
import type { Request, Response } from "express";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import {
  BrokerSessionExpiredError,
  BrokerUnavailableError,
  PlusBrokerClient,
} from "./plus-broker.client.js";
import { PlusCookieCodec } from "./plus-cookie.js";
import {
  BROKER_BASE_URL,
  COOKIE_PATH,
  OFFLINE_BACKOFF_MS,
  PLUS_LINKS,
  RECHECK_COOLDOWN_MS,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  SIGNED_OUT_STATE,
  SNAPSHOT_TTL_MS,
  TX_COOKIE,
  TX_TTL_MS,
} from "./plus.constants.js";
import { createPageNonce, handoffPage } from "./plus.pages.js";
import type {
  BrokerExchangeResponse,
  BrokerStateResponse,
  PlusHandoffStatus,
  PlusLogoutResponse,
  PlusSessionPayload,
  PlusState,
} from "./plus.types.js";

export class PlusRateLimitError extends Error {
  constructor(readonly retryAfterMs: number) {
    super("rate_limited");
    this.name = "PlusRateLimitError";
  }
}

export interface PlusHandoffResult {
  status: number;
  html: string;
  nonce: string;
}

/**
 * GameVault+ BFF.
 *
 * It keeps the broker handle and the last licence in an encrypted HttpOnly
 * cookie, so a valid licence keeps working while the server cannot reach
 * Phalcode and across server restarts. No Phalcode token is stored here.
 */
@Injectable()
export class PlusService {
  private readonly logger = new Logger(this.constructor.name);

  constructor(
    private readonly broker: PlusBrokerClient,
    private readonly codec: PlusCookieCodec,
  ) {}

  async start(req: Request, res: Response): Promise<void> {
    const origin = this.resolveOrigin(req);
    if (!origin) {
      const nonce = createPageNonce();
      res
        .status(400)
        .type("html")
        .setHeader(
          "Content-Security-Policy",
          `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'`,
        )
        .setHeader("Referrer-Policy", "no-referrer")
        .setHeader("Cache-Control", "no-store")
        .send(handoffPage("error", "", nonce));
      return;
    }

    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const popup = firstQuery(req, "popup") === "1";

    res.cookie(
      TX_COOKIE,
      this.codec.sealTx({
        v: 1,
        state,
        verifier,
        origin,
        popup,
        createdAt: Date.now(),
      }),
      {
        httpOnly: true,
        sameSite: "lax",
        secure: this.isSecure(req),
        path: COOKIE_PATH,
        maxAge: TX_TTL_MS,
      },
    );

    const brokerUrl = new URL(BROKER_BASE_URL);
    brokerUrl.searchParams.set("app", "gamevault-plus");
    brokerUrl.searchParams.set("origin", origin);
    brokerUrl.searchParams.set("state", state);
    brokerUrl.searchParams.set("challenge", challenge);
    res.redirect(302, brokerUrl.toString());
  }

  async handoff(req: Request, res: Response): Promise<PlusHandoffResult> {
    const tx = this.codec.openTx(this.cookie(req, TX_COOKIE));
    const origin = tx?.origin ?? this.resolveOrigin(req) ?? "";
    const popup = tx?.popup ?? false;
    const oidcError = firstQuery(req, "error");
    const state = firstQuery(req, "state");

    this.clearCookie(res, TX_COOKIE);

    if (oidcError) {
      return this.page(
        oidcError === "cancelled" ? "cancelled" : "error",
        origin,
        200,
        popup,
      );
    }
    if (
      !tx ||
      Date.now() - tx.createdAt > TX_TTL_MS ||
      !timingSafeEqualText(state, tx.state)
    ) {
      return this.page("error", origin, 400, popup);
    }

    const code = firstQuery(req, "code");
    if (!code) return this.page("error", origin, 400, popup);

    try {
      const exchanged = await this.broker.exchange({
        code,
        verifier: tx.verifier,
        state: tx.state,
        app: "gamevault-plus",
        origin: tx.origin,
      });
      const previous = this.readSession(req);
      const payload = this.payloadFromExchange(exchanged, previous, Date.now());
      this.writeSession(req, res, payload);
      return this.page("connected", tx.origin, 200, popup);
    } catch (error) {
      this.logger.warn({
        message: "GameVault+ handoff failed",
        error: error instanceof Error ? error.name : String(error),
      });
      return this.page("error", tx.origin, 400, popup);
    }
  }

  async sessionState(
    req: Request,
    res: Response,
    options: { force?: boolean } = {},
  ): Promise<PlusState> {
    const payload = this.readSession(req);
    if (!payload) return { ...SIGNED_OUT_STATE };

    const now = Date.now();
    this.applyExpiry(payload, now);

    const shouldRefresh =
      options.force === true || this.needsRefresh(payload, now);
    const backingOff =
      !options.force &&
      payload.offlineUntil !== null &&
      payload.offlineUntil > now;
    if (
      !shouldRefresh ||
      backingOff ||
      (!options.force && payload.sessionExpired)
    ) {
      return this.stateFrom(payload, now);
    }

    try {
      const fresh = await this.broker.session(payload.brokerSession);
      this.applyFresh(payload, fresh, now);
    } catch (error) {
      if (error instanceof BrokerSessionExpiredError) {
        payload.sessionExpired = true;
        payload.stale = true;
        payload.error = "session_expired";
      } else if (error instanceof BrokerUnavailableError) {
        payload.stale = true;
        payload.error = this.hasUsableLicence(payload, now)
          ? "offline"
          : "subscription_unavailable";
        payload.offlineUntil = now + OFFLINE_BACKOFF_MS;
      } else {
        this.logger.warn({
          message: "GameVault+ broker check failed",
          error: error instanceof Error ? error.name : String(error),
        });
        payload.stale = true;
        payload.error = this.hasUsableLicence(payload, now)
          ? "offline"
          : "subscription_unavailable";
        payload.offlineUntil = now + OFFLINE_BACKOFF_MS;
      }
    }

    this.writeSession(req, res, payload);
    return this.stateFrom(payload, now);
  }

  async recheck(req: Request, res: Response): Promise<PlusState> {
    this.assertSameOrigin(req);
    const payload = this.readSession(req);
    if (!payload) return { ...SIGNED_OUT_STATE };

    const now = Date.now();
    const elapsed = now - (payload.lastManualCheckAt ?? 0);
    if (elapsed < RECHECK_COOLDOWN_MS) {
      throw new PlusRateLimitError(RECHECK_COOLDOWN_MS - elapsed);
    }
    payload.lastManualCheckAt = now;
    return this.sessionState(req, res, { force: true });
  }

  async logout(req: Request, res: Response): Promise<PlusLogoutResponse> {
    this.assertSameOrigin(req);
    const payload = this.readSession(req);
    let logoutUrl: string | null = null;
    if (payload) {
      logoutUrl = await this.broker.logout(
        payload.brokerSession,
        "/gamevault-plus?plus=logged_out",
      );
    }
    this.clearCookie(res, SESSION_COOKIE);
    this.clearCookie(res, TX_COOKIE);
    return { state: { ...SIGNED_OUT_STATE }, logoutUrl };
  }

  assertSameOrigin(req: Request): void {
    if (req.headers["x-gv-plus"] !== "1") {
      throw new ForbiddenException("missing_csrf_header");
    }
    const origin = req.headers.origin;
    const host = this.requestHost(req);
    if (typeof origin !== "string" || !host) {
      throw new ForbiddenException("invalid_origin");
    }
    try {
      const url = new URL(origin);
      if (url.host.toLowerCase() !== host.toLowerCase()) {
        throw new ForbiddenException("invalid_origin");
      }
    } catch (error) {
      if (error instanceof ForbiddenException) throw error;
      throw new ForbiddenException("invalid_origin");
    }
  }

  private readSession(req: Request): PlusSessionPayload | null {
    return this.codec.openSession(this.cookie(req, SESSION_COOKIE));
  }

  private writeSession(
    req: Request,
    res: Response | undefined,
    payload: PlusSessionPayload,
  ): void {
    if (!res) return;
    res.cookie(SESSION_COOKIE, this.codec.sealSession(payload), {
      httpOnly: true,
      sameSite: "lax",
      secure: this.isSecure(req),
      path: COOKIE_PATH,
      maxAge: SESSION_TTL_MS,
    });
  }

  private clearCookie(res: Response, name: string): void {
    res.clearCookie(name, { path: COOKIE_PATH });
  }

  private payloadFromExchange(
    exchange: BrokerExchangeResponse,
    previous: PlusSessionPayload | null,
    now: number,
  ): PlusSessionPayload {
    const keepCachedLicence =
      exchange.stale &&
      previous !== null &&
      this.hasUsableLicence(previous, now);

    if (keepCachedLicence) {
      const cached = previous as PlusSessionPayload;
      return {
        v: 1,
        brokerSession: exchange.brokerSession,
        displayName: exchange.displayName || cached.displayName,
        entitled: cached.entitled,
        status: cached.status,
        licenseModel: cached.licenseModel,
        currentPeriodStart: cached.currentPeriodStart,
        currentPeriodEnd: cached.currentPeriodEnd,
        checkedAt: cached.checkedAt,
        stale: true,
        error: exchange.error ?? "subscription_unavailable",
        sessionExpired: false,
        offlineUntil: now + OFFLINE_BACKOFF_MS,
        lastManualCheckAt: null,
      };
    }

    return {
      v: 1,
      brokerSession: exchange.brokerSession,
      displayName: exchange.displayName,
      entitled: exchange.entitled,
      status: exchange.status,
      licenseModel: exchange.licenseModel,
      currentPeriodStart: exchange.currentPeriodStart,
      currentPeriodEnd: exchange.currentPeriodEnd,
      checkedAt: exchange.checkedAt,
      stale: exchange.stale,
      error: exchange.error,
      sessionExpired: false,
      offlineUntil: null,
      lastManualCheckAt: null,
    };
  }

  private applyFresh(
    payload: PlusSessionPayload,
    fresh: BrokerStateResponse,
    now: number,
  ): void {
    payload.displayName = fresh.displayName;
    payload.entitled = fresh.entitled;
    payload.status = fresh.status;
    payload.licenseModel = fresh.licenseModel;
    payload.currentPeriodStart = fresh.currentPeriodStart;
    payload.currentPeriodEnd = fresh.currentPeriodEnd;
    payload.checkedAt = fresh.checkedAt || new Date(now).toISOString();
    payload.stale = false;
    payload.error = null;
    payload.sessionExpired = false;
    payload.offlineUntil = null;
  }

  private applyExpiry(payload: PlusSessionPayload, now: number): void {
    if (
      payload.currentPeriodEnd &&
      this.isPast(payload.currentPeriodEnd, now)
    ) {
      payload.entitled = false;
    }
  }

  private needsRefresh(payload: PlusSessionPayload, now: number): boolean {
    if (!payload.checkedAt) return true;
    const checkedAt = Date.parse(payload.checkedAt);
    if (Number.isNaN(checkedAt)) return true;
    return now - checkedAt > SNAPSHOT_TTL_MS;
  }

  private hasUsableLicence(payload: PlusSessionPayload, now: number): boolean {
    if (!payload.entitled) return false;
    if (!payload.currentPeriodEnd) return true;
    return !this.isPast(payload.currentPeriodEnd, now);
  }

  private isPast(value: string, now: number): boolean {
    const timestamp = Date.parse(value);
    return Number.isNaN(timestamp) || timestamp <= now;
  }

  private stateFrom(payload: PlusSessionPayload, now: number): PlusState {
    const entitled =
      payload.entitled &&
      (!payload.currentPeriodEnd ||
        !this.isPast(payload.currentPeriodEnd, now));
    return {
      available: true,
      unavailableReason: null,
      environment: "production",
      linked: true,
      displayName: payload.displayName,
      entitled,
      currentPeriodStart: payload.currentPeriodStart,
      currentPeriodEnd: payload.currentPeriodEnd,
      stale: payload.stale,
      lastCheckedAt: payload.checkedAt,
      error: payload.error,
      links: PLUS_LINKS,
    };
  }

  private page(
    status: PlusHandoffStatus,
    origin: string,
    httpStatus: number,
    popup = false,
  ): PlusHandoffResult {
    const nonce = createPageNonce();
    return {
      status: httpStatus,
      html: handoffPage(status, origin, nonce, popup),
      nonce,
    };
  }

  private resolveOrigin(req: Request): string | null {
    const raw = firstQuery(req, "origin");
    const host = this.requestHost(req);
    if (!host) return null;
    const protocol = this.requestProtocol(req);
    const candidate = raw || `${protocol}://${host}`;
    try {
      const url = new URL(candidate);
      if (url.protocol !== "http:" && url.protocol !== "https:") return null;
      if (
        url.username ||
        url.password ||
        url.pathname !== "/" ||
        url.search ||
        url.hash
      ) {
        return null;
      }
      if (url.host.toLowerCase() !== host.toLowerCase()) return null;
      return url.origin;
    } catch {
      return null;
    }
  }

  private requestHost(req: Request): string | null {
    const forwarded = headerValue(req.headers["x-forwarded-host"]);
    const host = forwarded || req.get("host");
    return host ? host.split(",")[0].trim() : null;
  }

  private requestProtocol(req: Request): string {
    const forwarded = headerValue(req.headers["x-forwarded-proto"]);
    if (forwarded) return forwarded.split(",")[0].trim();
    return req.secure ? "https" : "http";
  }

  private isSecure(req: Request): boolean {
    return this.requestProtocol(req) === "https";
  }

  private cookie(req: Request, name: string): string | undefined {
    const cookies = req.cookies as Record<string, unknown> | undefined;
    const value = cookies?.[name];
    return typeof value === "string" ? value : undefined;
  }
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function firstQuery(req: Request, name: string): string {
  const value = req.query[name];
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return "";
}

function timingSafeEqualText(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  return timingSafeEqual(Buffer.from(left), Buffer.from(right));
}
