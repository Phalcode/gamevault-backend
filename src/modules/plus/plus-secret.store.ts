import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { createHash, randomBytes } from "node:crypto";

import type { AppConfiguration } from "../../configuration.js";
import { InjectGamevaultConfig } from "../../decorators/inject-gamevault-config.decorator.js";
import { ServerSettingsService } from "../server/server-settings.service.js";

/** Env-style setting key; the value is the AES key, base64url encoded. */
export const PLUS_COOKIE_KEY_SETTING = "GAMEVAULT_PLUS_COOKIE_KEY";
const KEY_BYTES = 32;

/**
 * Key for the GameVault+ HttpOnly cookies.
 *
 * The key lives in the general server settings store and survives a restart
 * because every GameVault server already has a database. If the database is
 * unavailable during startup, the store falls back to AUTH.SEED so the server
 * still starts; such a restart only means signing in again.
 */
@Injectable()
export class PlusSecretStore implements OnModuleInit {
  private readonly logger = new Logger(this.constructor.name);
  private key: Buffer | null = null;

  constructor(
    private readonly settings: ServerSettingsService,
    @InjectGamevaultConfig() private readonly config: AppConfiguration,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.loadOrCreate();
  }

  getKey(): Buffer {
    if (!this.key) {
      this.key = this.fallbackKey();
    }
    return this.key;
  }

  private async loadOrCreate(): Promise<void> {
    try {
      let value = await this.settings.get(PLUS_COOKIE_KEY_SETTING);
      if (value === null) {
        value = await this.settings.getOrCreate(PLUS_COOKIE_KEY_SETTING, () =>
          this.newKeyString(),
        );
      }

      let decoded = Buffer.from(value, "base64url");
      if (decoded.length !== KEY_BYTES) {
        this.logger.warn({
          message:
            "The stored GameVault+ cookie key is invalid; rotating it and invalidating existing sessions",
        });
        value = this.newKeyString();
        await this.settings.set(PLUS_COOKIE_KEY_SETTING, value);
        decoded = Buffer.from(value, "base64url");
      }

      this.key = decoded;
    } catch (error) {
      this.logger.warn({
        message:
          "Could not persist the GameVault+ cookie key in the database; using AUTH.SEED fallback",
        error,
      });
      this.key = this.fallbackKey();
    }
  }

  private newKeyString(): string {
    return randomBytes(KEY_BYTES).toString("base64url");
  }

  private fallbackKey(): Buffer {
    return createHash("sha256").update(this.config.AUTH.SEED).digest();
  }
}
