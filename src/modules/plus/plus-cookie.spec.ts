import type { AppConfiguration } from "../../configuration.js";
import { ServerSettingsService } from "../server/server-settings.service.js";
import { PlusCookieCodec } from "./plus-cookie.js";
import { PlusSecretStore } from "./plus-secret.store.js";
import type { PlusSessionPayload, PlusTxPayload } from "./plus.types.js";

function config(): AppConfiguration {
  return {
    AUTH: { SEED: "test-seed" },
  } as unknown as AppConfiguration;
}

function sessionPayload(): PlusSessionPayload {
  return {
    v: 1,
    brokerSession: "handle",
    displayName: "Alice",
    entitled: true,
    status: "active",
    licenseModel: "subscription",
    currentPeriodStart: "2026-11-01T00:00:00Z",
    currentPeriodEnd: "2099-12-01T00:00:00Z",
    checkedAt: "2026-12-02T00:00:00Z",
    stale: false,
    error: null,
    sessionExpired: false,
    offlineUntil: null,
    lastManualCheckAt: null,
  };
}

describe("PlusSecretStore", () => {
  it("persists the key in the server settings store", async () => {
    let stored: string | null = null;
    const settings = {
      get: vi.fn(async () => stored),
      getOrCreate: vi.fn(async (_key: string, create: () => string) => {
        stored = create();
        return stored;
      }),
      set: vi.fn(async (_key: string, value: string) => {
        stored = value;
      }),
    };

    const first = new PlusSecretStore(
      settings as unknown as ServerSettingsService,
      config(),
    );
    await first.onModuleInit();
    expect(first.getKey()).toHaveLength(32);
    expect(stored).not.toBeNull();

    const second = new PlusSecretStore(
      settings as unknown as ServerSettingsService,
      config(),
    );
    await second.onModuleInit();
    expect(second.getKey().equals(first.getKey())).toBe(true);
  });

  it("falls back to AUTH.SEED when the database is unavailable", async () => {
    const settings = {
      get: vi.fn(async () => {
        throw new Error("database unavailable");
      }),
    };
    const store = new PlusSecretStore(
      settings as unknown as ServerSettingsService,
      config(),
    );

    await store.onModuleInit();

    expect(store.getKey()).toHaveLength(32);
  });
});

describe("PlusCookieCodec", () => {
  const codec = new PlusCookieCodec({
    getKey: () => Buffer.alloc(32, 7),
  } as unknown as PlusSecretStore);

  it("round-trips a session payload", () => {
    const sealed = codec.sealSession(sessionPayload());
    expect(codec.openSession(sealed)).toEqual(sessionPayload());
  });

  it("round-trips a transaction payload", () => {
    const tx: PlusTxPayload = {
      v: 1,
      state: "state",
      verifier: "verifier",
      origin: "https://game.example",
      popup: true,
      createdAt: 1,
    };
    expect(codec.openTx(codec.sealTx(tx))).toEqual(tx);
  });

  it("rejects tampered and foreign values", () => {
    const sealed = codec.sealSession(sessionPayload());
    const parts = sealed.split(".");
    const tampered = [...parts.slice(0, 2), "AAAA", parts[3]].join(".");
    expect(codec.openSession(tampered)).toBeNull();
    expect(codec.openSession("v1.a.b.c")).toBeNull();
    expect(codec.openSession(undefined)).toBeNull();
  });
});
