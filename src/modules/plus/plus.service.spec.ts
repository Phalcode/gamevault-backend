import { ForbiddenException } from "@nestjs/common";
import type { Request, Response } from "express";

import {
  BrokerSessionExpiredError,
  BrokerUnavailableError,
  PlusBrokerClient,
} from "./plus-broker.client.js";
import { PlusCookieCodec } from "./plus-cookie.js";
import { PlusSecretStore } from "./plus-secret.store.js";
import {
  RECHECK_COOLDOWN_MS,
  SESSION_COOKIE,
  TX_COOKIE,
} from "./plus.constants.js";
import { PlusRateLimitError, PlusService } from "./plus.service.js";
import type {
  BrokerStateResponse,
  PlusSessionPayload,
  PlusTxPayload,
} from "./plus.types.js";

function state(
  overrides: Partial<BrokerStateResponse> = {},
): BrokerStateResponse {
  return {
    displayName: "Alice",
    entitled: true,
    status: "active",
    licenseModel: "subscription",
    currentPeriodStart: "2026-11-01T00:00:00Z",
    currentPeriodEnd: "2099-12-01T00:00:00Z",
    checkedAt: new Date().toISOString(),
    stale: false,
    error: null,
    ...overrides,
  };
}

function payload(
  overrides: Partial<PlusSessionPayload> = {},
): PlusSessionPayload {
  return {
    v: 1,
    brokerSession: "handle",
    displayName: "Alice",
    entitled: true,
    status: "active",
    licenseModel: "subscription",
    currentPeriodStart: "2026-11-01T00:00:00Z",
    currentPeriodEnd: "2099-12-01T00:00:00Z",
    checkedAt: new Date().toISOString(),
    stale: false,
    error: null,
    sessionExpired: false,
    offlineUntil: null,
    lastManualCheckAt: null,
    ...overrides,
  };
}

function tx(overrides: Partial<PlusTxPayload> = {}): PlusTxPayload {
  return {
    v: 1,
    state: "state",
    verifier: "verifier",
    origin: "https://game.example",
    popup: false,
    createdAt: Date.now(),
    ...overrides,
  };
}

function makeReq(
  overrides: Partial<Request> & Record<string, unknown> = {},
): Request {
  const headers: Record<string, string> = {
    host: "game.example",
    origin: "https://game.example",
    "x-gv-plus": "1",
    ...(overrides.headers as Record<string, string> | undefined),
  };
  return {
    cookies: {},
    query: {},
    headers,
    secure: true,
    get(name: string) {
      return headers[name.toLowerCase()];
    },
    ...overrides,
  } as unknown as Request;
}

function makeRes() {
  const res = {
    cookie: vi.fn(),
    clearCookie: vi.fn(),
    redirect: vi.fn(),
    status: vi.fn(),
    type: vi.fn(),
    setHeader: vi.fn(),
    send: vi.fn(),
  };
  res.status.mockReturnValue(res);
  res.type.mockReturnValue(res);
  res.setHeader.mockReturnValue(res);
  return res as unknown as Response & typeof res;
}

function createService() {
  const broker = {
    exchange: vi.fn(),
    session: vi.fn(),
    logout: vi.fn(),
  };
  const codec = new PlusCookieCodec({
    getKey: () => Buffer.alloc(32, 3),
  } as unknown as PlusSecretStore);
  const service = new PlusService(broker as unknown as PlusBrokerClient, codec);
  return { service, broker, codec };
}

