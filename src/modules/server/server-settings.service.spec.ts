import { ServerSettingsService } from "./server-settings.service.js";

describe("ServerSettingsService", () => {
  function createService() {
    const repository = {
      findOne: vi.fn(),
      create: vi.fn((value: unknown) => value),
      save: vi.fn(async (value: unknown) => value),
    };
    const service = new ServerSettingsService(repository as never);
    return { service, repository };
  }

  it("reads a setting by its env-style key", async () => {
    const { service, repository } = createService();
    repository.findOne.mockResolvedValue({ settingValue: "value" });

    await expect(service.get("SERVER_UUID")).resolves.toBe("value");
    expect(repository.findOne).toHaveBeenCalledWith({
      where: { settingKey: "SERVER_UUID" },
    });
  });

  it("rejects keys that are not env-style", async () => {
    const { service } = createService();

    await expect(service.get("server-uuid")).rejects.toThrow(
      /uppercase snake_case/,
    );
  });

  it("returns an existing value instead of creating one", async () => {
    const { service, repository } = createService();
    repository.findOne.mockResolvedValue({ settingValue: "existing" });
    const createValue = vi.fn(() => "new");

    await expect(
      service.getOrCreate("GAMEVAULT_PLUS_COOKIE_KEY", createValue),
    ).resolves.toBe("existing");
    expect(createValue).not.toHaveBeenCalled();
    expect(repository.save).not.toHaveBeenCalled();
  });

  it("creates a missing setting", async () => {
    const { service, repository } = createService();
    repository.findOne.mockResolvedValue(null);

    await expect(
      service.getOrCreate("GAMEVAULT_PLUS_COOKIE_KEY", () => "generated"),
    ).resolves.toBe("generated");
    expect(repository.create).toHaveBeenCalledWith({
      settingKey: "GAMEVAULT_PLUS_COOKIE_KEY",
      settingValue: "generated",
    });
    expect(repository.save).toHaveBeenCalled();
  });

  it("updates an existing setting", async () => {
    const { service, repository } = createService();
    const row = { settingKey: "SERVER_UUID", settingValue: "old" };
    repository.findOne.mockResolvedValue(row);

    await service.set("SERVER_UUID", "new");

    expect(row.settingValue).toBe("new");
    expect(repository.save).toHaveBeenCalledWith(row);
  });
});
