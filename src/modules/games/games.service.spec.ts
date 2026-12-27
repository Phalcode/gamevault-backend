import {
  InternalServerErrorException,
  NotFoundException,
} from "@nestjs/common";
import { Repository } from "typeorm";
import type { Mocked } from "vitest";
import { GameMetadataService } from "../metadata/games/game.metadata.service.js";
import { MetadataService } from "../metadata/metadata.service.js";
import { GameVersion } from "./game-version.entity.js";
import { GamesService } from "./games.service.js";
import { GamevaultGame } from "./gamevault-game.entity.js";
import { GameExistence } from "./models/game-existence.enum.js";
import { GameType } from "./models/game-type.enum.js";

describe("GamesService", () => {
  let service: GamesService;
  let gamesRepository: Mocked<Repository<GamevaultGame>>;
  let gameVersionRepository: Mocked<Repository<GameVersion>>;
  let metadataService: Mocked<MetadataService>;
  let gameMetadataService: Mocked<GameMetadataService>;

  const createMockGame = (
    overrides: Partial<GamevaultGame> = {},
  ): GamevaultGame => {
    const game = new GamevaultGame();
    game.id = 1;
    game.title = "Test Game";
    game.file_path = "/files/Test Game (2023).zip";
    game.size = 1000n;
    game.type = GameType.WINDOWS_SETUP;
    game.early_access = false;
    game.version = "v1.0.0";
    game.download_count = 0;
    game.provider_metadata = [];
    Object.assign(game, overrides);
    return game;
  };

  beforeEach(() => {
    gamesRepository = {
      findOneOrFail: vi.fn(),
      findOne: vi.fn(),
      find: vi.fn(),
      save: vi.fn(),
      softRemove: vi.fn(),
      recover: vi.fn(),
      createQueryBuilder: vi.fn(),
    } as any;

    metadataService = {
      unmap: vi.fn(),
      map: vi.fn(),
      merge: vi.fn(),
      addUpdateMetadataJob: vi.fn(),
    } as any;

    gameMetadataService = {
      save: vi.fn(),
    } as any;

    gameVersionRepository = {
      findOne: vi.fn(),
    } as any;

    service = new GamesService(
      gamesRepository,
      gameVersionRepository,
      metadataService,
      gameMetadataService,
    );
  });

  describe("generateSortTitle", () => {
    it("should remove leading 'the'", () => {
      expect(service.generateSortTitle("The Witcher 3")).toBe("witcher 3");
    });

    it("should remove leading 'a'", () => {
      expect(service.generateSortTitle("A Tale of Paper")).toBe(
        "tale of paper",
      );
    });

    it("should remove leading 'an'", () => {
      expect(service.generateSortTitle("An Epic Adventure")).toBe(
        "epic adventure",
      );
    });

    it("should convert to lowercase", () => {
      expect(service.generateSortTitle("Grand Theft Auto V")).toBe(
        "grand theft auto v",
      );
    });

    it("should remove special characters", () => {
      expect(service.generateSortTitle("Tom Clancy's Splinter Cell")).toBe(
        "tom clancys splinter cell",
      );
    });

    it("should handle empty string", () => {
      expect(service.generateSortTitle("")).toBe("");
    });

    it("should handle string with only special characters", () => {
      expect(service.generateSortTitle("!@#$%")).toBe("");
    });

    it("should collapse multiple spaces", () => {
      expect(service.generateSortTitle("Game   With   Spaces")).toBe(
        "game with spaces",
      );
    });

    it("should trim whitespace", () => {
      expect(service.generateSortTitle("  Trimmed Title  ")).toBe(
        "trimmed title",
      );
    });

    it("should not remove 'the' from middle of title", () => {
      expect(service.generateSortTitle("Into the Breach")).toBe(
        "into the breach",
      );
    });

    it("should handle titles with numbers", () => {
      expect(service.generateSortTitle("7 Days to Die")).toBe("7 days to die");
    });

    it("should not strip 'The' when it is the entire title (no trailing space match)", () => {
      // generateSortTitle only strips articles followed by a space
      expect(service.generateSortTitle("The")).toBe("the");
    });

    it("should not strip 'A' when it is the entire title (no trailing space match)", () => {
      expect(service.generateSortTitle("A")).toBe("a");
    });

    it("should not modify titles without leading articles", () => {
      expect(service.generateSortTitle("Doom Eternal")).toBe("doom eternal");
    });

    it("should strip only one leading article", () => {
      expect(service.generateSortTitle("The A Game")).toBe("a game");
    });
  });

  describe("findOneByGameIdOrFail", () => {
    it("should return game when found", async () => {
      const mockGame = createMockGame();
      gamesRepository.findOneOrFail.mockResolvedValue(mockGame);
      const result = await service.findOneByGameIdOrFail(1, {
        loadDeletedEntities: false,
      });
      expect(result).toEqual(mockGame);
    });

    it("should throw NotFoundException when game not found", async () => {
      gamesRepository.findOneOrFail.mockRejectedValue(new Error("Not found"));
      await expect(
        service.findOneByGameIdOrFail(999, { loadDeletedEntities: false }),
      ).rejects.toThrow(NotFoundException);
    });

    it("should include deleted entities when option is set", async () => {
      const mockGame = createMockGame();
      gamesRepository.findOneOrFail.mockResolvedValue(mockGame);
      await service.findOneByGameIdOrFail(1, { loadDeletedEntities: true });
      expect(gamesRepository.findOneOrFail).toHaveBeenCalledWith(
        expect.objectContaining({ withDeleted: true }),
      );
    });

    it.each([0, 18])(
      "should filter by age rating when filterByAge is set (%i)",
      async (age) => {
        const mockGame = createMockGame();
        gamesRepository.findOneOrFail.mockResolvedValue(mockGame);
        await service.findOneByGameIdOrFail(1, {
          loadDeletedEntities: false,
          filterByAge: age,
        });
        expect(gamesRepository.findOneOrFail).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              id: 1,
              metadata: expect.anything(),
            }),
          }),
        );
      },
    );
  });

  describe("find", () => {
    it("should return all games", async () => {
      const games = [createMockGame(), createMockGame({ id: 2 })];
      gamesRepository.find.mockResolvedValue(games);
      const result = await service.find({
        loadDeletedEntities: false,
        loadRelations: false,
      });
      expect(result).toHaveLength(2);
    });

    it("should load relations when specified", async () => {
      gamesRepository.find.mockResolvedValue([]);
      await service.find({ loadDeletedEntities: false, loadRelations: true });
      expect(gamesRepository.find).toHaveBeenCalledWith(
        expect.objectContaining({
          relations: expect.objectContaining({ progresses: { user: true } }),
        }),
      );
    });

    it.each([0, 18])(
      "should add the metadata relation and age filter when filterByAge is set (%i)",
      async (age) => {
        gamesRepository.find.mockResolvedValue([]);
        await service.find({ loadDeletedEntities: false, filterByAge: age });
        expect(gamesRepository.find).toHaveBeenCalledWith(
          expect.objectContaining({
            relations: expect.anything(),
            where: expect.objectContaining({ metadata: expect.anything() }),
          }),
        );
      },
    );
  });

  describe("save", () => {
    it("should save a game and return it", async () => {
      const game = createMockGame();
      gamesRepository.save.mockResolvedValue(game);
      const result = await service.save(game);
      expect(result).toEqual(game);
      expect(gamesRepository.save).toHaveBeenCalledWith(game);
    });
  });

  describe("delete", () => {
    it("should soft delete a game and unmap metadata", async () => {
      const game = createMockGame();
      gamesRepository.softRemove.mockResolvedValue({
        ...game,
        deleted_at: new Date(),
      } as any);
      await service.delete(1);
      expect(metadataService.unmap).toHaveBeenCalledWith(1, null);
      expect(gamesRepository.softRemove).toHaveBeenCalledWith({ id: 1 });
    });
  });

  describe("restore", () => {
    it("should recover the game, merge metadata, and return the reloaded game", async () => {
      const game = createMockGame({ id: 5 });
      gamesRepository.recover.mockResolvedValue({ id: 5 } as any);
      metadataService.merge.mockResolvedValue(game);
      gamesRepository.findOneOrFail.mockResolvedValue(game);

      const result = await service.restore(5);

      expect(gamesRepository.recover).toHaveBeenCalledWith({ id: 5 });
      expect(metadataService.merge).toHaveBeenCalledWith(5);
      expect(result).toEqual(game);
    });
  });

  describe("update", () => {
    it("should handle mapping requests with and without provider data", async () => {
      const game = createMockGame();
      gamesRepository.findOneOrFail.mockResolvedValue(game);
      gamesRepository.save.mockImplementation(async (g) => g as any);
      metadataService.merge.mockResolvedValue(game);

      await service.update(1, {
        mapping_requests: [
          {
            provider_slug: "igdb",
            provider_data_id: "123",
            provider_priority: 1,
          },
          { provider_slug: "steam" },
        ],
      } as any);

      expect(metadataService.map).toHaveBeenCalledWith(1, "igdb", "123", 1);
      expect(metadataService.unmap).toHaveBeenCalledWith(1, "steam");
      expect(metadataService.merge).toHaveBeenCalledWith(1);
    });

    it("should map user metadata fields and relation names", async () => {
      const game = createMockGame();
      gamesRepository.findOneOrFail.mockResolvedValue(game);
      gameMetadataService.save.mockImplementation(
        async (m) => ({ ...m, id: 1 }) as any,
      );
      gamesRepository.save.mockImplementation(async (g) => g as any);
      metadataService.merge.mockResolvedValue(game);

      const result = await service.update(1, {
        user_metadata: {
          title: "New Title",
          sort_title: "new title",
          release_date: "2020-01-01",
          rating: 90,
          tags: ["Action", "RPG"],
          genres: ["RPG"],
          developers: ["Studio"],
          publishers: ["Pub"],
        },
      } as any);

      expect(result).toBe(game);
      expect(game.sort_title).toBe("new title");
      expect(game.user_metadata).toMatchObject({
        title: "New Title",
        rating: 90,
        tags: expect.arrayContaining([
          expect.objectContaining({ name: "Action", provider_slug: "user" }),
        ]),
      });
      expect(gameMetadataService.save).toHaveBeenCalled();
      expect(metadataService.merge).toHaveBeenCalledWith(1);
    });
  });

  describe("checkIfExistsInDatabase", () => {
    it("should return DOES_NOT_EXIST when game is new", async () => {
      const game = createMockGame();
      gamesRepository.findOne.mockResolvedValueOnce(null); // by file_path
      gamesRepository.find.mockResolvedValueOnce([]); // by title candidates
      const { existence } = await service.checkIfExistsInDatabase(game);
      expect(existence).toBe(GameExistence.DOES_NOT_EXIST);
    });

    it("should match title candidates by the normalized sort title", async () => {
      const game = createMockGame({
        title: "The Roottrees are Dead",
        sort_title: "roottrees are dead",
      });
      gamesRepository.findOne.mockResolvedValueOnce(null); // by file_path
      gamesRepository.find.mockResolvedValueOnce([]);

      await service.checkIfExistsInDatabase(game);

      expect(gamesRepository.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: [
            { title: "The Roottrees are Dead" },
            { sort_title: "roottrees are dead" },
          ],
        }),
      );
    });

    it("should merge a same-title file that only differs in casing", async () => {
      const game = createMockGame({
        title: "The Roottrees Are Dead",
        sort_title: "roottrees are dead",
      });
      gamesRepository.findOne.mockResolvedValueOnce(null); // by file_path
      gamesRepository.find.mockResolvedValueOnce([
        createMockGame({
          id: 2,
          title: "The Roottrees are Dead",
          sort_title: "roottrees are dead",
          deleted_at: undefined,
        }),
      ]);

      const { existence } = await service.checkIfExistsInDatabase(game);

      expect(existence).not.toBe(GameExistence.DOES_NOT_EXIST);
    });

    it("should not merge year-tagged games across different years", async () => {
      const game = createMockGame({
        release_date: new Date("2025-01-01T00:00:00.000Z"),
      });

      gamesRepository.findOne.mockResolvedValueOnce(null); // by file_path
      gamesRepository.find.mockResolvedValueOnce([
        createMockGame({ release_date: new Date("2013-01-01T00:00:00.000Z") }),
      ]); // same title, different year

      const { existence } = await service.checkIfExistsInDatabase(game);
      expect(existence).toBe(GameExistence.DOES_NOT_EXIST);
    });

    it("should merge year-tagged game when title and release year match", async () => {
      const game = createMockGame({
        release_date: new Date("2025-01-01T00:00:00.000Z"),
      });

      gamesRepository.findOne.mockResolvedValueOnce(null); // by file_path
      gamesRepository.find.mockResolvedValueOnce([
        createMockGame({
          release_date: new Date("2025-06-15T00:00:00.000Z"),
          deleted_at: undefined,
        }),
      ]);

      const { existence } = await service.checkIfExistsInDatabase(game);
      expect(existence).toBe(GameExistence.EXISTS);
    });

    it("should merge no-year game into no-year title bucket", async () => {
      const game = createMockGame({ release_date: undefined });

      gamesRepository.findOne.mockResolvedValueOnce(null); // by file_path
      gamesRepository.find.mockResolvedValueOnce([
        createMockGame({ release_date: new Date("2020-01-01T00:00:00.000Z") }),
        createMockGame({ release_date: undefined, deleted_at: undefined }),
      ]);

      const { existence } = await service.checkIfExistsInDatabase(game);
      expect(existence).toBe(GameExistence.EXISTS);
    });

    it("should return EXISTS when game is identical", async () => {
      const game = createMockGame();
      gamesRepository.findOne.mockResolvedValueOnce(
        createMockGame({ deleted_at: undefined }),
      );
      const { existence } = await service.checkIfExistsInDatabase(game);
      expect(existence).toBe(GameExistence.EXISTS);
    });

    const createMatchingVersion = (
      overrides: Record<string, unknown> = {},
    ) => ({
      id: 5,
      file_path: "/files/Test Game (2023).zip",
      version: "v1.0.0",
      early_access: false,
      release_date: undefined,
      size: 1000n,
      type: GameType.WINDOWS_SETUP,
      deleted_at: undefined,
      ...overrides,
    });

    it("should match a game via the normalized version path", async () => {
      const game = createMockGame();
      const foundGame = createMockGame({ deleted_at: undefined });
      gameVersionRepository.findOne.mockResolvedValue({
        ...createMatchingVersion(),
        game: foundGame.id,
      } as any);
      gamesRepository.findOne.mockResolvedValueOnce(foundGame);

      const result = await service.checkIfExistsInDatabase(game);

      expect(result.existence).toBe(GameExistence.EXISTS);
      expect(result.game).toBe(foundGame);
      // The slow fallbacks match by path or title instead.
      expect(gamesRepository.find).not.toHaveBeenCalled();
    });

    it("should return EXISTS_BUT_DELETED_IN_DATABASE for soft-deleted game", async () => {
      const game = createMockGame();
      gamesRepository.findOne.mockResolvedValueOnce(
        createMockGame({ deleted_at: new Date() }),
      );
      const { existence, game: foundGame } =
        await service.checkIfExistsInDatabase(game);
      expect(existence).toBe(GameExistence.EXISTS_BUT_DELETED_IN_DATABASE);
      expect(foundGame).toBeDefined();
    });

    it("should return the matched version row for an unchanged file", async () => {
      const game = createMockGame();
      gameVersionRepository.findOne.mockResolvedValue({
        ...createMatchingVersion(),
        game: game.id,
      } as any);
      gamesRepository.findOne.mockResolvedValueOnce(
        createMockGame({ deleted_at: undefined }),
      );

      const result = await service.checkIfExistsInDatabase(game);

      expect(result.existence).toBe(GameExistence.EXISTS);
      expect(result.version?.id).toBe(5);
      expect(result.game).toBeDefined();
    });

    it("should not load the relation graph of the matched game", async () => {
      const game = createMockGame();
      gameVersionRepository.findOne.mockResolvedValue({
        ...createMatchingVersion(),
        game: game.id,
      } as any);
      gamesRepository.findOne.mockResolvedValueOnce(
        createMockGame({ deleted_at: undefined }),
      );

      await service.checkIfExistsInDatabase(game);

      // The version query only loads the game id, and the game itself is read
      // without eager relations.
      expect(gameVersionRepository.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ loadRelationIds: { relations: ["game"] } }),
      );
      expect(gamesRepository.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ loadEagerRelations: false }),
      );
    });

    it("should return EXISTS_BUT_ALTERED when game has changes", async () => {
      const game = createMockGame({ title: "New Title" });
      gamesRepository.findOne.mockResolvedValueOnce(
        createMockGame({ title: "Old Title", deleted_at: undefined }),
      );
      const { existence } = await service.checkIfExistsInDatabase(game);
      expect(existence).toBe(GameExistence.EXISTS_BUT_ALTERED);
    });

    it("should throw InternalServerErrorException for game without required data", async () => {
      const game = createMockGame({
        file_path: undefined,
        title: undefined,
      } as any);
      await expect(service.checkIfExistsInDatabase(game)).rejects.toThrow(
        InternalServerErrorException,
      );
    });
  });

  describe("findRandom", () => {
    it("should return a random game", async () => {
      const mockGame = createMockGame();
      const mockQb = {
        setFindOptions: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        getOneOrFail: vi.fn().mockResolvedValue({ id: 1 }),
      };
      gamesRepository.createQueryBuilder.mockReturnValue(mockQb as any);
      gamesRepository.findOneOrFail.mockResolvedValue(mockGame);

      const result = await service.findRandom({
        loadDeletedEntities: false,
        loadRelations: true,
      });
      expect(result).toBeDefined();
      expect(result.id).toBe(1);
    });

    it.each([0, 18])(
      "should apply the age filter when filterByAge is set (%i)",
      async (age) => {
        const mockGame = createMockGame();
        const mockQb = {
          setFindOptions: vi.fn().mockReturnThis(),
          orderBy: vi.fn().mockReturnThis(),
          limit: vi.fn().mockReturnThis(),
          getOneOrFail: vi.fn().mockResolvedValue({ id: 1 }),
        };
        gamesRepository.createQueryBuilder.mockReturnValue(mockQb as any);
        gamesRepository.findOneOrFail.mockResolvedValue(mockGame);

        await service.findRandom({
          loadDeletedEntities: false,
          filterByAge: age,
        });
        const options = mockQb.setFindOptions.mock.calls[0][0];
        expect(options.where).toMatchObject({ metadata: expect.anything() });
      },
    );

    it("should include deleted entities when loadDeletedEntities is true", async () => {
      const mockGame = createMockGame();
      const mockQb = {
        setFindOptions: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        getOneOrFail: vi.fn().mockResolvedValue({ id: 1 }),
      };
      gamesRepository.createQueryBuilder.mockReturnValue(mockQb as any);
      gamesRepository.findOneOrFail.mockResolvedValue(mockGame);

      await service.findRandom({ loadDeletedEntities: true });
      const options = mockQb.setFindOptions.mock.calls[0][0];
      expect(options.withDeleted).toBe(true);
    });
  });

  describe("find", () => {
    it("should skip eager relations when asked to", async () => {
      gamesRepository.find.mockResolvedValueOnce([]);

      await service.find({ loadEagerRelations: false });

      expect(gamesRepository.find).toHaveBeenCalledWith(
        expect.objectContaining({ loadEagerRelations: false }),
      );
    });
  });

  describe("findProviderMetadataFreshness", () => {
    const createFreshnessQueryBuilder = (rows: unknown[]) => {
      const queryBuilder = {
        leftJoin: vi.fn().mockReturnThis(),
        select: vi.fn().mockReturnThis(),
        addSelect: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        groupBy: vi.fn().mockReturnThis(),
        addGroupBy: vi.fn().mockReturnThis(),
        getRawMany: vi.fn().mockResolvedValue(rows),
      };
      gamesRepository.createQueryBuilder.mockReturnValue(queryBuilder as any);
      return queryBuilder;
    };

    it("should group the newest metadata update per game and provider", async () => {
      const older = new Date("2024-01-01T00:00:00.000Z");
      const newer = new Date("2025-01-01T00:00:00.000Z");
      createFreshnessQueryBuilder([
        { game_id: 1, provider_slug: "igdb", updated_at: older },
        { game_id: 1, provider_slug: "igdb", updated_at: newer },
        { game_id: 2, provider_slug: null, updated_at: null },
      ]);

      const freshness = await service.findProviderMetadataFreshness();

      expect(freshness.get(1)?.get("igdb")).toEqual(newer);
      // A game without any provider metadata still needs an entry.
      expect(freshness.has(2)).toBe(true);
      expect(freshness.get(2)?.size).toBe(0);
    });

    it("should ignore rows without a usable timestamp", async () => {
      createFreshnessQueryBuilder([
        { game_id: 3, provider_slug: "igdb", updated_at: "not-a-date" },
      ]);

      const freshness = await service.findProviderMetadataFreshness();

      expect(freshness.get(3)?.has("igdb")).toBe(false);
    });
  });
});
