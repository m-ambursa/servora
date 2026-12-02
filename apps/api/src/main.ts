import 'dotenv/config';
import { createApp } from './app.factory.js';
import { AppConfig } from './common/config/app-config.js';
import { ConfigValidationError } from './common/config/env.schema.js';

async function bootstrap(): Promise<void> {
  const app = await createApp();
  const port = app.get(AppConfig).get('PORT');
  await app.listen(port);
}

bootstrap().catch((err: unknown) => {
  if (err instanceof ConfigValidationError) {
    console.error(err.message);
  } else {
    console.error('Fatal startup error', err);
  }
  process.exit(1);
});
