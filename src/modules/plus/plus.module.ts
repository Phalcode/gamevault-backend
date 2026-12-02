import { Module } from "@nestjs/common";

import { PlusBrokerClient } from "./plus-broker.client.js";
import { PlusCookieCodec } from "./plus-cookie.js";
import { PlusSecretStore } from "./plus-secret.store.js";
import { PlusController } from "./plus.controller.js";
import { PlusService } from "./plus.service.js";

@Module({
  controllers: [PlusController],
  providers: [PlusService, PlusBrokerClient, PlusCookieCodec, PlusSecretStore],
})
export class PlusModule {}
