import { Injectable, Logger } from "@nestjs/common";

import { BROKER_BASE_URL } from "./plus.constants.js";
import type {
  BrokerExchangeResponse,
  BrokerStateResponse,
} from "./plus.types.js";

export class BrokerUnavailableError extends Error {
  constructor() {
    super("broker_unavailable");
    this.name = "BrokerUnavailableError";
  }
}

export class BrokerSessionExpiredError extends Error {
  constructor() {
    super("session_expired");
    this.name = "BrokerSessionExpiredError";
  }
}

export class BrokerRejectedError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "BrokerRejectedError";
  }
}

const TIMEOUT_MS = 5_000;

/**
 * Server-to-server client for the Phalcode login broker.
 *
 * No Phalcode token ever passes through this class. The broker session handle
 * is opaque and only ever stored inside the encrypted HttpOnly cookie.
 */
@Injectable()
export class PlusBrokerClient {
  private readonly logger = new Logger(this.constructor.name);

  async exchange(input: {
    code: string;
    verifier: string;
    state: string;
    app: string;
    origin: string;
  }): Promise<BrokerExchangeResponse> {
    const response = await this.request("/exchange", input);
    if (!isExchangeResponse(response)) {
      throw new BrokerUnavailableError();
    }
    return response;
  }

  async session(brokerSession: string): Promise<BrokerStateResponse> {
    const response = await this.request("/session", { brokerSession });
    if (!isStateResponse(response)) {
      throw new BrokerUnavailableError();
    }
    return response;
  }

  async logout(
    brokerSession: string,
    returnPath: string,
  ): Promise<string | null> {
    try {
      const response = await fetch(`${BROKER_BASE_URL}/logout`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ brokerSession, returnPath }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) return null;

      const data: unknown = await response.json();
      if (!isRecord(data) || typeof data.logoutUrl !== "string") return null;
      const logoutUrl = new URL(data.logoutUrl);
      if (logoutUrl.protocol !== "https:" && logoutUrl.protocol !== "http:") {
        return null;
      }
      return logoutUrl.toString();
    } catch (error) {
      this.logger.warn({
        message: "GameVault+ broker logout failed",
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  private async request(
    path: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(`${BROKER_BASE_URL}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      this.logger.warn({
        message: "GameVault+ broker is unreachable",
        error: error instanceof Error ? error.message : String(error),
      });
      throw new BrokerUnavailableError();
    }

    if (response.status === 401) throw new BrokerSessionExpiredError();
    if (response.status === 503) throw new BrokerUnavailableError();

    let data: unknown = null;
    try {
      data = await response.json();
    } catch {
      /* handled below */
    }

    if (!response.ok) {
      const code =
        isRecord(data) && typeof data.error === "string"
          ? data.error
          : "broker_error";
      throw new BrokerRejectedError(code);
    }
    return data;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isStateResponse(value: unknown): value is BrokerStateResponse {
  if (!isRecord(value)) return false;
  return (
    typeof value.displayName === "string" &&
    typeof value.entitled === "boolean" &&
    typeof value.status === "string" &&
    isStringOrNull(value.licenseModel) &&
    isStringOrNull(value.currentPeriodStart) &&
    isStringOrNull(value.currentPeriodEnd) &&
    typeof value.checkedAt === "string" &&
    typeof value.stale === "boolean" &&
    isStringOrNull(value.error)
  );
}

function isExchangeResponse(value: unknown): value is BrokerExchangeResponse {
  if (!isStateResponse(value)) return false;
  return typeof (value as BrokerExchangeResponse).brokerSession === "string";
}
