import { of, throwError } from "rxjs";

import { AnalyticsInterceptor, routeName } from "./analytics.interceptor.js";

describe("AnalyticsInterceptor", () => {
  let analytics: {
    count: ReturnType<typeof vi.fn>;
    emit: ReturnType<typeof vi.fn>;
  };
  let interceptor: AnalyticsInterceptor;
  let callHandler: any;

  beforeEach(() => {
    analytics = { count: vi.fn(), emit: vi.fn() };
    interceptor = new AnalyticsInterceptor(analytics as any);
    callHandler = { handle: vi.fn().mockReturnValue(of({ data: "response" })) };
  });

  function createContext(
    route: string,
    statusCode = 200,
    method = "GET",
    type: string = "http",
  ) {
    return {
      getType: () => type,
      switchToHttp: () => ({
        getRequest: () => ({ method, route: { path: route } }),
        getResponse: () => ({ statusCode }),
      }),
    } as any;
  }

  /** Runs the interceptor to completion; `tap` only fires on subscription. */
  function run(...args: Parameters<typeof createContext>) {
    const received: unknown[] = [];
    interceptor.intercept(createContext(...args), callHandler).subscribe({
      next: (value) => received.push(value),
      error: () => {},
    });
    return received;
  }

  it("counts a successful request per status class only", () => {
    run("/api/games");

    expect(analytics.count).toHaveBeenCalledTimes(1);
    expect(analytics.count).toHaveBeenCalledWith("api_request", {
      status_class: "2xx",
    });
  });

  it("does not send the route, method or role of successful requests", () => {
    run("/api/games", 200);
    run("/api/users/me", 200);
    run("/api/games/:game_id", 200);

    const buckets = analytics.count.mock.calls.map((call: any[]) =>
      JSON.stringify(call[1]),
    );
    // Every route collapses into the same bucket, so a flush stays tiny.
    expect(new Set(buckets).size).toBe(1);
  });

  it("counts a failed request with its exact status and route", () => {
    run("/api/games", 401);

    expect(analytics.count).toHaveBeenCalledTimes(1);
    expect(analytics.count).toHaveBeenCalledWith("api_error", {
      route: "/api/games",
      method: "GET",
      status: 401,
    });
  });

  it("reports a failure once instead of once per derived event", () => {
    // 401 used to be counted twice (api_request + unauthorized_request), 429
    // twice and 5xx three times (plus one unbounded emit).
    for (const status of [401, 403, 429, 500, 503]) {
      analytics.count.mockClear();
      run("/api/games", status);
      expect(analytics.count).toHaveBeenCalledTimes(1);
      expect(analytics.emit).not.toHaveBeenCalled();
    }
  });

  it("records the status of a handler that throws", () => {
    callHandler.handle.mockReturnValue(throwError(() => new Error("boom")));

    run("/api/games", 500);

    expect(analytics.count).toHaveBeenCalledWith("api_error", {
      route: "/api/games",
      method: "GET",
      status: 500,
    });
  });

  it.each(["/api/status", "/api/health", "/api/metrics", "/api", "/api/"])(
    "never reports %s",
    (route) => {
      run(route);

      expect(analytics.count).not.toHaveBeenCalled();
      expect(analytics.emit).not.toHaveBeenCalled();
    },
  );

  it("ignores routes the router could not resolve", () => {
    run("");

    expect(analytics.count).not.toHaveBeenCalled();
  });

  it("records nothing for non-HTTP contexts", () => {
    run("/api/games", 200, "GET", "ws");

    expect(analytics.count).not.toHaveBeenCalled();
    expect(callHandler.handle).toHaveBeenCalled();
  });

  it("lets the response through untouched", () => {
    expect(run("/api/games")).toEqual([{ data: "response" }]);
  });
});

describe("routeName", () => {
  it("strips the global prefix so exclusions match", () => {
    expect(routeName("/api/status")).toBe("/status");
    expect(routeName("/api/games/:game_id")).toBe("/games/:game_id");
  });

  it("keeps paths that carry no prefix as they are", () => {
    expect(routeName("")).toBe("");
    expect(routeName("/")).toBe("/");
  });
});
