import {
  forwardRef,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import lodash from "lodash";
import {
  type DeepPartial,
  type FindManyOptions,
  type FindOneOptions,
  IsNull,
  LessThanOrEqual,
  Or,
  Repository,
} from "typeorm";
import {
  type FindOptions,
  toFindOptionsRelations,
  toFindOptionsSelect,
} from "../../globals.js";
import { logGamevaultGame } from "../../logging.js";
import { DeveloperMetadata } from "../metadata/developers/developer.metadata.entity.js";
import { GameMetadata } from "../metadata/games/game.metadata.entity.js";
import { GameMetadataService } from "../metadata/games/game.metadata.service.js";
import { GenreMetadata } from "../metadata/genres/genre.metadata.entity.js";
import { MetadataService } from "../metadata/metadata.service.js";
import { PublisherMetadata } from "../metadata/publishers/publisher.metadata.entity.js";
import { TagMetadata } from "../metadata/tags/tag.metadata.entity.js";
import { GameVersion } from "./game-version.entity.js";
import { GamevaultGame } from "./gamevault-game.entity.js";
import { type DuplicateCheckResult } from "./models/duplicate-check-result.interface.js";
import { GameExistence } from "./models/game-existence.enum.js";
import { type UpdateGameDto } from "./models/update-game.dto.js";

const { kebabCase, toLower } = lodash;

@Injectable()
export class GamesService {
  private readonly logger = new Logger(this.constructor.name);
  private readonly defaultRelations = toFindOptionsRelations<GamevaultGame>([
    "progresses",
    "progresses.user",
    "bookmarked_users",
    "metadata",
    "provider_metadata",
    "user_metadata",
  ]);

  constructor(
    @InjectRepository(GamevaultGame)
    private readonly gamesRepository: Repository<GamevaultGame>,
    @InjectRepository(GameVersion)
    private readonly gameVersionRepository: Repository<GameVersion>,
    @Inject(forwardRef(() => MetadataService))
    // Cyclic service reference (ESM): intentionally loosely typed to avoid design:paramtypes TDZ
    private readonly metadataService: any,
    @Inject(forwardRef(() => GameMetadataService))
    private readonly gameMetadataService: GameMetadataService,
  ) {}

  public async findOneByGameIdOrFail(
    id: number,
    options: FindOptions,
  ): Promise<GamevaultGame> {
    try {
      const findParameters: FindOneOptions<GamevaultGame> = {
        where: { id },
        relationLoadStrategy: "query",
        loadEagerRelations: true,
        relations: this.defaultRelations,
      };

      if (options.loadDeletedEntities) {
        findParameters.withDeleted = true;
      }

      if (options.filterByAge !== undefined) {
        findParameters.where = {
          id,
          metadata: {
            age_rating: Or(LessThanOrEqual(options.filterByAge), IsNull()),
          },
        };
      }

      return await this.gamesRepository.findOneOrFail(findParameters);
    } catch (error) {
      throw new NotFoundException(
        `Game with id ${id} was not found on the server.`,
        { cause: error },
      );
    }
  }

  /** Retrieves all games from the database. */
  public async find(options: FindOptions): Promise<GamevaultGame[]> {
    const findParameters: FindManyOptions<GamevaultGame> = {
      relationLoadStrategy: "query",
    };

    if (options.loadEagerRelations === false) {
      findParameters.loadEagerRelations = false;
    }

    if (options.select) {
      findParameters.select = toFindOptionsSelect<GamevaultGame>(
        options.select,
      );
    }

    if (options.loadRelations) {
      if (options.loadRelations === true) {
        findParameters.relations = this.defaultRelations;
      } else if (Array.isArray(options.loadRelations))
        findParameters.relations = toFindOptionsRelations<GamevaultGame>(
          options.loadRelations,
        );
    }

    if (options.loadDeletedEntities) {
      findParameters.withDeleted = true;
    }

    if (options.filterByAge !== undefined) {
      if (!options.loadRelations) {
        findParameters.relations = toFindOptionsRelations<GamevaultGame>([
          "metadata",
        ]);
      }
      findParameters.where = {
        metadata: {
          age_rating: Or(LessThanOrEqual(options.filterByAge), IsNull()),
        },
      };
    }

    return this.gamesRepository.find(findParameters);
  }

  /**
   * Returns the newest provider-metadata update time of every active game, per
   * provider slug.
   *
   * The file indexer uses this to refresh only the games whose metadata is
   * actually outdated. Only the mapping table and the timestamps are read, so
   * the metadata payload of the whole library is never loaded for that check.
   *
   * @returns A map of game id to the newest update time per provider slug.
   */
  public async findProviderMetadataFreshness(): Promise<
    Map<number, Map<string, Date>>
  > {
    const rows = await this.gamesRepository
      .createQueryBuilder("game")
      .leftJoin(
        "game.provider_metadata",
        "provider_metadata",
        "provider_metadata.deleted_at IS NULL",
      )
      .select("game.id", "game_id")
      .addSelect("provider_metadata.provider_slug", "provider_slug")
      .addSelect(
        "MAX(COALESCE(provider_metadata.updated_at, provider_metadata.created_at))",
        "updated_at",
      )
      .where("game.deleted_at IS NULL")
      .groupBy("game.id")
      .addGroupBy("provider_metadata.provider_slug")
      .getRawMany<{
        game_id: number | string;
        provider_slug: string | null;
        updated_at: Date | string | null;
      }>();

    const freshness = new Map<number, Map<string, Date>>();
    for (const row of rows) {
      const gameId = Number(row.game_id);
      if (!Number.isFinite(gameId)) {
        continue;
      }

      // Games without any provider metadata still need an entry, so an enabled
      // provider can see that nothing was matched yet.
      const perProvider = freshness.get(gameId) ?? new Map<string, Date>();
      freshness.set(gameId, perProvider);

      if (!row.provider_slug || !row.updated_at) {
        continue;
      }

      const updatedAt = new Date(row.updated_at);
      if (Number.isNaN(updatedAt.getTime())) {
        continue;
      }

      const knownUpdatedAt = perProvider.get(row.provider_slug);
      if (!knownUpdatedAt || knownUpdatedAt < updatedAt) {
        perProvider.set(row.provider_slug, updatedAt);
      }
    }

    return freshness;
  }

  public async findRandom(options: FindOptions): Promise<GamevaultGame> {
    const findParameters: FindManyOptions<GamevaultGame> = {
      relationLoadStrategy: "query",
      loadEagerRelations: false,
      select: toFindOptionsSelect<GamevaultGame>(["id"]),
    };

    if (options.loadDeletedEntities) {
      findParameters.withDeleted = true;
    }

    if (options.filterByAge !== undefined) {
      findParameters.relations = toFindOptionsRelations<GamevaultGame>([
        "metadata",
      ]);
      findParameters.where = {
        metadata: {
          age_rating: Or(LessThanOrEqual(options.filterByAge), IsNull()),
        },
      };
    }

    const game = await this.gamesRepository
      .createQueryBuilder()
      .setFindOptions(findParameters)
      .orderBy("RANDOM()")
      .limit(1)
      .getOneOrFail();

    return this.findOneByGameIdOrFail(game.id, {
      loadDeletedEntities: options.loadDeletedEntities,
      select: options.select,
      loadRelations: options.loadRelations,
    });
  }

  /** Save a game to the database. */
  public async save(game: GamevaultGame): Promise<GamevaultGame> {
    return this.gamesRepository.save(game);
  }

  /** Soft delete a game from the database. */
  public async delete(id: number): Promise<GamevaultGame> {
    // Remove effective metadata
    await this.metadataService.unmap(id, null);
    // Soft remove the game
    return this.gamesRepository.softRemove({ id });
  }

  public async update(id: number, dto: UpdateGameDto) {
    // Finds the game by ID
    const game = await this.findOneByGameIdOrFail(id, {
      loadDeletedEntities: true,
    });

    if (dto.mapping_requests != null) {
      for (const request of dto.mapping_requests) {
        this.logger.log({
          message: "Handling Mapping Request",
          game: logGamevaultGame(game),
          details: request,
        });
        if (request.provider_data_id) {
          await this.metadataService.map(
            id,
            request.provider_slug,
            request.provider_data_id,
            request.provider_priority,
          );
        } else {
          await this.metadataService.unmap(id, request.provider_slug);
        }
      }
    }

    if (dto.user_metadata) {
      this.logger.debug({
        message: "Updating User Metadata",
        game: logGamevaultGame(game),
        user_metadata: dto.user_metadata,
      });
      const updatedUserMetadata: DeepPartial<GameMetadata> =
        game.user_metadata || new GameMetadata();

      updatedUserMetadata.id = updatedUserMetadata.id || undefined;
      updatedUserMetadata.provider_slug = "user";
      updatedUserMetadata.provider_data_id = game.id.toString();
      updatedUserMetadata.created_at =
        updatedUserMetadata.created_at || undefined;
      updatedUserMetadata.updated_at =
        updatedUserMetadata.updated_at || undefined;
      updatedUserMetadata.entity_version =
        updatedUserMetadata.entity_version || undefined;

      if (dto.user_metadata.age_rating != null) {
        updatedUserMetadata.age_rating = dto.user_metadata.age_rating;
      }

      if (dto.user_metadata.title != null) {
        updatedUserMetadata.title = dto.user_metadata.title;
      }

      if (dto.user_metadata.sort_title != null) {
        // Allow user to override sort title
        game.sort_title = dto.user_metadata.sort_title;
      }

      if (dto.user_metadata.release_date != null) {
        updatedUserMetadata.release_date = new Date(
          dto.user_metadata.release_date,
        );
      }

      if (dto.user_metadata.description != null) {
        updatedUserMetadata.description = dto.user_metadata.description;
      }

      if (dto.user_metadata.notes != null) {
        updatedUserMetadata.notes = dto.user_metadata.notes;
      }

      if (dto.user_metadata.average_playtime != null) {
        updatedUserMetadata.average_playtime =
          dto.user_metadata.average_playtime;
      }

      if (dto.user_metadata.cover != null) {
        updatedUserMetadata.cover = dto.user_metadata.cover;
      }

      if (dto.user_metadata.background != null) {
        updatedUserMetadata.background = dto.user_metadata.background;
      }

      if (dto.user_metadata.url_websites != null) {
        updatedUserMetadata.url_websites = dto.user_metadata.url_websites;
      }

      if (dto.user_metadata.rating != null) {
        updatedUserMetadata.rating = dto.user_metadata.rating;
      }

      if (dto.user_metadata.early_access != null) {
        updatedUserMetadata.early_access = dto.user_metadata.early_access;
      }

      if (dto.user_metadata.launch_parameters != null) {
        updatedUserMetadata.launch_parameters =
          dto.user_metadata.launch_parameters;
      }

      if (dto.user_metadata.launch_executable != null) {
        updatedUserMetadata.launch_executable =
          dto.user_metadata.launch_executable;
      }

      if (dto.user_metadata.installer_parameters != null) {
        updatedUserMetadata.installer_parameters =
          dto.user_metadata.installer_parameters;
      }

      if (dto.user_metadata.installer_executable != null) {
        updatedUserMetadata.installer_executable =
          dto.user_metadata.installer_executable;
      }

      if (dto.user_metadata.uninstaller_parameters != null) {
        updatedUserMetadata.uninstaller_parameters =
          dto.user_metadata.uninstaller_parameters;
      }

      if (dto.user_metadata.uninstaller_executable != null) {
        updatedUserMetadata.uninstaller_executable =
          dto.user_metadata.uninstaller_executable;
      }

      if (dto.user_metadata.umu_game_id != null) {
        updatedUserMetadata.umu_game_id = dto.user_metadata.umu_game_id;
      }

      if (dto.user_metadata.umu_store != null) {
        updatedUserMetadata.umu_store = dto.user_metadata.umu_store;
      }

      if (dto.user_metadata.umu_proton_path != null) {
        updatedUserMetadata.umu_proton_path = dto.user_metadata.umu_proton_path;
      }

      if (dto.user_metadata.url_screenshots != null) {
        updatedUserMetadata.url_screenshots = dto.user_metadata.url_screenshots;
      }

      if (dto.user_metadata.url_trailers != null) {
        updatedUserMetadata.url_trailers = dto.user_metadata.url_trailers;
      }

      if (dto.user_metadata.url_gameplays != null) {
        updatedUserMetadata.url_gameplays = dto.user_metadata.url_gameplays;
      }

      const tags = dto.user_metadata.tags;
      if (tags?.length) {
        updatedUserMetadata.tags = tags.map((tag) => {
          return {
            provider_slug: "user",
            provider_data_id: kebabCase(tag),
            name: tag,
          } as TagMetadata;
        });
      }

      const genres = dto.user_metadata.genres;
      if (genres?.length) {
        updatedUserMetadata.genres = genres.map((genre) => {
          return {
            provider_slug: "user",
            provider_data_id: kebabCase(genre),
            name: genre,
          } as GenreMetadata;
        });
      }

      const developers = dto.user_metadata.developers;
      if (developers?.length) {
        updatedUserMetadata.developers = developers.map((developer) => {
          return {
            provider_slug: "user",
            provider_data_id: kebabCase(developer),
            name: developer,
          } as DeveloperMetadata;
        });
      }

      const publishers = dto.user_metadata.publishers;
      if (publishers?.length) {
        updatedUserMetadata.publishers = publishers.map((publisher) => {
          return {
            provider_slug: "user",
            provider_data_id: kebabCase(publisher),
            name: publisher,
          } as PublisherMetadata;
        });
      }

      game.user_metadata =
        await this.gameMetadataService.save(updatedUserMetadata);
      const updatedGame = await this.save(game);
      this.logger.debug({
        message: "Game User Metadata updated",
        game: logGamevaultGame(game),
        user_metadata: updatedGame.user_metadata,
      });
      this.logger.log({
        message: "Game User Metadata updated",
        game: logGamevaultGame(game),
      });
    }

    return this.metadataService.merge(game.id);
  }

  /** Restore a game that has been soft deleted. */
  public async restore(id: number): Promise<GamevaultGame> {
    await this.gamesRepository.recover({ id });
    await this.metadataService.merge(id);
    return this.findOneByGameIdOrFail(id, {
      loadDeletedEntities: false,
    });
  }

  /**
   * Checks if a game exists in the database.
   *
   * This runs once per file during a full index, so it loads only what the
   * comparison needs: the scalar game columns and the version rows. The rest of
   * the relation graph (metadata, progresses, bookmarks) is irrelevant here and
   * loading it used to make a full index far more expensive than the file scan
   * itself.
   */
  public async checkIfExistsInDatabase(
    game: GamevaultGame,
  ): Promise<DuplicateCheckResult> {
    if (!game.file_path || !game.title) {
      throw new InternalServerErrorException(
        game,
        "Dupe-Checking Data not available in indexed game!",
      );
    }

    // Fast path: a file that has already been indexed has a version row for its
    // exact path. The game relation is loaded as an id only, so the relation
    // graph of the game (metadata, progresses, bookmarks) is never read for
    // every unchanged file of the library.
    const matchedVersionByPath = await this.gameVersionRepository.findOne({
      where: { file_path: game.file_path },
      loadRelationIds: { relations: ["game"] },
      withDeleted: true,
    });

    let foundGame: GamevaultGame | undefined;
    if (matchedVersionByPath) {
      const foundGameId = Number(matchedVersionByPath.game);
      if (Number.isFinite(foundGameId)) {
        foundGame =
          (await this.gamesRepository.findOne({
            where: { id: foundGameId },
            relationLoadStrategy: "query",
            loadEagerRelations: false,
            withDeleted: true,
          })) ?? undefined;
      }
    }

    if (foundGame) {
      this.logger.debug({
        message: "Matched indexed game by exact version file path.",
        game: logGamevaultGame(game),
        existingGame: logGamevaultGame(foundGame),
      });
    }

    if (!foundGame) {
      foundGame =
        (await this.gamesRepository.findOne({
          relationLoadStrategy: "query",
          where: {
            file_path: game.file_path,
          },
          relations: toFindOptionsRelations<GamevaultGame>(["versions"]),
          loadEagerRelations: false,
          withDeleted: true,
        })) ?? undefined;
      if (foundGame) {
        this.logger.debug({
          message: "Matched indexed game by legacy game file path.",
          game: logGamevaultGame(game),
          existingGame: logGamevaultGame(foundGame),
        });
      }
    }

    if (!foundGame) {
      // Match on the normalized sort title as well, so titles that only differ
      // in casing, punctuation or a leading article (e.g. "The Roottrees are
      // Dead" vs "The Roottrees Are Dead") resolve to the same game and become
      // versions of it instead of separate games.
      const sortTitle =
        game.sort_title || this.generateSortTitle(game.title ?? "");

      const titleCandidates =
        (await this.gamesRepository.find({
          relationLoadStrategy: "query",
          where: sortTitle
            ? [{ title: game.title }, { sort_title: sortTitle }]
            : { title: game.title },
          relations: toFindOptionsRelations<GamevaultGame>(["versions"]),
          loadEagerRelations: false,
          withDeleted: true,
        })) || [];

      this.logger.debug({
        message: "Trying title-based duplicate matching.",
        game: logGamevaultGame(game),
        candidateCount: titleCandidates.length,
        hasReleaseYear: !!game.release_date,
      });

      if (!foundGame && game.release_date) {
        // Year-tagged files must only merge with same title + same release year.
        foundGame = titleCandidates.find((candidate) =>
          this.hasSameReleaseYear(candidate.release_date, game.release_date),
        );

        if (foundGame) {
          this.logger.debug({
            message: "Matched by title and release year.",
            game: logGamevaultGame(game),
            existingGame: logGamevaultGame(foundGame),
            releaseYear: this.getReleaseYear(game.release_date),
          });
        }
      } else if (!foundGame) {
        // Files without year tag merge into the unknown-year bucket first.
        foundGame = titleCandidates.find(
          (candidate) => !candidate.release_date,
        );

        if (foundGame) {
          this.logger.debug({
            message: "Matched no-year game into no-year title bucket.",
            game: logGamevaultGame(game),
            existingGame: logGamevaultGame(foundGame),
          });
        }

        // Legacy fallback: if no unknown-year bucket exists yet, merge by title.
        if (!foundGame) {
          foundGame = titleCandidates[0];

          if (foundGame) {
            this.logger.debug({
              message: "Matched no-year game by legacy title fallback.",
              game: logGamevaultGame(game),
              existingGame: logGamevaultGame(foundGame),
            });
          }
        }
      }
    }

    if (!foundGame) {
      this.logger.debug({
        message: "No duplicate game match found.",
        game: logGamevaultGame(game),
      });
      return { existence: GameExistence.DOES_NOT_EXIST };
    }

    if (foundGame.deleted_at) {
      return {
        existence: GameExistence.EXISTS_BUT_DELETED_IN_DATABASE,
        game: foundGame,
      };
    }

    // The version row is only loaded by the fast path. The fallback matches run
    // with explicit `versions` relations, so the active version for this path is
    // the one in `foundGame.versions`.
    const matchedVersion: GameVersion | undefined =
      (foundGame.versions || []).find(
        (version) => version.file_path === game.file_path,
      ) ??
      matchedVersionByPath ??
      undefined;
    const hasNormalizedVersions =
      !!matchedVersion || (foundGame.versions || []).length > 0;

    const differences: string[] = [];

    const comparisonFilePath = hasNormalizedVersions
      ? matchedVersion?.file_path
      : foundGame.file_path;
    const comparisonVersion = hasNormalizedVersions
      ? matchedVersion?.version
      : foundGame.version;

    if (comparisonFilePath != game.file_path) {
      differences.push(
        `path: ${comparisonFilePath || "none"} -> ${game.file_path}`,
      );
    }
    if (foundGame.title != game.title) {
      differences.push(`title: ${foundGame.title} -> ${game.title}`);
    }
    if (
      (matchedVersion?.early_access ?? foundGame.early_access) !=
      game.early_access
    ) {
      differences.push(
        `early_access: ${matchedVersion?.early_access ?? foundGame.early_access} -> ${game.early_access}`,
      );
    }
    if (comparisonVersion != game.version) {
      differences.push(
        `version: ${comparisonVersion || "none"} -> ${game.version}`,
      );
    }
    if (
      !this.hasSameReleaseYear(
        matchedVersion?.release_date ?? foundGame.release_date,
        game.release_date,
      )
    ) {
      differences.push(
        `release_year: ${this.getReleaseYear(matchedVersion?.release_date ?? foundGame.release_date) || "none"} -> ${this.getReleaseYear(game.release_date) || "none"}`,
      );
    }
    if (
      (matchedVersion?.size ?? foundGame.size ?? 0).toString() !=
      (game.size ?? 0).toString()
    ) {
      differences.push(
        `size: ${(matchedVersion?.size ?? foundGame.size ?? 0).toString()} -> ${game.size}`,
      );
    }

    if (differences.length > 0) {
      this.logger.debug({
        message: "Game already exists in the database but has been altered.",
        game: {
          id: game.id,
          file_path: game.file_path,
        },
        existingGame: {
          id: foundGame.id,
          file_path: matchedVersion?.file_path,
        },
        differences,
      });
      return {
        existence: GameExistence.EXISTS_BUT_ALTERED,
        game: foundGame,
        version: matchedVersion,
      };
    }

    return {
      existence: GameExistence.EXISTS,
      game: foundGame,
      version: matchedVersion,
    };
  }

  private getReleaseYear(date?: Date): number | undefined {
    if (!date) {
      return undefined;
    }

    const year = new Date(date).getUTCFullYear();
    return Number.isNaN(year) ? undefined : year;
  }

  private hasSameReleaseYear(first?: Date, second?: Date): boolean {
    const firstYear = this.getReleaseYear(first);
    const secondYear = this.getReleaseYear(second);

    if (firstYear == null && secondYear == null) {
      return true;
    }

    return firstYear != null && secondYear != null && firstYear === secondYear;
  }

  public generateSortTitle(title: string): string {
    // List of leading articles to be removed
    const articles: string[] = ["the", "a", "an"];

    // Convert the title to lowercase
    let sortTitle: string = toLower(title).trim();

    // Remove any leading article
    for (const article of articles) {
      const articleWithSpace = `${article} `;
      if (sortTitle.startsWith(articleWithSpace)) {
        sortTitle = sortTitle.substring(articleWithSpace.length);
        break;
      }
    }
    // Remove special characters except alphanumeric and spaces and Replace multiple spaces with a single space and trim
    return sortTitle
      .replace(/[^a-z0-9\s]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }
}
