import type { GameVersion } from "../game-version.entity.js";
import type { GamevaultGame } from "../gamevault-game.entity.js";
import type { GameExistence } from "./game-existence.enum.js";

/**
 * Result of checking whether an indexed file is already part of the library.
 */
export interface DuplicateCheckResult {
  /**
   * How the indexed file relates to what is already stored.
   */
  existence: GameExistence;

  /**
   * The stored game the file belongs to, if one was found.
   */
  game?: GamevaultGame;

  /**
   * The stored version row for the exact file path, if one exists. Games
   * indexed before normalized versions were introduced only have legacy scalar
   * fields, so this can be missing even though the file is already indexed.
   */
  version?: GameVersion;
}
