import { Module } from '@nestjs/common';
import { VtuServicesModule } from '../vtu/vtu.module.js';
import { WalletsModule } from '../wallets/wallets.module.js';
import { BotCatalogue } from './bot-catalogue.js';
import { BotService } from './bot.service.js';
import { ConversationStateStore } from './conversation-state.js';
import { WalletLinksService } from './wallet-links.service.js';
import { WalletLinksController, WhatsAppWebhookController } from './whatsapp.controller.js';
import { WhatsAppInboundService } from './whatsapp-inbound.service.js';

@Module({
  imports: [WalletsModule, VtuServicesModule],
  controllers: [WhatsAppWebhookController, WalletLinksController],
  providers: [
    WhatsAppInboundService,
    ConversationStateStore,
    BotCatalogue,
    BotService,
    WalletLinksService,
  ],
})
export class WhatsAppModule {}
