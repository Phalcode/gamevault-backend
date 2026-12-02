export interface PlusLinks {
  account: string;
  checkout: string;
  checkoutWithPaywall: string;
  learnMore: string;
}

export type PlusEnvironment = "production" | "test";

/** Token-free state returned to the GameVault+ tab. */
export interface PlusState {
  available: boolean;
  unavailableReason: string | null;
  environment: PlusEnvironment;
  linked: boolean;
  displayName: string | null;
  entitled: boolean;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  stale: boolean;
  lastCheckedAt: string | null;
  error: string | null;
  links: PlusLinks;
}

/**
 * Logout clears the local server link and, when the broker was reachable,
 * carries the Keycloak end-session URL the browser must follow next.
 */
export interface PlusLogoutResponse {
  state: PlusState;
  logoutUrl: string | null;
}

/** What the broker returns after the code exchange and on every recheck. */
export interface BrokerStateResponse {
  displayName: string;
  entitled: boolean;
  status: string;
  licenseModel: string | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  checkedAt: string;
  stale: boolean;
  error: string | null;
}

export interface BrokerExchangeResponse extends BrokerStateResponse {
  brokerSession: string;
}

/** Encrypted HttpOnly cookie payload; the only place the licence is cached. */
export interface PlusSessionPayload {
  v: 1;
  brokerSession: string;
  displayName: string;
  entitled: boolean;
  status: string;
  licenseModel: string | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  checkedAt: string;
  stale: boolean;
  error: string | null;
  /** Broker session is gone, but the cached licence may still be valid. */
  sessionExpired: boolean;
  /** Suppresses repeated broker calls while offline. */
  offlineUntil: number | null;
  lastManualCheckAt: number | null;
}

/** Encrypted transaction cookie for the popup handoff. */
export interface PlusTxPayload {
  v: 1;
  state: string;
  verifier: string;
  origin: string;
  popup: boolean;
  createdAt: number;
}

export type PlusHandoffStatus = "connected" | "cancelled" | "error";
