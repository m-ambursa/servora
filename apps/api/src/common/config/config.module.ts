import { type DynamicModule, Global, Module } from '@nestjs/common';
import { AppConfig } from './app-config.js';
import { type Env, parseEnv } from './env.schema.js';

@Global()
@Module({})
export class ConfigModule {
  /** Validates the environment once at boot; the app refuses to start on invalid config. */
  static forRoot(overrides: Partial<Record<keyof Env, string>> = {}): DynamicModule {
    const env = Object.freeze(parseEnv({ ...process.env, ...overrides }));
    return {
      module: ConfigModule,
      providers: [{ provide: AppConfig, useValue: new AppConfig(env) }],
      exports: [AppConfig],
    };
  }
}
