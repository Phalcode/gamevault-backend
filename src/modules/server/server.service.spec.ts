import type { AppConfiguration } from "../../configuration.js";
import { ServerSettingsService } from "./server-settings.service.js";
import { ServerService } from "./server.service.js";

function config(uuid?: string): AppConfiguration {
  return {
    SERVER: { UUID: uuid },
  } as unknown as AppConfiguration;
}

describe("ServerService", () => {
  it("reuses the existing SERVER_UUID when no override is configured", async () => {
    const settings = {
      get: vi.fn(async () => "existing-uuid-1234"),
      set: vi.fn(),
      getOrCreate: vi.fn(),
    };
    const service = new ServerService(
      settings as unknown as ServerSettingsService,
      config(),
    );

    await service.onModuleInit();

    expect(settings.get).toHaveBeenCalledWith("SERVER_UUID");
    expect(settings.getOrCreate).not.toHaveBeenCalled();
    expect(service.getServerUuid()).toBe("existing-uuid-1234");
  });

  it("creates a UUID setting when none exists", async () => {
    const settings = {
      get: vi.fn(async () => null),
      set: vi.fn(),
      getOrCreate: vi.fn(async (_key: string, create: () => string) =>
        create(),
      ),
    };
    const service = new ServerService(
      settings as unknown as ServerSettingsService,
      config(),
    );

    await service.onModuleInit();

    expect(settings.getOrCreate).toHaveBeenCalledWith(
      "SERVER_UUID",
      expect.any(Function),
    );
    expect(service.getServerUuid()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  });

  it("updates the stored UUID when SERVER_UUID is configured", async () => {
    const settings = {
      get: vi.fn(async () => "old-uuid"),
      set: vi.fn(async () => undefined),
      getOrCreate: vi.fn(),
    };
    const service = new ServerService(
      settings as unknown as ServerSettingsService,
      config("new-uuid"),
    );

    await service.onModuleInit();

    expect(settings.set).toHaveBeenCalledWith("SERVER_UUID", "new-uuid");
    expect(service.getServerUuid()).toBe("new-uuid");
  });

  it("stores the configured UUID when none exists yet", async () => {
    const settings = {
      get: vi.fn(async () => null),
      set: vi.fn(async () => undefined),
      getOrCreate: vi.fn(),
    };
    const service = new ServerService(
      settings as unknown as ServerSettingsService,
      config("seeded-uuid"),
    );

    await service.onModuleInit();

    expect(settings.set).toHaveBeenCalledWith("SERVER_UUID", "seeded-uuid");
    expect(service.getServerUuid()).toBe("seeded-uuid");
  });

  it("returns undefined before initialization and caches afterwards", async () => {
    const settings = {
      get: vi.fn(async () => "cached-uuid"),
      set: vi.fn(),
      getOrCreate: vi.fn(),
    };
    const service = new ServerService(
      settings as unknown as ServerSettingsService,
      config(),
    );
    expect(service.getServerUuid()).toBeUndefined();

    await service.onModuleInit();
    await service.getOrCreateServerUuid();

    expect(service.getServerUuid()).toBe("cached-uuid");
    expect(settings.get).toHaveBeenCalledTimes(1);
  });
});
