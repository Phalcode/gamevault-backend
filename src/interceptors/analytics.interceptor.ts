import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from "@nestjs/common";
import { Observable, tap } from "rxjs";
import { API_PREFIX } from "../globals.js";
import { AnalyticsService } from "../modules/analytics/analytics.service.js";

/**
 * Routes that must never show up in usage statistics.
 *
 * `/status` is polled every few seconds by every connected client, so it says
 * nothing about how the server is used. The entries are written without the
 * global prefix; {@link routeName} strips it before the lookup.
 */
const EXCLUDED_ROUTES = new Set(["", "/", "/status", "/health", "/metrics"]);

/**
 * Strips the global prefix from a matched route, so `/api/status` becomes
 * `/status` and can be compared against {@link EXCLUDED_ROUTES}.
 */
export function routeName(path: string): string {
  const prefix = `/${API_PREFIX}`;
  if (!path.startsWith(prefix)) return path;
  return path.slice(prefix.length) || "/";
}

/**
 * Reports HTTP traffic in two coarse events.
 *
 * - `api_request` counts successful requests per status class. No route, method
 *   or role: that would put one bucket per endpoint in every flush and turn the
 *   dashboard into a list of polling frequencies.
 * - `api_error` counts failed requests with the exact status code and route,
 *   which is both diagnostic and small, because failures are rare.
 *
 * Both are aggregated in memory by `AnalyticsService`, so a busy server sends
 * one event per bucket instead of one per request. Error statuses are covered
 * by `api_error` alone: separate 401/403/429/5xx events used to duplicate
 * traffic the status code already described.
 */
@Injectable()
export class AnalyticsInterceptor implements NestInterceptor {
  constructor(private readonly analytics: AnalyticsService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== "http") return next.handle();

    const request = context.switchToHttp().getRequest<{
      method?: string;
      route?: { path?: string };
      url?: string;
    }>();
    const route = request.route?.path ?? "";
    if (EXCLUDED_ROUTES.has(routeName(route))) return next.handle();

    return next.handle().pipe(
      tap({
        next: () => this.record(context, request, route, false),
        error: () => this.record(context, request, route, true),
      }),
    );
  }

  private record(
    context: ExecutionContext,
    request: { method?: string },
    route: string,
    failed: boolean,
  ): void {
    const status: number =
      context.switchToHttp().getResponse<{ statusCode?: number }>()
        .statusCode ?? (failed ? 500 : 200);

    if (status < 400) {
      this.analytics.count("api_request", {
        status_class: `${Math.floor(status / 100)}xx`,
      });
      return;
    }

    this.analytics.count("api_error", {
      route,
      method: request.method ?? "GET",
      status,
    });
  }
}
