import { MigrationInterface, type QueryRunner } from "typeorm";

/**
 * Replaces the single-purpose `gamevault_server` table with the general
 * server settings store. The existing server UUID becomes the `SERVER_UUID`
 * setting before the old table is dropped.
 */
export class GamevaultServerSettings1790000000000 implements MigrationInterface {
  name = "GamevaultServerSettings1790000000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS gamevault_server_setting (
        id SERIAL NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT now(),
        updated_at TIMESTAMP NOT NULL DEFAULT now(),
        deleted_at TIMESTAMP,
        entity_version integer NOT NULL DEFAULT 1,
        setting_key character varying NOT NULL,
        setting_value text NOT NULL,
        CONSTRAINT PK_gamevault_server_setting_id PRIMARY KEY (id)
      );
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS IDX_gamevault_server_setting_id
      ON gamevault_server_setting (id);
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS UQ_gamevault_server_setting_key
      ON gamevault_server_setting (setting_key);
    `);

    // Migrate the UUID from the old table, if a row exists.
    await queryRunner.query(`
      INSERT INTO gamevault_server_setting (setting_key, setting_value)
      SELECT 'SERVER_UUID', uuid
      FROM gamevault_server
      WHERE NOT EXISTS (
        SELECT 1 FROM gamevault_server_setting WHERE setting_key = 'SERVER_UUID'
      )
      LIMIT 1;
    `);

    await queryRunner.query(`
      DROP TABLE IF EXISTS gamevault_server;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS gamevault_server (
        id SERIAL NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT now(),
        updated_at TIMESTAMP NOT NULL DEFAULT now(),
        deleted_at TIMESTAMP,
        entity_version integer NOT NULL DEFAULT 1,
        uuid character varying NOT NULL,
        CONSTRAINT PK_gamevault_server_id PRIMARY KEY (id),
        CONSTRAINT UQ_gamevault_server_uuid UNIQUE (uuid)
      );
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS IDX_gamevault_server_id ON gamevault_server (id);
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS IDX_gamevault_server_uuid ON gamevault_server (uuid);
    `);

    await queryRunner.query(`
      INSERT INTO gamevault_server (uuid)
      SELECT setting_value
      FROM gamevault_server_setting
      WHERE setting_key = 'SERVER_UUID'
      LIMIT 1;
    `);

    await queryRunner.query(`
      DROP TABLE IF EXISTS gamevault_server_setting;
    `);
  }
}