describe("PlusService", () => {
  it("starts a login with a transaction cookie and the broker URL", async () => {
    const { service, codec } = createService();
    const req = makeReq({ query: { origin: "https://game.example" } });
    const res = makeRes();

    await service.start(req, res);

    expect(res.cookie).toHaveBeenCalledWith(
      TX_COOKIE,
      expect.any(String),
      expect.objectContaining({ httpOnly: true, path: "/api/plus" }),
    );
    const sealed = res.cookie.mock.calls[0][1] as string;
    const parsed = codec.openTx(sealed);
    expect(parsed?.origin).toBe("https://game.example");
    expect(res.redirect).toHaveBeenCalledWith(
      302,
      expect.stringContaining(
        "https://customer-backend.platform.phalco.de/auth",
      ),
    );
    expect(res.redirect.mock.calls[0][1]).toContain("app=gamevault-plus");
    expect(res.redirect.mock.calls[0][1]).toContain("challenge=");
  });

  it("rejects an origin that does not match the request host", async () => {
    const { service } = createService();
    const req = makeReq({ query: { origin: "https://evil.example" } });
    const res = makeRes();

    await service.start(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.redirect).not.toHaveBeenCalled();
  });

  it("records whether the flow was started in a popup", async () => {
    const { service, codec } = createService();
    const req = makeReq({ query: { popup: "1" } });
    const res = makeRes();

    await service.start(req, res);

    const txCookie = res.cookie.mock.calls.find(
      (call) => call[0] === TX_COOKIE,
    )?.[1] as string | undefined;
    expect(codec.openTx(txCookie)).toEqual(
      expect.objectContaining({ popup: true }),
    );
  });

  it("exchanges a handoff code and caches the licence", async () => {
    const { service, broker, codec } = createService();
    broker.exchange.mockResolvedValue({ ...state(), brokerSession: "handle" });
    const req = makeReq({ query: { code: "code", state: "state" } });
    req.cookies[TX_COOKIE] = codec.sealTx(tx());
    const res = makeRes();

    const result = await service.handoff(req, res);

    expect(result.status).toBe(200);
    expect(result.html).toContain("connected");
    expect(res.cookie).toHaveBeenCalledWith(
      SESSION_COOKIE,
      expect.any(String),
      expect.objectContaining({ httpOnly: true, path: "/api/plus" }),
    );
    expect(res.clearCookie).toHaveBeenCalledWith(TX_COOKIE, {
      path: "/api/plus",
    });
  });

  it("returns a popup handoff page that closes itself", async () => {
    const { service, broker, codec } = createService();
    broker.exchange.mockResolvedValue({ ...state(), brokerSession: "handle" });
    const req = makeReq({ query: { code: "code", state: "state" } });
    req.cookies[TX_COOKIE] = codec.sealTx(tx({ popup: true }));
    const res = makeRes();

    const result = await service.handoff(req, res);

    expect(result.status).toBe(200);
    expect(result.html).toContain("BroadcastChannel");
    expect(result.html).toContain("window.close");
    expect(result.html).not.toContain("window.location.replace");
  });

  it("keeps a valid cached licence when a new login cannot reach Stripe", async () => {
    const { service, broker, codec } = createService();
    broker.exchange.mockResolvedValue({
      ...state({
        entitled: false,
        status: "unavailable",
        licenseModel: null,
        currentPeriodStart: null,
        currentPeriodEnd: null,
      }),
      brokerSession: "new-handle",
      stale: true,
      error: "subscription_unavailable",
    });
    const req = makeReq({ query: { code: "code", state: "state" } });
    req.cookies[TX_COOKIE] = codec.sealTx(tx());
    req.cookies[SESSION_COOKIE] = codec.sealSession(payload());
    const res = makeRes();

    const result = await service.handoff(req, res);
    expect(result.status).toBe(200);

    const sessionCall = res.cookie.mock.calls.find(
      (call) => call[0] === SESSION_COOKIE,
    );
    expect(sessionCall).toBeDefined();
    const cachedReq = makeReq();
    cachedReq.cookies[SESSION_COOKIE] = sessionCall?.[1] as string;
    const stateAfter = await service.sessionState(cachedReq, makeRes());
    expect(stateAfter.entitled).toBe(true);
    expect(stateAfter.stale).toBe(true);
  });

  it("rejects a handoff without a transaction", async () => {
    const { service } = createService();
    const req = makeReq({ query: { code: "code", state: "state" } });
    const res = makeRes();

    const result = await service.handoff(req, res);

    expect(result.status).toBe(400);
    expect(res.cookie).not.toHaveBeenCalledWith(
      SESSION_COOKIE,
      expect.any(String),
      expect.anything(),
    );
  });

  it("keeps a valid cached licence when the broker is offline", async () => {
    const { service, broker, codec } = createService();
    broker.session.mockRejectedValue(new BrokerUnavailableError());
    const req = makeReq();
    req.cookies[SESSION_COOKIE] = codec.sealSession(
      payload({ checkedAt: new Date(Date.now() - 120_000).toISOString() }),
    );
    const res = makeRes();

    const result = await service.sessionState(req, res);

    expect(result.linked).toBe(true);
    expect(result.entitled).toBe(true);
    expect(result.stale).toBe(true);
    expect(result.error).toBe("offline");
    expect(broker.session).toHaveBeenCalledTimes(1);
    expect(res.cookie).toHaveBeenCalled();
  });

  it("does not retry the broker during the offline backoff", async () => {
    const { service, broker, codec } = createService();
    const req = makeReq();
    req.cookies[SESSION_COOKIE] = codec.sealSession(
      payload({
        checkedAt: new Date(Date.now() - 120_000).toISOString(),
        offlineUntil: Date.now() + 60_000,
        stale: true,
        error: "offline",
      }),
    );
    const res = makeRes();

    const result = await service.sessionState(req, res);

    expect(result.error).toBe("offline");
    expect(broker.session).not.toHaveBeenCalled();
  });

  it("keeps the cached licence when the broker session expired", async () => {
    const { service, broker, codec } = createService();
    broker.session.mockRejectedValue(new BrokerSessionExpiredError());
    const req = makeReq();
    req.cookies[SESSION_COOKIE] = codec.sealSession(
      payload({ checkedAt: new Date(Date.now() - 120_000).toISOString() }),
    );
    const res = makeRes();

    const result = await service.sessionState(req, res);

    expect(result.entitled).toBe(true);
    expect(result.stale).toBe(true);
    expect(result.error).toBe("session_expired");
  });

  it("turns off the licence after the cached period ended", async () => {
    const { service, broker, codec } = createService();
    const req = makeReq();
    req.cookies[SESSION_COOKIE] = codec.sealSession(
      payload({ currentPeriodEnd: "2020-01-01T00:00:00Z" }),
    );
    const res = makeRes();

    const result = await service.sessionState(req, res);

    expect(result.entitled).toBe(false);
    expect(broker.session).not.toHaveBeenCalled();
  });

  it("refreshes the licence and clears the offline marker", async () => {
    const { service, broker, codec } = createService();
    broker.session.mockResolvedValue(state());
    const req = makeReq();
    req.cookies[SESSION_COOKIE] = codec.sealSession(
      payload({
        checkedAt: new Date(Date.now() - 120_000).toISOString(),
        stale: true,
        error: "offline",
        offlineUntil: Date.now() - 1,
      }),
    );
    const res = makeRes();

    const result = await service.sessionState(req, res);

    expect(result.stale).toBe(false);
    expect(result.error).toBeNull();
    expect(result.entitled).toBe(true);
  });

  it("rate limits a second recheck", async () => {
    const { service, codec } = createService();
    const req = makeReq();
    req.cookies[SESSION_COOKIE] = codec.sealSession(
      payload({ lastManualCheckAt: Date.now() - RECHECK_COOLDOWN_MS + 1_000 }),
    );
    const res = makeRes();

    await expect(service.recheck(req, res)).rejects.toBeInstanceOf(
      PlusRateLimitError,
    );
  });

  it("logs out, clears both cookies and returns the end-session URL", async () => {
    const { service, broker, codec } = createService();
    broker.logout.mockResolvedValue("https://auth.example/logout");
    const req = makeReq();
    req.cookies[SESSION_COOKIE] = codec.sealSession(payload());
    const res = makeRes();

    const result = await service.logout(req, res);

    expect(broker.logout).toHaveBeenCalledWith(
      "handle",
      "/gamevault-plus?plus=logged_out",
    );
    expect(res.clearCookie).toHaveBeenCalledWith(SESSION_COOKIE, {
      path: "/api/plus",
    });
    expect(res.clearCookie).toHaveBeenCalledWith(TX_COOKIE, {
      path: "/api/plus",
    });
    expect(result.state.linked).toBe(false);
    expect(result.logoutUrl).toBe("https://auth.example/logout");
  });

  it("requires the same-origin CSRF header", () => {
    const { service } = createService();
    const req = makeReq({ headers: { "x-gv-plus": undefined } });
    expect(() => service.assertSameOrigin(req)).toThrow(ForbiddenException);
  });

  it("requires the Origin host to match the request host", () => {
    const { service } = createService();
    const req = makeReq({ headers: { origin: "https://evil.example" } });
    expect(() => service.assertSameOrigin(req)).toThrow(ForbiddenException);
  });
});
