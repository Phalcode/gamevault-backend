import type { PlusLinks, PlusState } from "./plus.types.js";

export const PLUS_API_PREFIX = "/api/plus";
export const SESSION_COOKIE = "gv_plus_session";
export const TX_COOKIE = "gv_plus_tx";
export const COOKIE_PATH = "/api/plus";

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
export const TX_TTL_MS = 10 * 60 * 1_000;
export const SNAPSHOT_TTL_MS = 60 * 1_000;
export const RECHECK_COOLDOWN_MS = 5 * 1_000;
export const OFFLINE_BACKOFF_MS = 5 * 60 * 1_000;

const PRODUCTION_BROKER = "https://customer-backend.platform.phalco.de/auth";

/**
 * The broker is a Phalcode-operated constant. A self-hosted GameVault server
 * does not configure it. The optional override exists for local development and
 * internal test deployments (for example, pointing a test server at the test
 * broker); operators never need to set it.
 */
function resolveBrokerBaseUrl(): string {
  const override = process.env.GAMEVAULT_PLUS_BROKER_URL;
  if (override) {
    try {
      const url = new URL(override);
      if (url.protocol === "http:" || url.protocol === "https:") {
        return url.toString().replace(/\/+$/, "");
      }
    } catch {
      /* fall through to the production constant */
    }
  }
  return PRODUCTION_BROKER;
}

export const BROKER_BASE_URL = resolveBrokerBaseUrl();

export const PLUS_LINKS: PlusLinks = {
  account: "https://phalco.de/account",
  checkout: "https://phalco.de/products/gamevault-plus/checkout",
  checkoutWithPaywall:
    "https://phalco.de/products/gamevault-plus/checkout?hit_paywall=true",
  learnMore: "https://gamevau.lt/docs/gamevault-plus/introduction",
};

export const SIGNED_OUT_STATE: PlusState = {
  available: true,
  unavailableReason: null,
  environment: "production",
  linked: false,
  displayName: null,
  entitled: false,
  currentPeriodStart: null,
  currentPeriodEnd: null,
  stale: false,
  lastCheckedAt: null,
  error: null,
  links: PLUS_LINKS,
};
