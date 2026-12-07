import { SchedulerRegistry } from "@nestjs/schedule";
import fsExtra from "fs-extra";
import node7z from "node-7z";
import { EventEmitter } from "node:events";
import type { Repository } from "typeorm";
import type { Mock } from "vitest";
import { MetadataService } from "../metadata/metadata.service.js";
import { FilesService } from "./files.service.js";
import type { GameVersion } from "./game-version.entity.js";
import { GamesService } from "./games.service.js";

vi.mock("node-7z", () => ({
  default: { add: vi.fn(), list: vi.fn() },
}));

vi.mock("fs-extra", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    default: {
      ...actual.default,
      pathExists: vi.fn(),
      rm: vi.fn(),
    },
  };
});

const mockedFs = fsExtra as unknown as { pathExists: Mock; rm: Mock };

describe("Archive error settlement", () => {
  let service: FilesService;
  let stream: EventEmitter;

  beforeEach(() => {
    vi.clearAllMocks();
    mockedFs.pathExists.mockResolvedValue(true);
    mockedFs.rm.mockResolvedValue(undefined);
    stream = new EventEmitter();
    vi.mocked(node7z.add).mockReturnValue(
      stream as ReturnType<typeof node7z.add>,
    );
    service = new FilesService(
      {} as GamesService,
      {} as MetadataService,
      new SchedulerRegistry(),
      {} as Repository<GameVersion>,
    );
  });

  const archive = () =>
    (service as any).archive(
      "/tmp/fixture.tar",
      "/files/fixture.exe",
    ) as Promise<void>;

  it("preserves successful archive completion", async () => {
    const pending = archive();
    await Promise.resolve();

    stream.emit("end");

    await expect(pending).resolves.toBeUndefined();
    expect(fsExtra.rm).not.toHaveBeenCalled();
  });

  it("rejects an archive error even when end follows immediately", async () => {
    const primaryError = new Error("archive write refused");
    const logSuccess = vi.spyOn((service as any).logger, "debug");
    const pending = archive();
    const rejected = expect(pending).rejects.toBe(primaryError);
    await Promise.resolve();

    stream.emit("error", primaryError);
    stream.emit("end");

    await rejected;
    expect(fsExtra.rm).toHaveBeenCalledWith("/tmp/fixture.tar", {
      force: true,
    });
    expect(logSuccess).not.toHaveBeenCalled();
  });

  it("preserves the original error when corrupted-output cleanup fails", async () => {
    const primaryError = new Error("archive write refused");
    const cleanupError = Object.assign(new Error("cleanup refused"), {
      code: "EPERM",
    });
    mockedFs.rm.mockRejectedValueOnce(cleanupError);
    const logError = vi.spyOn((service as any).logger, "error");
    const pending = archive();
    const rejected = expect(pending).rejects.toBe(primaryError);
    await Promise.resolve();

    stream.emit("error", primaryError);
    stream.emit("end");

    await rejected;
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({
        error: cleanupError,
        output: "/tmp/fixture.tar",
      }),
    );
  });

  it("handles repeated error events without replacing the first failure", async () => {
    const primaryError = new Error("first archive failure");
    const pending = archive();
    const rejected = expect(pending).rejects.toBe(primaryError);
    await Promise.resolve();

    stream.emit("error", primaryError);
    stream.emit("error", new Error("second archive failure"));
    stream.emit("end");
    await rejected;

    expect(() =>
      stream.emit("error", new Error("late archive failure")),
    ).not.toThrow();
    expect(fsExtra.rm).toHaveBeenCalledTimes(1);
  });
});
