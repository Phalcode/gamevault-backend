import { Injectable } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";

import { GamevaultServerSetting } from "./gamevault-server-setting.entity.js";

const SETTING_KEY = /^[A-Z][A-Z0-9_]*$/;

/**
 * Small key/value store for server-wide settings.
 *
 * Keys follow environment-variable syntax (`SERVER_UUID`,
 * `GAMEVAULT_PLUS_COOKIE_KEY`, ...). Values are opaque strings; callers decide
 * how to encode secrets.
 */
@Injectable()
export class ServerSettingsService {
  constructor(
    @InjectRepository(GamevaultServerSetting)
    private readonly repository: Repository<GamevaultServerSetting>,
  ) {}

  async get(key: string): Promise<string | null> {
    this.requireValidKey(key);
    const row = await this.repository.findOne({
      where: { settingKey: key },
    });
    return row?.settingValue ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.requireValidKey(key);
    const existing = await this.repository.findOne({
      where: { settingKey: key },
    });
    if (existing) {
      existing.settingValue = value;
      await this.repository.save(existing);
      return;
    }
    await this.repository.save(
      this.repository.create({ settingKey: key, settingValue: value }),
    );
  }

  /**
   * Writes a set of settings in one batch, leaving unmentioned keys untouched.
   * Only changed values are saved so a startup does not churn timestamps.
   */
  async upsertMany(values: Record<string, string>): Promise<void> {
    const entries = Object.entries(values);
    for (const [key] of entries) this.requireValidKey(key);
    if (entries.length === 0) return;

    const existingRows = await this.repository.find();
    const existing = new Map(existingRows.map((row) => [row.settingKey, row]));
    const changed: GamevaultServerSetting[] = [];

    for (const [key, value] of entries) {
      const row = existing.get(key);
      if (!row) {
        changed.push(
          this.repository.create({ settingKey: key, settingValue: value }),
        );
        continue;
      }
      if (row.settingValue !== value) {
        row.settingValue = value;
        changed.push(row);
      }
    }

    if (changed.length > 0) await this.repository.save(changed);
  }

  /**
   * Returns the existing value or atomically creates one.
   *
   * A unique index on `setting_key` handles concurrent startup; the loser of
   * the insert race re-reads the winning row.
   */
  async getOrCreate(key: string, createValue: () => string): Promise<string> {
    this.requireValidKey(key);
    const existing = await this.get(key);
    if (existing !== null) return existing;

    const value = createValue();
    try {
      await this.repository.save(
        this.repository.create({ settingKey: key, settingValue: value }),
      );
      return value;
    } catch (error) {
      const again = await this.get(key);
      if (again !== null) return again;
      throw error;
    }
  }

  private requireValidKey(key: string): void {
    if (!SETTING_KEY.test(key)) {
      throw new Error(
        `Invalid server setting key '${key}'. Use uppercase snake_case, e.g. SERVER_UUID.`,
      );
    }
  }
}
