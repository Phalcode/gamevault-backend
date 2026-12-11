import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  Optional,
  StreamableFile,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { type Response } from "express";
import type { Stats } from "fs-extra";
import fsExtra from "fs-extra";
import lodash from "lodash";
import node7z from "node-7z";
import { randomBytes } from "node:crypto";
import path, { basename } from "node:path";
import { type Readable } from "node:stream";
import filenameSanitizer from "sanitize-filename";
import { Throttle } from "stream-throttle";
import { Repository } from "typeorm";
import unidecode from "unidecode";
const { access, constants, createReadStream, move, pathExists, rm, stat } =
  fsExtra;
const { debounce, toLower } = lodash;
const { add, list } = node7z;

import { Cron, SchedulerRegistry } from "@nestjs/schedule";
import configuration from "../../configuration.js";
import globals, { toFindOptionsRelations } from "../../globals.js";
import { logGamevaultGame } from "../../logging.js";
import { discardStreamedUpload } from "../../uploads/streamed-upload.js";
import { AnalyticsService } from "../analytics/analytics.service.js";
import { MetadataService } from "../metadata/metadata.service.js";
import { resolveDownloadSpeedLimit } from "./download-speed-limit.js";
import { GameVersion } from "./game-version.entity.js";
import { GamesService } from "./games.service.js";
import { GamevaultGame } from "./gamevault-game.entity.js";
import { type File } from "./models/file.model.js";
import { GameExistence } from "./models/game-existence.enum.js";
import { GameType } from "./models/game-type.enum.js";
import { type RangeHeader } from "./models/range-header.model.js";
import {
  selectDefaultGameVersion,
  sortGameVersions,
} from "./version-selection.util.js";

/** How many files a full index processes before it logs its progress. */
const INDEX_PROGRESS_LOG_INTERVAL = 500;

/** Upper bound for parallel file indexing, so a misconfiguration cannot
 *  saturate a server with I/O and archive processes. */
const MAX_INDEX_CONCURRENCY = 32;

/** What happened to one file while indexing it. */
enum IndexResult {
  /** The file did not change since it was indexed, so nothing was written. */
  UNCHANGED = "unchanged",
  /** The file was newly indexed or its stored information was updated. */
  INDEXED = "indexed",
  /** The file was ignored, because it is unsupported, empty or already busy. */
  IGNORED = "ignored",
  /** Indexing the file failed and was logged. */
  FAILED = "failed",
}

/** Per-pass counters of what happened to the scanned files. */
type IndexSummary = Record<IndexResult, number>;

@Injectable()
export class FilesService implements OnApplicationBootstrap {
  private readonly logger = new Logger(this.constructor.name);
  private readonly supportedFormatsSet = new Set(
    configuration.GAMES.SUPPORTED_FILE_FORMATS.map((f) => toLower(f)),
  );

  private readonly runDebouncedIntegrityCheck = debounce(async () => {
    await this.checkIntegrity();
  }, 5000);

  /** True while a full filesystem scan is running, so the interval scan never
   *  starts a second one over the same volume. */
  private fullIndexInProgress = false;

  /** File paths that are being indexed right now, so the file watcher and a
   *  running full index do not index the same file twice. */
  private readonly filesInFlight = new Set<string>();

  constructor(
    private readonly gamesService: GamesService,
    private readonly metadataService: MetadataService,
    private readonly schedulerRegistry: SchedulerRegistry,
    @InjectRepository(GameVersion)
    private readonly gameVersionRepository: Repository<GameVersion>,
    @Optional() private readonly analytics?: AnalyticsService,
  ) {}

  /** Initializes the file watcher and starts the initial indexing. */
  async onApplicationBootstrap() {
    if (configuration.TESTING.MOCK_FILES) {
      this.logger.warn({
        message: "Skipping File Watcher.",
        reason: "TESTING_MOCK_FILES is set to true.",
      });
      this.startFullIndex("startup");
      return;
    }

    const { watch } = await import("chokidar");

    watch(configuration.VOLUMES.FILES, {
      depth: configuration.GAMES.SEARCH_RECURSIVE ? undefined : 0,
      ignorePermissionErrors: true,
      ignoreInitial: true,
      followSymlinks: true,
      alwaysStat: true,
      awaitWriteFinish: true,
      usePolling: configuration.GAMES.INDEX_USE_POLLING,
    })
      .on("add", (path, stats) => this.index(path, stats))
      .on("change", (path, stats) => this.index(path, stats))
      .on("unlink", (path, stats) => this.index(path, stats))
      .on("error", (error) =>
        this.logger.error({ message: "Error in Filewatcher.", error }),
      );
    this.startFullIndex("startup");
  }

  /**
   * Runs a full index in the background.
   *
   * Startup indexing must not delay the application from becoming ready, and a
   * failing pass must not end up as an unhandled rejection, so failures are only
   * logged here.
   */
  private startFullIndex(trigger: string): void {
    void this.indexAllFiles(trigger).catch((error) =>
      this.logger.error({
        message: "Full file index failed.",
        trigger,
        error,
      }),
    );
  }

  @Cron(
    `*/${(configuration.GAMES.INDEX_INTERVAL_IN_MINUTES ?? 60) > 0 ? (configuration.GAMES.INDEX_INTERVAL_IN_MINUTES ?? 60) : 1} * * * *`,
    {
      disabled:
        (configuration.GAMES.INDEX_INTERVAL_IN_MINUTES ?? 60) <= 0 ||
        configuration.TESTING.MOCK_FILES,
    },
  )
  /**
   * Runs the interval scan.
   *
   * A scan can outlive its own interval on large libraries. Two scans running at
   * the same time would each compare their own (older) file snapshot against
   * the versions the other one just indexed, so overlapping passes are
   * prevented centrally in {@link indexAllFiles}, which every entry point
   * (startup, interval and manual reindex) goes through.
   */
  private async runScheduledIndex() {
    await this.indexAllFiles("interval");
  }

  /**
   * Scans the filesystem for all games and indexes them.
   *
   * Only one full pass runs at a time, no matter who asks for it. A second pass
   * would compare its own file snapshot against versions the running one just
   * indexed, and it would read the library from disk twice at the same time.
   */
  public async indexAllFiles(trigger = "manual"): Promise<void> {
    if (this.fullIndexInProgress) {
      this.logger.warn({
        message: "Skipping full file index.",
        reason: "A full file index is already running.",
        trigger,
      });
      return;
    }

    this.fullIndexInProgress = true;
    try {
      await this.performFullIndex(trigger);
    } finally {
      this.fullIndexInProgress = false;
    }
  }

  /** Walks the files volume, indexes every file found and verifies the result. */
  private async performFullIndex(trigger: string) {
    const startedAt = Date.now();
    const files = await this.readAllFiles();
    const concurrency = this.resolveIndexConcurrency(files.length);

    this.logger.log({
      message: "Starting full file index.",
      trigger,
      count: files.length,
      concurrency,
    });

    const summary = await this.indexScannedFiles(files, concurrency);

    this.runDebouncedIntegrityCheck.cancel();
    await this.checkIntegrity(files);
    await this.mergeDuplicateGames();
    await this.refreshOutdatedMetadata();

    this.logger.log({
      message: "Finished full file index.",
      trigger,
      count: files.length,
      duration_ms: Date.now() - startedAt,
      ...summary,
    });
  }

