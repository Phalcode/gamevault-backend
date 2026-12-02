import type { AppConfiguration } from "../../configuration.js";
import { ServerSettingsService } from "./server-settings.service.js";
import {
  collectExplicitSettings,
  SettingsPersistenceService,
} from "./settings-persistence.service.js";

function config(value: Record<string, unknown>): AppConfiguration {
  return value as unknown as AppConfiguration;
}

describe("collectExplicitSettings", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("persists explicitly configured scalar values", () => {
    vi.stubEnv("TEST_SETTING_ONE", "configured");
    const result = collectExplicitSettings(
      config({ TEST: { SETTING_ONE: "configured" } }),
    );
    expect(result.TEST_SETTING_ONE).toBe("configured");
  });

  it("skips values that only have defaults", () => {
    const result = collectExplicitSettings(
      config({ TEST: { SETTING_TWO: "default-value" } }),
    );
    expect(result.TEST_SETTING_TWO).toBeUndefined();
  });

  it("stores arrays as JSON and RegExp as source", () => {
    vi.stubEnv("TEST_SETTING_LIST", "a,b");
    vi.stubEnv("TEST_SETTING_REGEX", ".*test");
    const result = collectExplicitSettings(
      config({
        TEST: {
          SETTING_LIST: ["a", "b"],
          SETTING_REGEX: /.*test/,
        },
      }),
    );
    expect(result.TEST_SETTING_LIST).toBe('["a","b"]');
    expect(result.TEST_SETTING_REGEX).toBe(".*test");
  });

  it("never persists credentials or managed settings", () => {
    vi.stubEnv("DB_PASSWORD", "secret");
    vi.stubEnv("AUTH_SEED", "seed");
    vi.stubEnv("SERVER_UUID", "uuid");
    vi.stubEnv("METADATA_IGDB_CLIENT_ID", "client");

    const result = collectExplicitSettings(
      config({
        DB: { PASSWORD: "secret" },
        AUTH: { SEED: "seed" },
        SERVER: { UUID: "uuid" },
        METADATA: { IGDB: { CLIENT_ID: "client" } },
      }),
    );

    expect(result).toEqual({});
  });

  it("detects configuration aliases", () => {
    vi.stubEnv("SERVER_WEB_UI_ENABLED", "false");
    const result = collectExplicitSettings(
      config({ WEB_UI: { ENABLED: false } }),
    );
    expect(result.WEB_UI_ENABLED).toBe("false");
  });
});

describe("SettingsPersistenceService", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("writes the explicit settings once at startup", async () => {
    vi.stubEnv("TEST_SETTING_ONE", "configured");
    const settings = { upsertMany: vi.fn(async () => undefined) };
    const service = new SettingsPersistenceService(
      settings as unknown as ServerSettingsService,
      config({ TEST: { SETTING_ONE: "configured" } }),
    );

    await service.onModuleInit();

    expect(settings.upsertMany).toHaveBeenCalledWith({
      TEST_SETTING_ONE: "configured",
    });
  });
});
