import { ApiProperty } from "@nestjs/swagger";
import { Column, Entity } from "typeorm";
import { DatabaseEntity } from "../database/database.entity.js";

/**
 * General server-scoped settings store.
 *
 * Keys use the same uppercase snake_case syntax as environment variables, for
 * example `SERVER_UUID` or `GAMEVAULT_PLUS_COOKIE_KEY`. The table replaces the
 * former single-purpose `gamevault_server` table; the server UUID is migrated
 * into this store as a normal setting.
 */
@Entity({ name: "gamevault_server_setting" })
export class GamevaultServerSetting extends DatabaseEntity {
  @Column({ unique: true, nullable: false })
  @ApiProperty({
    description: "Stable setting key in environment-variable syntax",
    example: "SERVER_UUID",
  })
  settingKey!: string;

  @Column({ type: "text", nullable: false })
  @ApiProperty({
    description:
      "Setting value; secrets are stored base64url encoded or encrypted",
  })
  settingValue!: string;
}
