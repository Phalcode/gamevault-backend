import { lookup } from "node:dns/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnalyticsService, describeFetchError } from "./analytics.service.js";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));

function createService(
  enabled = true,
  endpoints: string | string[] = "https://analytics.test",
) {
  const endpointsList = Array.isArray(endpoints) ? endpoints : [endpoints];
  const config = {
    ANALYTICS: {
      ENABLED: enabled,
      PROJECT_ID: "test-pid",
      ENDPOINTS: endpointsList,
    },
    SERVER: { VERSION: "9.9.9" },
  } as any;
  const server = { getServerUuid: () => "server-uuid" } as any;
  return new AnalyticsService(config, server);
}

describe("AnalyticsService", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(() =>
      Promise.resolve(new Response("{}", { status: 200 })),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(lookup).mockResolvedValue([
      { address: "152.53.2.208", family: 4 },
    ] as any);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("sends nothing when analytics is disabled", async () => {
    const service = createService(false);
    service.emit("server_started", { db: "SQLITE" });
    service.count("api_request", { route: "/api/games" });
    await service.flush();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts a single event with pid, metadata and the server uuid", async () => {
    const service = createService();
    service.emit("user_registered", { role: "USER" });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const [url, init] = fetchMock.mock.calls[0] as [
      string,
      {
        body: string;
        method: string;
        headers: Record<string, string>;
      },
    ];
    expect(url).toBe("https://analytics.test/log/custom");
    expect(init.method).toBe("POST");
    // Swetrix drops a bare `GameVault/…` token as bot traffic, the platform
    // token in parentheses is what makes it read as a browser.
    expect(init.headers["User-Agent"]).toMatch(
      /^GameVault\/1\.9\.9\.9 \(.+\)$/,
    );
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({
      pid: "test-pid",
      ev: "user_registered",
      profileId: "server-uuid",
      meta: {
        role: "USER",
        server_version: "9.9.9",
        collector: "analytics.test",
      },
    });
  });

  it("aggregates counted events into one event per bucket", async () => {
    const service = createService();
    service.count("api_request", { route: "/api/games", method: "GET" });
    service.count("api_request", { route: "/api/games", method: "GET" });
    service.count("api_request", { route: "/api/users", method: "GET" });
    await service.flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const counts = fetchMock.mock.calls.map(([, init]: any) =>
      JSON.parse(init.body),
    );
    const games = counts.find(
      (entry: any) => entry.meta.route === "/api/games",
    );
    expect(games.meta.count).toBe(2);
  });

  it("clears the counters after a flush", async () => {
    const service = createService();
    service.count("api_request", { route: "/api/games" });
    await service.flush();
    await service.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("caps the number of distinct buckets a single flush can send", async () => {
    const service = createService();
    for (let index = 0; index < 500; index++) {
      service.count("api_error", { route: `/api/route-${index}` });
    }
    // A key that already exists keeps counting even when the cap is reached.
    service.count("api_error", { route: "/api/route-0" });
    await service.flush();

    expect(fetchMock).toHaveBeenCalledTimes(200);
    const bodies = fetchMock.mock.calls.map(([, init]: any) =>
      JSON.parse(init.body),
    );
    const first = bodies.find(
      (entry: any) => entry.meta.route === "/api/route-0",
    );
    expect(first.meta.count).toBe(2);
  });

  it("swallows transport errors", async () => {
    fetchMock.mockImplementation(() => Promise.reject(new Error("offline")));
    const service = createService();
    expect(() => service.emit("server_started", {})).not.toThrow();
    await expect(service.flush()).resolves.toBeUndefined();
  });

  it("opens a session with a pageview on / at startup", async () => {
    const service = createService();
    service.onModuleInit();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const [url, init] = fetchMock.mock.calls[0] as [
      string,
      { body: string; method: string },
    ];
    expect(url).toBe("https://analytics.test/log");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toMatchObject({
      pid: "test-pid",
      pg: "/",
      unique: false,
      profileId: "server-uuid",
    });
    await service.onApplicationShutdown();
  });

  it("sends heartbeats to /hb once the session is open", async () => {
    const service = createService();
    service.onModuleInit();
    await vi.waitFor(() => expect((service as any).sessionOpen).toBe(true));

    await (service as any).heartbeat();

    const [url, init] = fetchMock.mock.calls[1] as [string, { body: string }];
    expect(url).toBe("https://analytics.test/log/hb");
    expect(JSON.parse(init.body)).toMatchObject({
      pid: "test-pid",
      profileId: "server-uuid",
    });
    await service.onApplicationShutdown();
  });

  it("reopens the session when the collector rejects the pageview", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(new Response("{}", { status: 500 })),
    );
    const service = createService();
    service.onModuleInit();
    await vi.waitFor(() => expect((service as any).sessionOpen).toBe(false));

    // Not open yet, so the next tick retries the pageview instead of /hb.
    await (service as any).heartbeat();
    expect(fetchMock.mock.calls[1][0]).toBe("https://analytics.test/log");
    await service.onApplicationShutdown();
  });

  it("keeps the session closed when the pageview is dropped as bot traffic", async () => {
    // Swetrix answers dropped requests with 200, so the body is the only
    // signal that no session was created.
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            message: "Bot traffic detected, request is ignored",
          }),
          { status: 200 },
        ),
      ),
    );
    const service = createService();
    service.onModuleInit();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    expect((service as any).sessionOpen).toBe(false);
    expect((service as any).botDropWarned).toBe(true);

    await (service as any).heartbeat();
    expect(fetchMock.mock.calls[1][0]).toBe("https://analytics.test/log");
    await service.onApplicationShutdown();
  });

  it("reports errors to /error with sanitized message and stack", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const service = createService();
    const error = new Error(
      "Savefile for user admin@example.com at /home/alfagun74/git/app/x.zip failed (id 123456)",
    );
    error.stack =
      "Error: boom\n    at FilesService.download (/home/alfagun74/git/app/src/files.js:42:7)";

    service.reportError(error, {
      route: "/api/game/:game_id/versions/:version_id",
      method: "GET",
      status: 500,
      service: "http",
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const [url, init] = fetchMock.mock.calls[0] as [string, { body: string }];
    expect(url).toBe("https://analytics.test/log/error");
    const body = JSON.parse(init.body);
    expect(body.name).toBe("Error");
    expect(body.message).not.toContain("admin@example.com");
    expect(body.message).not.toContain("/home/alfagun74");
    expect(body.stackTrace).toContain("files.js:42:7");
    expect(body.stackTrace).not.toContain("/home/alfagun74");
    expect(body.meta).toMatchObject({
      service: "http",
      method: "GET",
      status_class: "5xx",
    });
  });

  it("samples errors and reports the same error only once", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0.99);
    const service = createService();
    service.reportError(new Error("boom"), { route: "/api/games" });
    expect(fetchMock).not.toHaveBeenCalled();

    random.mockReturnValue(0);
    service.reportError(new Error("boom"), { route: "/api/games" });
    service.reportError(new Error("boom"), { route: "/api/games" });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    // A different route counts as a different error.
    service.reportError(new Error("boom"), { route: "/api/users" });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it("does not report errors when analytics is disabled", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const service = createService(false);
    service.reportError(new Error("boom"), { service: "process" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("describes the underlying fetch failure", () => {
    const refused = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED 1.2.3.4:443"), {
        code: "ECONNREFUSED",
      }),
    });
    expect(describeFetchError(refused)).toContain("ECONNREFUSED");

    const dns = new TypeError("fetch failed", {
      cause: Object.assign(new Error("getaddrinfo EAI_AGAIN"), {
        code: "EAI_AGAIN",
      }),
    });
    expect(describeFetchError(dns)).toContain("EAI_AGAIN");

    const aggregate = new TypeError("fetch failed", {
      cause: new AggregateError([
        Object.assign(new Error("connect ENETUNREACH"), {
          code: "ENETUNREACH",
        }),
      ]),
    });
    expect(describeFetchError(aggregate)).toContain("ENETUNREACH");
  });

  it("pauses after repeated transport failures", async () => {
    const failure = () =>
      Promise.reject(
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect ECONNREFUSED"), {
            code: "ECONNREFUSED",
          }),
        }),
      );
    fetchMock.mockImplementation(failure);
    const service = createService();

    service.emit("a");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    service.emit("b");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    service.emit("c");
    await vi.waitFor(() =>
      expect((service as any).pausedUntil).toBeGreaterThan(Date.now()),
    );

    // Paused: further events must not reach the network.
    service.emit("d");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("stays disabled when the collector host is blocked by DNS", async () => {
    vi.mocked(lookup).mockResolvedValue([
      { address: "0.0.0.0", family: 4 },
    ] as any);
    const service = createService();

    await service.onModuleInit();
    expect(service.enabled).toBe(false);
    expect((service as any).flushTimer).toBeNull();

    service.emit("server_started", {});
    service.count("api_request", { route: "/api/games" });
    await service.flush();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stays disabled when the collector host does not resolve", async () => {
    vi.mocked(lookup).mockRejectedValue(
      Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" }),
    );
    const service = createService();

    await service.onModuleInit();
    expect(service.enabled).toBe(false);
    expect((service as any).heartbeatTimer).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("treats the endpoint as a domain and appends the API paths", async () => {
    const service = createService();
    service.emit("server_started", {});
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://analytics.test/log/custom",
    );

    const legacy = createService(true, "https://analytics.test/log");
    legacy.emit("server_started", {});
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[1][0]).toBe(
      "https://analytics.test/log/custom",
    );
  });

  it("falls back to the next collector when the first is blocked", async () => {
    vi.mocked(lookup).mockImplementation((host: string) =>
      host === "api.swetrix.test"
        ? Promise.resolve([{ address: "0.0.0.0", family: 4 }] as any)
        : Promise.resolve([{ address: "152.53.2.208", family: 4 }] as any),
    );
    const service = createService(true, [
      "https://api.swetrix.test",
      "https://analytics.test",
    ]);

    await service.onModuleInit();
    expect(service.enabled).toBe(true);

    service.emit("server_started", {});
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[1][0]).toBe(
      "https://analytics.test/log/custom",
    );
    const init = fetchMock.mock.calls[1][1] as { body: string };
    expect(JSON.parse(init.body).meta.collector).toBe("analytics.test");
  });

  it("stays disabled when no collector is reachable", async () => {
    vi.mocked(lookup).mockResolvedValue([
      { address: "0.0.0.0", family: 4 },
    ] as any);
    const service = createService(true, [
      "https://api.swetrix.test",
      "https://analytics.test",
    ]);

    await service.onModuleInit();
    expect(service.enabled).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