  /**
   * Indexes the scanned files with a bounded number of parallel workers.
   *
   * Indexing is I/O bound (file stats, archive listing), so more than one worker
   * helps on capable servers while a single worker keeps a small NAS readable.
   * Progress is logged so a large library does not look stuck.
   */
  private async indexScannedFiles(
    files: File[],
    concurrency: number,
  ): Promise<IndexSummary> {
    const summary: IndexSummary = {
      [IndexResult.UNCHANGED]: 0,
      [IndexResult.INDEXED]: 0,
      [IndexResult.IGNORED]: 0,
      [IndexResult.FAILED]: 0,
    };

    let nextFileIndex = 0;
    let processedCount = 0;

    const worker = async () => {
      while (nextFileIndex < files.length) {
        const file = files[nextFileIndex];
        nextFileIndex++;
        if (!file) {
          continue;
        }

        const result = await this.index(
          file.path,
          { size: Number(file.size) } as Stats,
          true,
        );
        summary[result]++;

        processedCount++;
        if (processedCount % INDEX_PROGRESS_LOG_INTERVAL === 0) {
          this.logger.log({
            message: "Full file index progress.",
            processed: processedCount,
            count: files.length,
            ...summary,
          });
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    return summary;
  }

  /** Number of files to index in parallel, clamped to a sane range. */
  private resolveIndexConcurrency(fileCount: number): number {
    const configured = Number(configuration.GAMES.INDEX_CONCURRENCY);
    const concurrency = Number.isFinite(configured)
      ? Math.floor(configured)
      : 1;

    return Math.max(
      1,
      Math.min(concurrency, MAX_INDEX_CONCURRENCY, Math.max(fileCount, 1)),
    );
  }

  /**
   * Queues metadata updates for the games whose metadata is missing or older
   * than the configured refresh interval.
   *
   * Unchanged files no longer queue a metadata job each (that loaded the whole
   * metadata graph of the library on every pass), so this keeps the metadata
   * refresh working while the index stays cheap.
   */
  private async refreshOutdatedMetadata(): Promise<void> {
    try {
      await this.metadataService.queueStaleMetadataJobs();
    } catch (error) {
      this.logger.error({
        message: "Failed to queue metadata refreshes after the file index.",
        error,
      });
    }
  }

  /**
   * Merges active games that resolve to the same normalized title and release
   * year into one game, moving their files across as versions.
   *
   * Files whose titles only differ in casing, punctuation or a leading article
   * used to be indexed as separate games (e.g. "The Roottrees are Dead" and
   * "The Roottrees Are Dead", one Linux and one Windows build). This
   * consolidates such games so they show up as a single game with multiple
   * versions. It is a no-op once no duplicates remain.
   *
   * @returns The number of duplicate games that were merged away.
   */
  public async mergeDuplicateGames(): Promise<number> {
    const games = await this.gamesService.find({
      loadDeletedEntities: false,
      loadRelations: false,
      loadEagerRelations: false,
      select: [
        "id",
        "title",
        "sort_title",
        "release_date",
        "download_count",
        "file_path",
        "version",
        "size",
        "early_access",
        "type",
      ],
    });

    const buckets = new Map<string, GamevaultGame[]>();
    for (const game of games) {
      const sortTitle =
        game.sort_title ||
        this.gamesService.generateSortTitle(game.title ?? "");
      if (!sortTitle) {
        continue;
      }
      const key = `${sortTitle}::${this.getReleaseYearKey(game.release_date)}`;
      const bucket = buckets.get(key);
      if (bucket) {
        bucket.push(game);
      } else {
        buckets.set(key, [game]);
      }
    }

    let mergedCount = 0;
    for (const bucket of buckets.values()) {
      if (bucket.length > 1) {
        mergedCount += await this.mergeGameBucket(bucket);
      }
    }

    if (mergedCount > 0) {
      this.logger.log({
        message: "Merged duplicate games into single games.",
        count: mergedCount,
      });
    }

    return mergedCount;
  }

  /** Bucket key component for a game's release year. */
  private getReleaseYearKey(releaseDate?: Date | null): string {
    if (!releaseDate) {
      return "none";
    }
    const year = new Date(releaseDate).getUTCFullYear();
    return Number.isNaN(year) ? "none" : String(year);
  }

  /** Merges one bucket of same-title games into its oldest game. */
  private async mergeGameBucket(bucket: GamevaultGame[]): Promise<number> {
    const [canonical, ...duplicates] = [...bucket].sort((a, b) => a.id - b.id);
    let mergedCount = 0;

    for (const duplicate of duplicates) {
      try {
        await this.moveVersionsToGame(duplicate, canonical);

        // `gamevault_game.file_path` is NOT NULL + UNIQUE and survives soft
        // deletes, so release it with a unique tombstone before deleting the
        // merged-away game. Otherwise the surviving game could not claim the
        // same path as its migrated version.
        if (duplicate.file_path) {
          await this.gamesService.save(
            Object.assign(new GamevaultGame(), {
              id: duplicate.id,
              file_path: `merged:${duplicate.id}:${duplicate.file_path}`,
            }),
          );
        }

        canonical.download_count =
          (canonical.download_count ?? 0) + (duplicate.download_count ?? 0);
        await this.gamesService.save(
          Object.assign(new GamevaultGame(), {
            id: canonical.id,
            download_count: canonical.download_count,
          }),
        );

        await this.gamesService.delete(duplicate.id);
        mergedCount++;

        this.logger.log({
          message: "Merged duplicate game into another game.",
          canonicalGameId: canonical.id,
          mergedGameId: duplicate.id,
        });
      } catch (error) {
        this.logger.error({
          message: "Failed to merge duplicate game.",
          canonicalGameId: canonical.id,
          mergedGameId: duplicate.id,
          error,
        });
      }
    }

    if (mergedCount > 0) {
      try {
        await this.refreshDefaultVersion(canonical.id);
      } catch (error) {
        this.logger.error({
          message: "Failed to refresh the default version after merging.",
          canonicalGameId: canonical.id,
          error,
        });
      }
    }

    return mergedCount;
  }

  /** Repoints every version of one game to another game. */
  private async moveVersionsToGame(
    from: GamevaultGame,
    to: GamevaultGame,
  ): Promise<void> {
    const versions = await this.gameVersionRepository.find({
      where: { game: { id: from.id } },
      relationLoadStrategy: "query",
      relations: toFindOptionsRelations<GameVersion>(["game"]),
      withDeleted: false,
    });

    for (const version of versions) {
      version.game = { id: to.id } as GamevaultGame;
      await this.gameVersionRepository.save(version);
    }

    // Legacy games may not have normalized version rows yet; migrate the file
    // over so the merge also works for libraries that were never re-indexed.
    if (versions.length === 0 && from.file_path) {
      await this.gameVersionRepository.save(
        Object.assign(new GameVersion(), {
          game: { id: to.id } as GamevaultGame,
          file_path: from.file_path,
          version: from.version,
          size: from.size ?? 0n,
          release_date: from.release_date,
          early_access: !!from.early_access,
          type: from.type || GameType.UNDETECTABLE,
          indexed_at: from.updated_at || new Date(),
        }),
      );
    }
  }

  /** Recomputes the legacy top-level version fields of a game. */
  private async refreshDefaultVersion(gameId: number): Promise<void> {
    const game = await this.gamesService.findOneByGameIdOrFail(gameId, {
      loadDeletedEntities: false,
    });
    const availableVersions = sortGameVersions(
      await this.listAvailableVersionsFromStorage(game),
    );
    if (availableVersions.length === 0) {
      return;
    }

    const selectedVersion = selectDefaultGameVersion(availableVersions);
    const gamePatch = Object.assign(new GamevaultGame(), { id: gameId });
    this.applyVersionToGame(gamePatch, selectedVersion);
    await this.gamesService.save(gamePatch);
  }

  /**
   * Deletes a game file from disk.
   * The file indexer will automatically soft-delete the game from the database
   * once it detects the file is missing.
   */
  public async deleteGameFile(
    gameId: number,
    requestedVersionId: number,
  ): Promise<void> {
    const game = await this.gamesService.findOneByGameIdOrFail(gameId, {
      loadDeletedEntities: false,
    });

    const availableVersions = sortGameVersions(
      await this.listAvailableVersionsFromStorage(game),
    );

    if (availableVersions.length === 0) {
      throw new NotFoundException(
        `Game with id ${gameId} has no downloadable versions associated.`,
      );
    }

    const explicitVersion = availableVersions.find(
      (version) => version.id === requestedVersionId,
    );

    if (!explicitVersion) {
      throw new NotFoundException(
        `Version with id "${requestedVersionId}" not found for game id ${gameId}.`,
      );
    }

    const versionsToDelete = [explicitVersion];

    if (versionsToDelete.some((version) => !version.file_path)) {
      throw new NotFoundException(
        `Game with id ${gameId} has no valid version file path associated.`,
      );
    }

    const existingVersionPaths: string[] = [];
    for (const version of versionsToDelete) {
      if (await pathExists(version.file_path)) {
        existingVersionPaths.push(version.file_path);
      }
    }

    if (existingVersionPaths.length === 0) {
      throw new NotFoundException(
        `Game file not found on disk for requested version id "${requestedVersionId}".`,
      );
    }

    // Verify write permissions on the files volume
    try {
      await access(configuration.VOLUMES.FILES, constants.W_OK);
    } catch {
      throw new BadRequestException(
        `The server does not have write permissions on the files volume "${configuration.VOLUMES.FILES}". Game deletion requires write access.`,
      );
    }

    for (const filePath of existingVersionPaths) {
      await rm(filePath);
    }

    this.logger.log({
      message: "Game file deleted from disk.",
      gameId,
      version_id: requestedVersionId,
      count: existingVersionPaths.length,
      paths: existingVersionPaths,
    });
  }

  /**
   * Uploads a game file to the files volume.
   * Only supported file formats are accepted. The filename must be valid.
   * Write permissions on the files volume are required.
   *
   * The interceptor streams the upload to a temporary file on disk, so the
   * whole game is never buffered in memory. This method validates the upload
   * and moves the temporary file to its final location.
   */
  public async upload(file: Express.Multer.File): Promise<{ path: string }> {
    const tempPath = file.path;

    // The upload has already been streamed to a temporary file by the time this
    // method runs, so every early return has to clean it up again.
    const discardTempFile = () => discardStreamedUpload(tempPath, this.logger);

    const filename = filenameSanitizer(file.originalname);

    if (!filename) {
      await discardTempFile();
      throw new BadRequestException(
        "The uploaded file has an invalid filename.",
      );
    }

    const ext = toLower(path.extname(filename));
    if (!this.supportedFormatsSet.has(ext)) {
      await discardTempFile();
      throw new BadRequestException(
        `Unsupported file format "${ext}". Supported formats: ${Array.from(this.supportedFormatsSet).join(", ")}`,
      );
    }

    // Verify write permissions on the files volume
    try {
      await access(configuration.VOLUMES.FILES, constants.W_OK);
    } catch {
      await discardTempFile();
      throw new BadRequestException(
        `The server does not have write permissions on the files volume "${configuration.VOLUMES.FILES}". Game upload requires write access.`,
      );
    }

    const targetPath = path.join(configuration.VOLUMES.FILES, filename);

    // Prevent overwriting existing files
    if (await pathExists(targetPath)) {
      await discardTempFile();
      throw new BadRequestException(
        `A file named "${filename}" already exists in the game library.`,
      );
    }

    // Move the streamed temporary file to its final location. `overwrite: false`
    // keeps a concurrent upload from silently replacing the file.
    try {
      await move(tempPath, targetPath, { overwrite: false });
    } catch (error) {
      await discardTempFile();
      throw new BadRequestException(
        `Failed to store the uploaded game file "${filename}".`,
        { cause: error },
      );
    }

    this.logger.log({
      message: "Game file uploaded successfully.",
      filename,
      size: file.size,
      path: targetPath,
    });

    // Trigger indexing of the newly uploaded file
    const stats = await stat(targetPath);
    await this.index(targetPath, stats);

    return { path: targetPath };
  }

  /**
   * Indexes a single file and updates the database accordingly.
   *
   * @returns What happened to the file, so a full index can report a summary.
   */
  private async index(
    path: string,
    stats?: Stats,
    skipIntegrityCheck = false,
  ): Promise<IndexResult> {
    if (!path || !this.isValidFilePath(path)) {
      return IndexResult.IGNORED;
    }

    const size = BigInt(stats?.size || 0);
    if (!size) {
      if (!skipIntegrityCheck) {
        this.runDebouncedIntegrityCheck();
      }
      return IndexResult.IGNORED;
    }

    // The file watcher and a running full index can report the same file at the
    // same moment. Indexing it twice would only duplicate database work.
    if (this.filesInFlight.has(path)) {
      this.logger.debug({
        message: "Skipping file that is already being indexed.",
        path,
      });
      return IndexResult.IGNORED;
    }

    this.filesInFlight.add(path);
    try {
      return await this.indexFile(path, size);
    } finally {
      this.filesInFlight.delete(path);
      if (!skipIntegrityCheck) {
        this.runDebouncedIntegrityCheck();
      }
    }
  }

  /** Indexes one file that already passed the basic checks. */
  private async indexFile(path: string, size: bigint): Promise<IndexResult> {
    const gameToIndex = new GamevaultGame();
    const filename = basename(path);
    gameToIndex.size = size;
    gameToIndex.file_path = path;
    gameToIndex.title = this.extractTitle(filename);
    gameToIndex.sort_title = this.gamesService.generateSortTitle(
      gameToIndex.title,
    );
    gameToIndex.release_date = this.extractReleaseYear(filename);
    gameToIndex.version = this.extractVersion(filename);
    gameToIndex.early_access = this.extractEarlyAccessFlag(filename);

    try {
      // Check if the game already exists in the database
      const {
        existence,
        game: existingGame,
        version: storedVersion,
      } = await this.gamesService.checkIfExistsInDatabase(gameToIndex);

      // Prepare log messages based on game existence status
      const logMessageMap = {
        [GameExistence.EXISTS]: `Identical file is already indexed in the database. Skipping it.`,
        [GameExistence.DOES_NOT_EXIST]: `Indexing new file.`,
        [GameExistence.EXISTS_BUT_DELETED_IN_DATABASE]: `A soft-deleted duplicate of the file has been found in the database. Restoring it and updating the information.`,
        [GameExistence.EXISTS_BUT_ALTERED]: `An altered duplicate of the file has been found in the database. Updating the information.`,
      };

      // Log the corresponding message based on game existence
      this.logger.debug({
        message: logMessageMap[existence],
        game: logGamevaultGame(gameToIndex),
        ...(existingGame && { existingGame: logGamevaultGame(existingGame) }),
      });

      // An unchanged file needs no version row written, unless it was indexed
      // before normalized versions existed or its version row was removed.
      const needsWrite =
        existence !== GameExistence.EXISTS ||
        this.needsVersionRowWrite(storedVersion);

      if (!needsWrite) {
        return IndexResult.UNCHANGED;
      }

      this.logger.log({
        message: "Ingesting game.",
        path,
        size,
      });

      // Handle different cases of game existence
      switch (existence) {
        case GameExistence.EXISTS: {
          // The file is unchanged, so the stored type is still correct and must
          // not be detected again: detecting it lists the whole archive, which
          // made a full index read the entire library from disk (issue #429).
          gameToIndex.type =
            this.resolveStoredType(existingGame, storedVersion, path, size) ??
            (await this.detectType(path));
          this.metadataService.addUpdateMetadataJob(
            await this.upsertIndexedVersion(existingGame!.id, gameToIndex),
          );
          return IndexResult.INDEXED;
        }

        case GameExistence.DOES_NOT_EXIST: {
          // If it doesn't exist, detect the type and save it
          gameToIndex.type = await this.detectType(path);
          const savedGame = await this.gamesService.save(gameToIndex);
          this.metadataService.addUpdateMetadataJob(
            await this.upsertIndexedVersion(savedGame.id, gameToIndex),
          );
          return IndexResult.INDEXED;
        }

        case GameExistence.EXISTS_BUT_DELETED_IN_DATABASE: {
          // Restore soft-deleted game and add/update the indexed version
          const restoredGame = await this.gamesService.restore(
            existingGame!.id,
          );
          gameToIndex.type =
            this.resolveStoredType(existingGame, storedVersion, path, size) ??
            (await this.detectType(path));
          this.metadataService.addUpdateMetadataJob(
            await this.upsertIndexedVersion(restoredGame.id, gameToIndex),
          );
          return IndexResult.INDEXED;
        }

        case GameExistence.EXISTS_BUT_ALTERED: {
          // Only the contents decide the type, so an unchanged file keeps its
          // stored type even when other attributes changed (issue #429).
          gameToIndex.type =
            this.resolveStoredType(existingGame, storedVersion, path, size) ??
            (await this.detectType(path));
          this.metadataService.addUpdateMetadataJob(
            await this.upsertIndexedVersion(existingGame!.id, gameToIndex),
          );
          return IndexResult.INDEXED;
        }
      }

      return IndexResult.UNCHANGED;
    } catch (error) {
      // Log an error message if something goes wrong
      this.logger.error({
        message: `Failed to index file "${gameToIndex.file_path}". Does this file really belong here and are you sure the format is correct?`,
        game: { id: gameToIndex.id, path },
        error,
      });
      return IndexResult.FAILED;
    }
  }

  /**
   * Whether the normalized version row of the file has to be written.
   *
   * Files indexed before normalized versions existed only have legacy scalar
   * columns, and version rows of removed files stay soft-deleted until they are
   * upserted again.
   */
  private needsVersionRowWrite(
    storedVersion: GameVersion | undefined,
  ): boolean {
    return !storedVersion || !!storedVersion.deleted_at;
  }

  /**
   * Returns the game type that is already stored for this file, when it is
   * still valid.
   *
   * The type only depends on the contents of the file, so it is reused as long
   * as the file did not change on disk. `undefined` means the type has to be
   * detected again, which lists the archive.
   */
  private resolveStoredType(
    existingGame: GamevaultGame | undefined,
    storedVersion: GameVersion | undefined,
    filePath: string,
    size: bigint,
  ): GameType | undefined {
    if (storedVersion) {
      return BigInt(storedVersion.size ?? 0) === size
        ? storedVersion.type || undefined
        : undefined;
    }

    // Legacy rows have no version row yet. Their type was detected from the same
    // file, and the size tells whether that file changed since then.
    if (
      existingGame?.file_path === filePath &&
      BigInt(existingGame.size ?? 0) === size
    ) {
      return existingGame.type || undefined;
    }

    return undefined;
  }

  /** Upserts one indexed file as an available version of the game. */
  private async upsertIndexedVersion(
    id: number,
    indexedGame: GamevaultGame,
  ): Promise<GamevaultGame> {
    const gameToUpdate = await this.gamesService.findOneByGameIdOrFail(id, {
      loadDeletedEntities: false,
    });

    await this.upsertReleaseRecord(id, indexedGame);

    const availableVersions =
      await this.listAvailableVersionsFromStorage(gameToUpdate);

    const selectedVersion = selectDefaultGameVersion(availableVersions);

    const gamePatch = Object.assign(new GamevaultGame(), { id });
    this.applyVersionToGame(gamePatch, selectedVersion);
    gamePatch.download_count = gameToUpdate.download_count;

    // Only (re)derive title/sort title from the file name when the user has
    // specifically set them. A user metadata row may exist for unrelated edits
    // (e.g. description/cover only), so preserve only what was actually
    // overridden; a customized sort_title is detected by comparing it against
    // the auto-generated value for the current title.
    const userSetTitle = !!gameToUpdate.user_metadata?.title?.trim();
    const autoSortTitle = this.gamesService.generateSortTitle(
      gameToUpdate.title ?? "",
    );
    const hasCustomSortTitle =
      !!gameToUpdate.sort_title && gameToUpdate.sort_title !== autoSortTitle;

    if (!userSetTitle) {
      gamePatch.title = indexedGame.title;
    }
    if (!hasCustomSortTitle) {
      gamePatch.sort_title = this.gamesService.generateSortTitle(
        indexedGame.title ?? "",
      );
    }

    // Persist only scalar game fields to avoid relation graph side effects.
    await this.gamesService.save(gamePatch);

    // Reuse the already loaded game for the metadata job instead of reading it a
    // second time. Only the mirrored version fields and the version list
    // changed, and the job needs those for its own checks.
    this.applyVersionToGame(gameToUpdate, selectedVersion);
    gameToUpdate.versions = availableVersions;
    if (gamePatch.title !== undefined) {
      gameToUpdate.title = gamePatch.title;
    }
    if (gamePatch.sort_title !== undefined) {
      gameToUpdate.sort_title = gamePatch.sort_title;
    }

    this.logger.log({
      message: `Updated game versions based on file changes.`,
      game: logGamevaultGame(gameToUpdate),
    });
    return gameToUpdate;
  }

  /** Upserts one normalized release row for a game and indexed file. */
  private async upsertReleaseRecord(
    gameId: number,
    indexedGame: GamevaultGame,
  ): Promise<void> {
    const now = new Date();

    const existingVersion = await this.gameVersionRepository.findOne({
      where: {
        game: { id: gameId },
        file_path: indexedGame.file_path,
      },
      withDeleted: true,
    });

    const versionPatch = Object.assign(new GameVersion(), {
      id: existingVersion?.id,
      game: { id: gameId } as GamevaultGame,
      file_path: indexedGame.file_path,
      version: indexedGame.version,
      size: indexedGame.size,
      release_date: indexedGame.release_date,
      early_access: indexedGame.early_access,
      type: indexedGame.type,
      indexed_at: now,
      deleted_at: null,
    });

    await this.gameVersionRepository.save(versionPatch);
  }

  /** Returns all versions from normalized storage, falling back to legacy columns. */
  private async listAvailableVersionsFromStorage(
    game: GamevaultGame,
  ): Promise<GameVersion[]> {
    const versions = await this.gameVersionRepository.find({
      where: {
        game: { id: game.id },
      },
      relationLoadStrategy: "query",
      relations: toFindOptionsRelations<GameVersion>(["game"]),
      withDeleted: false,
    });

    if (versions.length > 0) {
      return versions.map((version) =>
        Object.assign(new GameVersion(), {
          id: version.id,
          game: version.game,
          file_path: version.file_path,
          version: version.version,
          size: version.size,
          release_date: version.release_date,
          early_access: !!version.early_access,
          type: version.type || GameType.UNDETECTABLE,
          indexed_at: version.indexed_at || version.updated_at || new Date(),
        }),
      );
    }

    return this.normalizeVersions(game);
  }

  /** Converts legacy single-file games into a normalized versions structure. */
  private normalizeVersions(game: GamevaultGame): GameVersion[] {
    if (!game.file_path) {
      return [];
    }
    return [
      Object.assign(new GameVersion(), {
        id: undefined,
        game: { id: game.id } as GamevaultGame,
        file_path: game.file_path,
        version: game.version,
        size: game.size || 0n,
        release_date: game.release_date,
        early_access: !!game.early_access,
        type: game.type || GameType.UNDETECTABLE,
        indexed_at: game.updated_at || game.created_at || new Date(),
      }),
    ];
  }

  /** Applies one version to legacy top-level game fields. */
  private applyVersionToGame(game: GamevaultGame, version: GameVersion): void {
    game.file_path = version.file_path;
    game.version = version.version;
    game.size = BigInt(version.size || 0);
    game.release_date = version.release_date
      ? new Date(version.release_date)
      : undefined;
    game.early_access = !!version.early_access;
    game.type = version.type || GameType.UNDETECTABLE;
  }

  /** Checks if a given file path is valid and supported by the indexer. */
  private isValidFilePath(filename: string) {
    const invalidCharacters = /[/<>:"\\|?*]/;
    const actualFilename = basename(filename);

    if (!this.supportedFormatsSet.has(toLower(path.extname(actualFilename)))) {
      this.logger.debug({
        message: `Indexer ignoring invalid filename.`,
        reason: "Unsupported file extension.",
        filename,
      });
      return false;
    }

    if (invalidCharacters.test(actualFilename)) {
      this.logger.warn({
        message: `Indexer ignoring invalid filename.`,
        reason: "Contains invalid characters.",
        filename,
      });
      return false;
    }

    return true;
  }

  /**
   * Extracts the game title from a given file name string using a
   * regular expression.
   */
  private extractTitle(filePath: string): string {
    return path
      .basename(filePath, path.extname(filePath))
      .replace(/\([^)]*\)/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  /**
   * Extracts the game version from a given file path string using a
   * regular expression.
   */
  private extractVersion(filePath: string): string | undefined {
    const match = /\((v[^)]+)\)/.exec(filePath);
    if (match?.[1]) {
      return match[1];
    }
    return undefined;
  }

  /**
   * Extracts the game release year from a given file path string
   * using a regular expression.
   */
  private extractReleaseYear(filePath: string): Date | undefined {
    try {
      const match = /\((\d{4})\)/.exec(filePath);
      if (!match?.[1]) {
        return undefined;
      }
      const parsedDate = new Date(match[1]);
      return Number.isNaN(parsedDate.getTime()) ? undefined : parsedDate;
    } catch {
      return undefined;
    }
  }

  /**
   * Extracts the early access flag from a given file path string
   * using a regular expression.
   */
  private extractEarlyAccessFlag(filePath: string): boolean {
    return /\(EA\)/.test(filePath);
  }

  /** Detects if any of the given file paths match common Windows installer patterns. */
  private detectWindowsSetupExecutable(filepaths: string[]): boolean {
    const windowsInstallerPatterns: { regex: RegExp; description: string }[] = [
      { regex: /^setup\.exe$/i, description: "setup.exe" },
      { regex: /^autorun\.exe$/i, description: "autorun.exe" },
      { regex: /^setup_.*\.exe$/i, description: "setup_*.exe" },
      { regex: /^setup-.*\.exe$/i, description: "setup-*.exe" },
      { regex: /^install\.exe$/i, description: "install.exe" },
      { regex: /^unarc\.exe$/i, description: "unarc.exe" },
      {
        regex: /^(?!.*\bredist\b).*\.msi$/,
        description: "*.msi (except redistributables)",
      },
    ];

    const detectedPatterns: string[] = [];

    for (const path of filepaths) {
      const fileName = toLower(basename(path));

      for (const pattern of windowsInstallerPatterns) {
        if (pattern.regex.test(fileName)) {
          this.logger.debug({
            message: `File matched Windows Installer Game Type pattern.`,
            game: { id: undefined, path: path },
            pattern,
          });
          detectedPatterns.push(pattern.description);
        }
      }
    }

    return detectedPatterns.length > 0;
  }

  /** Detects the game type based on the file path and its contents. */
  private async detectType(path: string): Promise<GameType> {
    try {
      if (/\(W_P\)/.test(path)) {
        this.logger.debug({
          message: `Detected game type as ${GameType.WINDOWS_PORTABLE}.`,
          reason: "(W_P) override in filename.",
          game: { id: undefined, path: path },
        });
        return GameType.WINDOWS_PORTABLE;
      }

      if (/\(W_S\)/.test(path)) {
        this.logger.debug({
          message: `Detected game type as ${GameType.WINDOWS_SETUP}.`,
          reason: "(W_S) override in filename.",
          game: { id: undefined, path: path },
        });
        return GameType.WINDOWS_SETUP;
      }

      if (/\(L_P\)/.test(path)) {
        this.logger.debug({
          message: `Detected game type as ${GameType.LINUX_PORTABLE}.`,
          reason: "(L_P) override in filename.",
          game: { id: undefined, path },
        });
        return GameType.LINUX_PORTABLE;
      }

      if (/\(W_SW\)/.test(path)) {
        this.logger.debug({
          message: `Detected game type as ${GameType.WINDOWS_SOFTWARE}.`,
          reason: "(W_SW) override in filename.",
          game: { id: undefined, path },
        });
        return GameType.WINDOWS_SOFTWARE;
      }

      if (/\(L_SW\)/.test(path)) {
        this.logger.debug({
          message: `Detected game type as ${GameType.LINUX_SOFTWARE}.`,
          reason: "(L_SW) override in filename.",
          game: { id: undefined, path },
        });
        return GameType.LINUX_SOFTWARE;
      }

      // Failsafe for Mock-Files because we cant look into them
      if (configuration.TESTING.MOCK_FILES) {
        this.logger.debug({
          message: `Detected game type as ${GameType.WINDOWS_SETUP}.`,
          reason: "TESTING_MOCK_FILES is set to true.",
          game: { id: undefined, path },
        });
        return GameType.WINDOWS_SETUP;
      }

      // Detect single File executables
      if (toLower(path).endsWith(".exe")) {
        this.logger.debug({
          message: `Detected game type as ${GameType.WINDOWS_SETUP}.`,
          reason: "Filename ends with .exe .",
          game: { id: undefined, path },
        });
        return GameType.WINDOWS_SETUP;
      }

      if (
        toLower(path).endsWith(".sh") ||
        toLower(path).endsWith(".appimage")
      ) {
        this.logger.debug({
          message: `Detected game type as ${GameType.LINUX_PORTABLE}.`,
          reason: `Filename ends with ${toLower(path).endsWith(".sh") ? ".sh" : ".appimage"} .`,
          game: { id: undefined, path },
        });
        return GameType.LINUX_PORTABLE;
      }

      // Detect Windows Executables in Archive
      const executablesInArchive = await this.findAllExecutablesInArchive(
        path,
        ["*.exe", "*.msi", "*.sh", "*.appimage"],
      );

      if (executablesInArchive.length > 0) {
        const windowsExecutables = executablesInArchive.filter((f) => {
          const lowerFile = toLower(f);
          return lowerFile.endsWith(".exe") || lowerFile.endsWith(".msi");
        });

        if (windowsExecutables.length > 0) {
          if (this.detectWindowsSetupExecutable(windowsExecutables)) {
            this.logger.debug({
              message: `Detected game type as ${GameType.WINDOWS_SETUP}.`,
              reason:
                "There are windows executables in the archive that look like installers.",
              game: { id: undefined, path },
            });
            return GameType.WINDOWS_SETUP;
          }
          this.logger.debug({
            message: `Detected game type as ${GameType.WINDOWS_PORTABLE}.`,
            reason: "There are windows executables in the archive.",
            game: { id: undefined, path },
          });
          return GameType.WINDOWS_PORTABLE;
        }

        const linuxExecutables = executablesInArchive.filter((f) => {
          const lowerFile = toLower(f);
          return lowerFile.endsWith(".sh") || lowerFile.endsWith(".appimage");
        });
        if (linuxExecutables.length > 0) {
          this.logger.debug({
            message: `Detected game type as ${GameType.LINUX_PORTABLE}.`,
            reason: "There are linux executables in the archive.",
            game: { id: undefined, path },
          });
          return GameType.LINUX_PORTABLE;
        }
      }

      // More Platforms and Game Types can be added here.
      this.logger.debug({
        message: `Could not detect game type.`,
        game: { id: undefined, path },
      });
      return GameType.UNDETECTABLE;
    } catch (error) {
      this.logger.warn({
        message: `Error detecting game type.`,
        game: { id: undefined, path },
        error,
      });
      return GameType.UNDETECTABLE;
    }
  }

  /** Finds all executable files within an archive matching the given patterns. */
  private async findAllExecutablesInArchive(
    path: string,
    matchers: string[],
  ): Promise<string[]> {
    return new Promise<string[]>((resolve, reject) => {
      const executablesList: string[] = [];
      const listStream = list(path, {
        recursive: true,
        $cherryPick: matchers,
        password: configuration.GAMES.DEFAULT_ARCHIVE_PASSWORD, // ANY Password is needed so it doesn't hang up
      });

      listStream.on("data", (data) => executablesList.push(data.file));

      listStream.on("error", (error) => {
        this.logger.error({
          message: `Error extracting executables list. The archive may be encrypted or corrupted.`,
          game: { id: undefined, file_path: path },
          error,
        });
        reject(error);
      });

      listStream.on("end", () => {
        if (executablesList.length) {
          this.logger.debug({
            message: `Found ${executablesList.length} executable(s) in archive.`,
            game: { id: undefined, path: path },
            executables: executablesList,
          });
        } else {
          this.logger.warn({
            message: `Could not detect any executables in archive. Please note that the Game Type Detection algorithm does not support nested archives.`,
            game: { id: undefined, path: path },
          });
        }
        resolve(executablesList);
      });
    });
  }

  /** Creates a compressed archive of the source path. */
  private async archive(output: string, sourcePath: string): Promise<void> {
    if (!(await pathExists(sourcePath))) {
      throw new NotFoundException(
        `The game file "${sourcePath}" could not be found.`,
      );
    }
    return new Promise<void>((resolve, reject) => {
      const archiveStream = add(output, sourcePath);
      archiveStream.on("error", async (error) => {
        this.logger.error({
          message: `Error archiving game. Deleting potentially corrupted output file.`,
          input: sourcePath,
          output,
          error,
        });
        await rm(output);
        reject(error);
      });

      archiveStream.on("end", () => {
        this.logger.debug({
          message: `Archived game.`,
          input: sourcePath,
          output,
        });
        resolve();
      });
    });
  }

  /**
   * Checks whether a version file that the file scan did not report is still
   * part of the indexed storage.
   *
   * A scan is only a snapshot of the filesystem: a file uploaded while it runs
   * can be indexed by the file watcher without ever appearing in that snapshot,
   * and an interrupted scan reports just the files it saw until then. Treating
   * those files as deleted soft-deleted perfectly fine games, which then
   * reappeared on the next scan.
   *
   * Files the scan would skip right now are deliberately *not* rescued, so
   * removing a file from the scan (an exclude pattern, or moving it out of the
   * files volume) still removes it from the library.
   */
  private async isStillInStorage(filePath: string): Promise<boolean> {
    const relativePath = path.relative(configuration.VOLUMES.FILES, filePath);
    if (
      !relativePath ||
      relativePath.startsWith("..") ||
      path.isAbsolute(relativePath)
    ) {
      return false;
    }

    const segments = relativePath.split(path.sep);
    const filename = segments.pop() ?? "";
    if (
      !this.shouldIncludeFile(filename) ||
      segments.some((segment) => !this.shouldIncludeDirectory(segment))
    ) {
      return false;
    }

    try {
      return await pathExists(filePath);
    } catch (error) {
      this.logger.warn({
        message: "Failed to check whether a version file still exists.",
        path: filePath,
        error,
      });
      return false;
    }
  }

  /**
   * This method performs an integrity check by comparing the games in the file
   * system with the games in the database, marking the deleted games as deleted
   * in the database. Then returns the updated games in the database.
   */
  private async checkIntegrity(
    filesInFileSystem?: File[],
  ): Promise<GamevaultGame[]> {
    const gamesInFileSystem = filesInFileSystem || (await this.readAllFiles());
    const gamesInDatabase = await this.gamesService.find({
      loadDeletedEntities: false,
      loadRelations: false,
      loadEagerRelations: false,
      select: [
        "id",
        "file_path",
        "version",
        "size",
        "release_date",
        "early_access",
        "type",
      ],
    });

    if (configuration.TESTING.MOCK_FILES) {
      this.logger.log({
        message: "Skipping Integrity Check.",
        reason: "TESTING_MOCK_FILES is set to true",
      });
      return gamesInDatabase;
    }

    // A scan that could not read the files volume at all (unmounted volume,
    // changed `VOLUMES_FILES`, missing permissions) would mark the whole library
    // as deleted. Refuse that instead of soft-deleting everything.
    if (
      gamesInFileSystem.length === 0 &&
      !(await pathExists(configuration.VOLUMES.FILES))
    ) {
      this.logger.error({
        message: "Skipping Integrity Check.",
        reason: "The files volume is not accessible.",
        path: configuration.VOLUMES.FILES,
      });
      return gamesInDatabase;
    }

    this.logger.log({
      message: "Started Game Integrity Check.",
      count: gamesInDatabase.length,
    });

    // Load the version rows once for the whole library instead of querying them
    // per game, which added one query per game to every full index.
    const versionsByGameId = await this.loadVersionsByGameId();

    await this.cleanupDanglingVersionsForDeletedGames(versionsByGameId);

    const fsPaths = new Set(gamesInFileSystem.map((f) => f.path));
    const checkedGames: GamevaultGame[] = [];
    const rescuedVersions: string[] = [];
    for (const gameInDatabase of gamesInDatabase) {
      try {
        const persistedVersions = versionsByGameId.get(gameInDatabase.id) ?? [];

        const activePersistedVersions = persistedVersions.filter(
          (version) => !version.deleted_at,
        );

        let availablePersistedVersions: GameVersion[];
        if (activePersistedVersions.length > 0) {
          availablePersistedVersions = activePersistedVersions.map((version) =>
            Object.assign(new GameVersion(), {
              id: version.id,
              game: version.game,
              file_path: version.file_path,
              version: version.version,
              size: version.size,
              release_date: version.release_date,
              early_access: !!version.early_access,
              type: version.type || GameType.UNDETECTABLE,
              indexed_at:
                version.indexed_at || version.updated_at || new Date(),
            }),
          );
        } else if (persistedVersions.length > 0) {
          availablePersistedVersions = [];
        } else {
          availablePersistedVersions = this.normalizeVersions(gameInDatabase);
        }
        const existingVersions: GameVersion[] = [];
        const missingVersions: GameVersion[] = [];
        for (const version of availablePersistedVersions) {
          if (fsPaths.has(version.file_path)) {
            existingVersions.push(version);
            continue;
          }

          // Not in the scan snapshot: it may still be on disk (see
          // isStillInStorage), in which case the snapshot was incomplete and
          // the version must not be treated as deleted.
          if (await this.isStillInStorage(version.file_path)) {
            existingVersions.push(version);
            rescuedVersions.push(version.file_path);
            continue;
          }

          missingVersions.push(version);
        }

        // If none of the versions are available anymore, mark game as deleted.
        if (existingVersions.length === 0) {
          const activeVersionIds = activePersistedVersions.map(
            (version) => version.id,
          );
          if (activeVersionIds.length > 0) {
            await this.gameVersionRepository.softDelete(activeVersionIds);
          }

          await this.gamesService.delete(gameInDatabase.id);
          this.logger.log({
            message: `Game marked as soft-deleted.`,
            reason: "No game version file found in filesystem.",
            game: {
              id: gameInDatabase.id,
              path: gameInDatabase.file_path,
            },
          });
          continue;
        }

        const versionsChanged =
          existingVersions.length !== availablePersistedVersions.length;

        if (versionsChanged) {
          const staleVersionIds = missingVersions
            .map((version) => version.id)
            .filter((id): id is number => Number.isFinite(id));

          if (staleVersionIds.length > 0) {
            await this.gameVersionRepository.softDelete(staleVersionIds);
          }

          const selectedVersion = selectDefaultGameVersion(existingVersions);
          const gamePatch = Object.assign(new GamevaultGame(), {
            id: gameInDatabase.id,
          });
          this.applyVersionToGame(gamePatch, selectedVersion);
          // Persist only scalar game fields to avoid relation graph side effects.
          await this.gamesService.save(gamePatch);
        }

        checkedGames.push(gameInDatabase);
      } catch (error) {
        this.logger.error({
          message: `Error checking integrity of file.`,
          game: {
            id: gameInDatabase.id,
            path: gameInDatabase.file_path,
          },
          error,
        });
      }
    }
    if (rescuedVersions.length > 0) {
      this.logger.warn({
        message: "File scan snapshot was incomplete.",
        reason:
          "Version files were found in storage that the file scan did not report. They were kept, but the scan should be inspected.",
        count: rescuedVersions.length,
        paths: rescuedVersions.slice(0, 20),
      });
    }
    this.logger.log({
      message: "Finished Game Integrity Check.",
      count: gamesInDatabase.length,
    });
    return checkedGames;
  }

  /**
   * Loads every version row once and groups it by game id.
   *
   * The integrity check needs the versions of all games at once, so querying
   * them per game made a full index issue one query per game on top of the file
   * scan.
   */
  private async loadVersionsByGameId(): Promise<Map<number, GameVersion[]>> {
    const versions = await this.gameVersionRepository.find({
      relationLoadStrategy: "query",
      relations: toFindOptionsRelations<GameVersion>(["game"]),
      loadEagerRelations: false,
      withDeleted: true,
    });

    const versionsByGameId = new Map<number, GameVersion[]>();
    for (const version of versions) {
      const gameId = Number(version.game?.id);
      if (!Number.isFinite(gameId)) {
        continue;
      }

      const gameVersions = versionsByGameId.get(gameId);
      if (gameVersions) {
        gameVersions.push(version);
      } else {
        versionsByGameId.set(gameId, [version]);
      }
    }

    return versionsByGameId;
  }

  /** Soft-deletes active versions that still belong to already deleted games. */
  private async cleanupDanglingVersionsForDeletedGames(
    versionsByGameId: Map<number, GameVersion[]>,
  ): Promise<void> {
    const danglingVersionIds: number[] = [];

    for (const versions of versionsByGameId.values()) {
      for (const version of versions) {
        if (!version.deleted_at && version.game?.deleted_at) {
          danglingVersionIds.push(version.id);
        }
      }
    }

    if (danglingVersionIds.length === 0) {
      return;
    }

    await this.gameVersionRepository.softDelete(danglingVersionIds);
    this.logger.log({
      message: "Soft-deleted dangling game versions for already deleted games.",
      count: danglingVersionIds.length,
    });
  }

  /** Checks whether a given filename should be included by the indexer. */
  private shouldIncludeFile(filename: string): boolean {
    const shouldExclude =
      configuration.GAMES.SEARCH_EXCLUDE_FILE_REGEX?.test(filename);
    if (shouldExclude) {
      this.logger.debug({
        message: `Indexer ignoring filename due to exclusion settings.`,
        reason: "Excluded by configuration.",
        filename,
      });
    }
    return !shouldExclude && this.isValidFilePath(filename);
  }

  /** Checks whether a given dirname should be included by the indexer. */
  private shouldIncludeDirectory(dirname: string): boolean {
    const shouldExclude =
      configuration.GAMES.SEARCH_EXCLUDE_DIR_REGEX?.test(dirname);
    if (shouldExclude) {
      this.logger.debug({
        message: `Indexer ignoring dirname due to exclusion settings.`,
        reason: "Excluded by configuration.",
        dirname,
      });
    }
    return !shouldExclude;
  }

  /**
   * This method retrieves an array of objects representing game files in the
   * file system.
   */
  private async readAllFiles(): Promise<File[]> {
    try {
      if (configuration.TESTING.MOCK_FILES) {
        return (await import("../../testing/games.mock.js")).default;
      }

      const { readdirp } = await import("readdirp");

      const stream = readdirp(configuration.VOLUMES.FILES, {
        type: "files",
        depth: configuration.GAMES.SEARCH_RECURSIVE ? undefined : 0,
        fileFilter: (entry) => this.shouldIncludeFile(entry.basename),
        directoryFilter: (entry) => this.shouldIncludeDirectory(entry.basename),
        alwaysStat: true, // ensure size is available for integrity checks
      });

      const files: File[] = [];

      return new Promise<File[]>((resolve) => {
        stream.on("data", (entry) => {
          if (!entry.stats) {
            this.logger.warn({
              message: "Skipping file without stats during indexing.",
              path: entry.fullPath,
            });
            return;
          }

          files.push({
            path: entry.fullPath,
            size: BigInt(entry.stats.size),
          });
        });

        stream.on("warn", (warning) => {
          this.logger.warn({
            message:
              "Skipping inaccessible path during file scanning. Check directory permissions.",
            path: warning?.path,
            error: warning?.message || String(warning),
          });
        });

        stream.on("error", (error) => {
          this.logger.error({
            message:
              "Error during file scanning. Continuing with files found so far.",
            error,
          });
          resolve(files);
        });

        stream.on("end", () => {
          resolve(files);
        });
      });
    } catch (error) {
      this.logger.error({ message: "Error reading files.", error });
      return [];
    }
  }

  /** Resolves a concrete version to download for this game. */
  private async resolveDownloadVersion(
    game: GamevaultGame,
    requestedVersionId: number,
  ): Promise<GameVersion> {
    const availableVersions = sortGameVersions(
      await this.listAvailableVersionsFromStorage(game),
    );
    if (availableVersions.length === 0) {
      throw new NotFoundException(
        `The game has no downloadable versions available.`,
      );
    }

    const selectedVersion = availableVersions.find(
      (version) => version.id === requestedVersionId,
    );

    if (!selectedVersion) {
      throw new NotFoundException(
        `Version with id "${requestedVersionId}" not found for game id ${game.id}.`,
      );
    }

    return selectedVersion;
  }

  /** Resolves the default/latest downloadable version for legacy clients. */
  private async resolveLatestDownloadVersion(
    game: GamevaultGame,
  ): Promise<GameVersion> {
    const availableVersions = sortGameVersions(
      await this.listAvailableVersionsFromStorage(game),
    );
    if (availableVersions.length === 0) {
      throw new NotFoundException(
        `The game has no downloadable versions available.`,
      );
    }

    return selectDefaultGameVersion(availableVersions);
  }

  /** Schedules the deletion of a temporary file after a fixed timeout. */
  private scheduleTmpFileDeletion(gameId: number, filePath: string) {
    const timeoutName = `delete-tmp-${gameId}`;

    if (this.schedulerRegistry.doesExist("timeout", timeoutName)) {
      this.schedulerRegistry.deleteTimeout(timeoutName);
    }

    const isCurrentTimeout = (): boolean =>
      this.schedulerRegistry.doesExist("timeout", timeoutName) &&
      this.schedulerRegistry.getTimeout(timeoutName) === timeout;

    const timeout = setTimeout(
      async () => {
        try {
          const fileExists = await pathExists(filePath);
          if (!isCurrentTimeout()) return;
          if (fileExists) {
            await rm(filePath);
            this.logger.log(
              `Deleted temporary archive after timeout: ${filePath}`,
            );
          }
        } catch (error) {
          this.logger.error({
            message: "Error deleting scheduled tmp file.",
            filePath,
            error,
          });
        } finally {
          if (isCurrentTimeout()) {
            this.schedulerRegistry.deleteTimeout(timeoutName);
          }
        }
      },
      24 * 60 * 60 * 1000,
    );

    this.schedulerRegistry.addTimeout(timeoutName, timeout);
  }

  /** Handles the download request for a game, including on-the-fly archiving if needed. */
  public async download(
    response: Response,
    gameId: number,
    requestedVersionId?: number,
    speedlimitHeader?: number,
    rangeHeader?: string,
    filterByAge?: number,
  ): Promise<StreamableFile> {
    // The client header is in KB/s, the configured server limit is already in
    // bytes/s. The server value is a cap, so a client can only lower it.
    const speedLimitInBytes = resolveDownloadSpeedLimit(
      speedlimitHeader,
      configuration.SERVER.MAX_DOWNLOAD_BANDWIDTH_IN_KBPS,
    );

    // Find the game by ID.
    const game = await this.gamesService.findOneByGameIdOrFail(gameId, {
      loadDeletedEntities: false,
      filterByAge,
    });
    const selectedVersion =
      requestedVersionId != null
        ? await this.resolveDownloadVersion(game, requestedVersionId)
        : await this.resolveLatestDownloadVersion(game);
    let fileDownloadPath = selectedVersion.file_path;

    // If mocking files for testing, return a StreamableFile with random bytes.
    if (configuration.TESTING.MOCK_FILES) {
      this.logger.warn({
        message: "Returning random download data.",
        reason: "TESTING_MOCK_FILES is set to true.",
      });
      return new StreamableFile(randomBytes(1000), {
        disposition: `attachment; filename="${filenameSanitizer(
          unidecode(path.basename(fileDownloadPath)),
        )}"`,
        length: 1000,
        type: "application/x-zip",
      });
    }

    // If the file format is not supported, create an archive and use it for download.
    if (!globals.ARCHIVE_FORMATS.includes(path.extname(fileDownloadPath))) {
      const sourcePath = fileDownloadPath;
      fileDownloadPath = `/tmp/${gameId}.tar`;

      // If the archive file does not exist, create it.
      if (!(await pathExists(fileDownloadPath))) {
        await this.archive(fileDownloadPath, sourcePath);
      }

      this.scheduleTmpFileDeletion(gameId, fileDownloadPath);
    }

    // If the file does not exist, throw an exception.
    if (!(await pathExists(fileDownloadPath))) {
      throw new NotFoundException(
        `The game file "${fileDownloadPath}" could not be found.`,
      );
    }

    // Apply range header if provided otherwise returns the entire file
    const range = this.calculateRange(
      rangeHeader,
      (await stat(fileDownloadPath)).size,
    );
    this.logger.debug({
      message: "Applying download range.",
      rangeHeader,
      range,
    });

    // Read the file and apply speed limit if necessary.
    let file: Readable = createReadStream(fileDownloadPath, {
      start: range.start,
      end: range.end,
    });

    response.setHeader("X-Download-Size", range.size);

    if (speedLimitInBytes) {
      file = file.pipe(new Throttle({ rate: speedLimitInBytes }));
    }

    // Increment the download count.
    game.download_count++;
    await this.gamesService.save(game);
    this.analytics?.emit("game_downloaded", {
      game_type: game.type ?? "unknown",
      size: bucketSize(range.size),
      range_started: range.start > 0,
      versioned: true,
    });

    const originalFilename = path.basename(fileDownloadPath);
    const downloadFilename = globals.ARCHIVE_FORMATS.includes(
      path.extname(originalFilename),
    )
      ? originalFilename
      : `${path.basename(originalFilename, path.extname(originalFilename))}.tar`;

    const { default: mime } = await import("mime");

    return new StreamableFile(file, {
      disposition: `attachment; filename="${filenameSanitizer(
        unidecode(downloadFilename),
      )}"`,
      length: range.size,
      type: mime.getType(fileDownloadPath) ?? undefined,
    });
  }

  /**
   * Parses the range header and returns the start, end, and size of the range.
   */
  private calculateRange(
    rangeHeader: string | undefined,
    fileSize: number,
  ): RangeHeader {
    let rangeStart = 0;
    let rangeEnd = fileSize - 1;

    if (rangeHeader?.includes("-")) {
      const [start, end] = rangeHeader.replace("bytes=", "").split("-");

      if (start) {
        const parsedStart = Number(start);
        if (!Number.isNaN(parsedStart) && parsedStart < fileSize) {
          rangeStart = parsedStart;
        }
      }

      if (end) {
        const parsedEnd = Number(end);
        if (!Number.isNaN(parsedEnd) && parsedEnd < fileSize) {
          rangeEnd = parsedEnd >= rangeStart ? parsedEnd : rangeEnd;
        }
      }
    }

    const rangeSize = rangeEnd - rangeStart + 1;
    return {
      start: rangeStart,
      end: rangeEnd,
      size: rangeSize,
    };
  }
}

/**
 * Coarse size buckets for anonymous download statistics: an exact size would
 * identify a game, a bucket only says how large libraries tend to be.
 */
function bucketSize(bytes: number): string {
  const megabytes = bytes / (1024 * 1024);
  if (megabytes < 100) return "lt_100mb";
  if (megabytes < 500) return "100mb_500mb";
  if (megabytes < 1024) return "500mb_1gb";
  if (megabytes < 5 * 1024) return "1gb_5gb";
  if (megabytes < 20 * 1024) return "5gb_20gb";
  return "gt_20gb";
}
