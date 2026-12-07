import { compare, getRounds, hash } from "bcrypt";
import { DataSource, type DataSourceOptions } from "typeorm";
import configuration from "../../configuration.js";
import { Session } from "../auth/session.entity.js";
import { SessionService } from "../auth/session.service.js";
import { BasicAuthenticationStrategy } from "../auth/strategies/basic-auth.strategy.js";
import { getDatabaseConfiguration } from "../database/db_configuration.js";
import { GameVersion } from "../games/game-version.entity.js";
import { GamesService } from "../games/games.service.js";
import { GamevaultGame } from "../games/gamevault-game.entity.js";
import { Media } from "../media/media.entity.js";
import { DeveloperMetadata } from "../metadata/developers/developer.metadata.entity.js";
import { GameMetadata } from "../metadata/games/game.metadata.entity.js";
import { GenreMetadata } from "../metadata/genres/genre.metadata.entity.js";
import { PublisherMetadata } from "../metadata/publishers/publisher.metadata.entity.js";
import { TagMetadata } from "../metadata/tags/tag.metadata.entity.js";
import { Progress } from "../progresses/progress.entity.js";
import { GamevaultUser } from "./gamevault-user.entity.js";
import { Role } from "./models/role.enum.js";
import { PASSWORD_HASH_COST, UsersService } from "./users.service.js";

describe("Password hash upgrades", () => {
  let dataSource: DataSource;

  beforeEach(async () => {
    const databaseConfiguration = getDatabaseConfiguration({
      ...configuration,
      DB: { ...configuration.DB, SYSTEM: "SQLITE", SYNCHRONIZE: true },
      TESTING: { ...configuration.TESTING, IN_MEMORY_DB: true },
    });
    dataSource = new DataSource({
      ...databaseConfiguration,
      entities: [
        GamevaultUser,
        Session,
        GamevaultGame,
        GameVersion,
        Media,
        Progress,
        GameMetadata,
        DeveloperMetadata,
        GenreMetadata,
        PublisherMetadata,
        TagMetadata,
      ],
    } as DataSourceOptions);
    await dataSource.initialize();
  });

  afterEach(async () => {
    if (dataSource.isInitialized) await dataSource.destroy();
  });

  it("upgrades only the authenticated user's password hash", async () => {
    const repository = dataSource.getRepository(GamevaultUser);
    const password = "example-password";
    const oldHash = await hash(password, 10);
    const [user, neighbor] = await repository.save([
      repository.create({
        username: "player",
        password: oldHash,
        api_key: "player-api-key",
        activated: true,
        role: Role.USER,
      }),
      repository.create({
        username: "neighbor",
        password: oldHash,
        api_key: "neighbor-api-key",
        activated: true,
        role: Role.USER,
      }),
    ]);
    const usersService = new UsersService(
      repository,
      {},
      {} as GamesService,
      {} as SessionService,
      configuration,
    );
    const strategy = new BasicAuthenticationStrategy(usersService);
    const request = {} as { user: GamevaultUser };

    const authenticatedUser = await strategy.validate(
      request,
      "player",
      password,
    );

    expect(authenticatedUser.id).toBe(user.id);
    expect(request.user.id).toBe(user.id);
    const storedUser = await repository.findOneOrFail({
      where: { id: user.id },
      select: { id: true, password: true },
    });
    const storedNeighbor = await repository.findOneOrFail({
      where: { id: neighbor.id },
      select: { id: true, password: true },
    });
    expect(getRounds(storedUser.password)).toBe(PASSWORD_HASH_COST);
    expect(await compare(password, storedUser.password)).toBe(true);
    expect(storedNeighbor.password).toBe(oldHash);
  });

  it("preserves a password changed after authentication", async () => {
    const repository = dataSource.getRepository(GamevaultUser);
    const password = "old-password";
    const oldHash = await hash(password, 10);
    const [user, neighbor] = await repository.save([
      repository.create({
        username: "player",
        password: oldHash,
        api_key: "player-api-key",
        activated: true,
        role: Role.USER,
      }),
      repository.create({
        username: "neighbor",
        password: oldHash,
        api_key: "neighbor-api-key",
        activated: true,
        role: Role.USER,
      }),
    ]);
    const usersService = new UsersService(
      repository,
      {},
      {} as GamesService,
      {} as SessionService,
      configuration,
    );
    const authenticatedSnapshot = await usersService.findUserForAuthOrFail({
      username: "player",
    });
    const newPassword = "new-password";
    const changedHash = await hash(newPassword, PASSWORD_HASH_COST);
    await repository.update(user.id, { password: changedHash });
    const logUpgrade = vi.spyOn((usersService as any).logger, "debug");

    await usersService.rehashPasswordIfNeeded(authenticatedSnapshot, password);

    const storedUser = await repository.findOneOrFail({
      where: { id: user.id },
      select: { id: true, password: true },
    });
    const storedNeighbor = await repository.findOneOrFail({
      where: { id: neighbor.id },
      select: { id: true, password: true },
    });
    expect(storedUser.password).toBe(changedHash);
    expect(await compare(newPassword, storedUser.password)).toBe(true);
    expect(await compare(password, storedUser.password)).toBe(false);
    expect(storedNeighbor.password).toBe(oldHash);
    expect(logUpgrade).not.toHaveBeenCalled();
  });
});
