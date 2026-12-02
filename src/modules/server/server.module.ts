import { Global, Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";

import { GamevaultServerSetting } from "./gamevault-server-setting.entity.js";
import { ServerSettingsService } from "./server-settings.service.js";
import { ServerService } from "./server.service.js";
import { SettingsPersistenceService } from "./settings-persistence.service.js";

@Global()
@Module({
  imports: [TypeOrmModule.forFeature([GamevaultServerSetting])],
  providers: [ServerService, ServerSettingsService, SettingsPersistenceService],
  exports: [ServerService, ServerSettingsService],
})
export class ServerModule {}
