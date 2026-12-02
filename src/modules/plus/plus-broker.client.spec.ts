import type { BrokerStateResponse } from "./plus.types.js";

function state(): BrokerStateResponse {
  return {
    displayName: "Alice",
    entitled: true,
    status: "active",
    licenseModel: "subscription",
    currentPeriodStart: "2026-11-01T00:00:00Z",
    currentPeriodEnd: "2099-12-01T00:00:00Z",
    checkedAt: "2026-12-02T00:00:00Z",
    stale: false,
    error: null,
  };
}

describe("PlusBrokerClient", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("returns a valid exchange response", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ ...state(), brokerSession: "handle" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    const { PlusBrokerClient } = await import("./plus-broker.client.js");
    const client = new PlusBrokerClient();
    const result = await client.exchange({
      code: "code",
      verifier: "verifier",
      state: "state",
      app: "gamevault-plus",
      origin: "https://game.example",
    });
    expect(result.brokerSession).toBe("handle");
    expect(result.entitled).toBe(true);
  });

  it("returns the broker end-session URL", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ logoutUrl: "https://auth.example/logout" }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      ),
    );
    const { PlusBrokerClient } = await import("./plus-broker.client.js");
    const client = new PlusBrokerClient();
    await expect(client.logout("handle", "/gamevault-plus")).resolves.toBe(
      "https://auth.example/logout",
    );
  });

  it("maps 401 to a session-expired error", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "session_expired" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const { PlusBrokerClient, BrokerSessionExpiredError } =
      await import("./plus-broker.client.js");
    const client = new PlusBrokerClient();
    await expect(client.session("handle")).rejects.toBeInstanceOf(
      BrokerSessionExpiredError,
    );
  });

  it("maps 503 to an unavailable error", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "subscription_unavailable" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const { PlusBrokerClient, BrokerUnavailableError } =
      await import("./plus-broker.client.js");
    const client = new PlusBrokerClient();
    await expect(client.session("handle")).rejects.toBeInstanceOf(
      BrokerUnavailableError,
    );
  });

  it("treats a network failure as unavailable", async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("offline"));
    const { PlusBrokerClient, BrokerUnavailableError } =
      await import("./plus-broker.client.js");
    const client = new PlusBrokerClient();
    await expect(client.session("handle")).rejects.toBeInstanceOf(
      BrokerUnavailableError,
    );
  });
});
