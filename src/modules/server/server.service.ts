import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { randomUUID } from "node:crypto";

import type { AppConfiguration } from "../../configuration.js";
import { InjectGamevaultConfig } from "../../decorators/inject-gamevault-config.decorator.js";
import { ServerSettingsService } from "./server-settings.service.js";

export const SERVER_UUID_SETTING = "SERVER_UUID";

@Injectable()
export class ServerService implements OnModuleInit {
  private readonly logger = new Logger(ServerService.name);
  private serverUuid?: string;
  private uuidPromise: Promise<string> | null = null;

  constructor(
    private readonly settings: ServerSettingsService,
    @InjectGamevaultConfig() private readonly config: AppConfiguration,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.getOrCreateServerUuid();
  }

  /**
   * Returns the persistent server UUID.
   *
   * Existing installations are migrated from the former `gamevault_server`
   * table into the generic settings store under `SERVER_UUID`. New
   * installations create the value there. When `SERVER_UUID` is configured it
   * is authoritative and refreshes the stored value on startup.
   */
  async getOrCreateServerUuid(): Promise<string> {
    if (this.serverUuid) return this.serverUuid;
    this.uuidPromise ??= this.loadOrCreateServerUuid();
    try {
      const uuid = await this.uuidPromise;
      this.serverUuid = uuid;
      return uuid;
    } catch (error) {
      this.uuidPromise = null;
      throw error;
    }
  }

  getServerUuid(): string | undefined {
    return this.serverUuid;
  }

  private async loadOrCreateServerUuid(): Promise<string> {
    const configured = this.config.SERVER.UUID?.trim();
    const existing = await this.settings.get(SERVER_UUID_SETTING);

    // An explicit SERVER_UUID is authoritative and refreshes the stored value,
    // just like every other environment override.
    if (configured) {
      if (existing !== configured) {
        await this.settings.set(SERVER_UUID_SETTING, configured);
        this.logger.log("Server UUID overridden by SERVER_UUID configuration");
      }
      return configured;
    }

    if (existing) return existing;

    const uuid = await this.settings.getOrCreate(SERVER_UUID_SETTING, () =>
      randomUUID(),
    );
    this.logger.log("Created server UUID in the settings store");
    return uuid;
  }
}
