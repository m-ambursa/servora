import { Global, Module } from '@nestjs/common';
import { AppConfig } from '../../common/config/app-config.js';
import { MockVtuProvider } from './mock-vtu.provider.js';
import { VmonieProvider } from './vmonie.provider.js';
import { VtpassProvider } from './vtpass.provider.js';
import { VTU_PROVIDERS, type VtuProviderAdapter } from './vtu-provider.port.js';

/** Configured VTU adapters. Real adapters need credentials; the mock is dev/test only. */
@Global()
@Module({
  providers: [
    {
      provide: VTU_PROVIDERS,
      inject: [AppConfig],
      useFactory: (config: AppConfig): VtuProviderAdapter[] => {
        const adapters: VtuProviderAdapter[] = [];
        const apiKey = config.get('VTPASS_API_KEY');
        const secretKey = config.get('VTPASS_SECRET_KEY');
        const publicKey = config.get('VTPASS_PUBLIC_KEY');
        if (apiKey && secretKey && publicKey) {
          adapters.push(
            new VtpassProvider({
              apiKey,
              secretKey,
              publicKey,
              baseUrl: config.get('VTPASS_BASE_URL'),
            }),
          );
        }
        const vmonieKey = config.get('VMONIE_API_KEY');
        const vmonieUrl = config.get('VMONIE_API_URL');
        if (vmonieKey && vmonieUrl) {
          adapters.push(
            new VmonieProvider({
              apiKey: vmonieKey,
              baseUrl: vmonieUrl,
              webhookSecret: config.get('VMONIE_WEBHOOK_SECRET'),
            }),
          );
        }
        if (config.get('VTU_MOCK_ENABLED')) {
          if (config.isProductionLike)
            throw new Error('Mock VTU provider is not allowed outside development/test');
          adapters.push(new MockVtuProvider());
        }
        return adapters;
      },
    },
  ],
  exports: [VTU_PROVIDERS],
})
export class VtuModule {}
