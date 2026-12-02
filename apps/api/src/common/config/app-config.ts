import { Injectable } from '@nestjs/common';
import type { Env } from './env.schema.js';

/** Injectable, typed, read-only view of the validated environment. */
@Injectable()
export class AppConfig {
  constructor(private readonly env: Readonly<Env>) {}

  get<K extends keyof Env>(key: K): Env[K] {
    return this.env[key];
  }

  get isProductionLike(): boolean {
    return this.env.APP_ENV === 'production' || this.env.APP_ENV === 'staging';
  }

  get isTest(): boolean {
    return this.env.APP_ENV === 'test';
  }

  get swaggerEnabled(): boolean {
    return this.env.SWAGGER_ENABLED ?? this.env.APP_ENV !== 'production';
  }

  get corsOrigins(): string[] {
    return this.env.CORS_ORIGINS.split(',')
      .map((o) => o.trim())
      .filter(Boolean);
  }
}
