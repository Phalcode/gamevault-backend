import { Injectable, Logger, OnModuleInit } from "@nestjs/common";

import type { AppConfiguration } from "../../configuration.js";
import { isExplicitlyConfigured } from "../../configuration.js";
import { InjectGamevaultConfig } from "../../decorators/inject-gamevault-config.decorator.js";
import { ServerSettingsService } from "./server-settings.service.js";

/**
 * Settings that are managed by their own services and must not be overwritten
 * by the configuration snapshot.
 */
const MANAGED_SETTING_KEYS = new Set(["SERVER_UUID"]);

/**
 * Explicitly configured values that are credential-like and therefore not
 * persisted in plain text.
 */
const SECRET_SETTING_KEYS = new Set(["METADATA_IGDB_CLIENT_ID"]);
const SECRET_KEY_PATTERN = /(PASSWORD|SECRET|PRIVATE_KEY|_SEED|API_KEY)$/;

/** Environment names that resolve to a different configuration key. */
const CONFIGURATION_ALIASES: Record<string, string[]> = {
  WEB_UI_ENABLED: ["SERVER_WEB_UI_ENABLED", "SERVER_LANDING_PAGE_ENABLED"],
  ANALYTICS_ENDPOINTS: ["ANALYTICS_ENDPOINT"],
};

/**
 * Persists the settings that were explicitly provided via environment
 * variables, Docker secret files or the YAML configuration into the general
 * server settings table.
 *
 * Defaults are not written: the table is the future runtime-configuration
 * store, and writing defaults on every start would overwrite runtime edits.
 * Environment/YAML values win and refresh the stored value on startup.
 */
@Injectable()
export class SettingsPersistenceService implements OnModuleInit {
  private readonly logger = new Logger(this.constructor.name);

  constructor(
    private readonly settings: ServerSettingsService,
    @InjectGamevaultConfig() private readonly config: AppConfiguration,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      const values = collectExplicitSettings(this.config);
      await this.settings.upsertMany(values);
      this.logger.log({
        message: "Persisted explicitly configured settings",
        count: Object.keys(values).length,
      });
    } catch (error) {
      this.logger.warn({
        message: "Could not persist configured settings in the database",
        error,
      });
    }
  }
}

/**
 * Builds an env-style key/value snapshot from the effective configuration.
 * Only keys that were explicitly configured (env, secret file or YAML) are
 * included; credential-like keys and self-managed settings are skipped.
 */
export function collectExplicitSettings(
  config: AppConfiguration,
): Record<string, string> {
  const result: Record<string, string> = {};

  const visit = (value: unknown, path: string[]): void => {
    if (value === undefined || value === null) return;

    if (value instanceof RegExp) {
      const key = path.join("_");
      if (shouldPersist(key)) result[key] = value.source;
      return;
    }

    if (Array.isArray(value)) {
      const key = path.join("_");
      if (shouldPersist(key)) result[key] = JSON.stringify(value);
      return;
    }

    if (typeof value === "object") {
      for (const [childKey, childValue] of Object.entries(
        value as Record<string, unknown>,
      )) {
        visit(childValue, [...path, childKey]);
      }
      return;
    }

    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      const key = path.join("_");
      if (shouldPersist(key)) result[key] = String(value);
    }
  };

  visit(config, []);
  return result;
}

function shouldPersist(key: string): boolean {
  if (MANAGED_SETTING_KEYS.has(key)) return false;
  if (SECRET_SETTING_KEYS.has(key)) return false;
  if (SECRET_KEY_PATTERN.test(key)) return false;
  return isExplicitlyConfigured(key) || hasExplicitAlias(key);
}

function hasExplicitAlias(key: string): boolean {
  return (CONFIGURATION_ALIASES[key] ?? []).some((alias) =>
    isExplicitlyConfigured(alias),
  );
}
