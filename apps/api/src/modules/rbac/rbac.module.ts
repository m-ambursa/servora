import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard } from '@nestjs/throttler';
import { AuthenticationGuard } from './authentication.guard.js';
import { PermissionsGuard } from './permissions.guard.js';

/** Guard order matters: rate limiting → authentication → authorization. */
@Module({
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: AuthenticationGuard },
    { provide: APP_GUARD, useClass: PermissionsGuard },
  ],
})
export class RbacModule {}
