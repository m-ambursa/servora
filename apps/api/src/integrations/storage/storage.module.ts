import { createHmac } from 'node:crypto';
import { Global, Module } from '@nestjs/common';
import { AppConfig } from '../../common/config/app-config.js';
import { ClamAvScanner } from '../scanner/clamav.scanner.js';
import { MockMalwareScanner } from '../scanner/mock.scanner.js';
import { MALWARE_SCANNER, type MalwareScanner } from '../scanner/scanner.port.js';
import { LocalObjectStorage } from './local.storage.js';
import { LocalStorageController } from './local-storage.controller.js';
import { S3ObjectStorage } from './s3.storage.js';
import { OBJECT_STORAGE, type ObjectStorage } from './storage.port.js';

@Global()
@Module({
  controllers: [LocalStorageController],
  providers: [
    {
      provide: OBJECT_STORAGE,
      inject: [AppConfig],
      useFactory: (config: AppConfig): ObjectStorage => {
        if (config.get('STORAGE_PROVIDER') === 's3') {
          return new S3ObjectStorage({
            bucket: config.get('S3_BUCKET') ?? '',
            region: config.get('S3_REGION') ?? '',
            accessKeyId: config.get('S3_ACCESS_KEY_ID') ?? '',
            secretAccessKey: config.get('S3_SECRET_ACCESS_KEY') ?? '',
            endpoint: config.get('S3_ENDPOINT'),
            forcePathStyle: config.get('S3_FORCE_PATH_STYLE'),
            sse: config.get('S3_SSE'),
            kmsKeyId: config.get('S3_KMS_KEY_ID'),
          });
        }
        if (config.isProductionLike)
          throw new Error('Local document storage is not allowed outside development/test');
        const key = createHmac('sha256', Buffer.from(config.get('HMAC_KEY'), 'base64'))
          .update('local-storage-urls')
          .digest();
        return new LocalObjectStorage(
          config.get('STORAGE_LOCAL_DIR'),
          config.get('STORAGE_PUBLIC_URL') ?? config.get('API_PUBLIC_URL'),
          key,
        );
      },
    },
    {
      provide: MALWARE_SCANNER,
      inject: [AppConfig],
      useFactory: (config: AppConfig): MalwareScanner => {
        if (config.get('SCANNER_PROVIDER') === 'clamav')
          return new ClamAvScanner(config.get('CLAMAV_HOST'), config.get('CLAMAV_PORT'));
        if (config.isProductionLike)
          throw new Error('Mock malware scanner is not allowed outside development/test');
        return new MockMalwareScanner();
      },
    },
  ],
  exports: [OBJECT_STORAGE, MALWARE_SCANNER],
})
export class StorageModule {}
