import { Global, Module } from '@nestjs/common';
import { AuthCookies } from './auth-cookies.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { MfaService } from './mfa.service.js';
import { OtpService } from './otp.service.js';
import { PasswordService } from './password.service.js';
import { SessionService } from './session.service.js';
import { TokenService } from './token.service.js';

@Global()
@Module({
  controllers: [AuthController],
  providers: [
    AuthService,
    AuthCookies,
    MfaService,
    OtpService,
    PasswordService,
    SessionService,
    TokenService,
  ],
  exports: [AuthCookies, PasswordService, SessionService, TokenService, OtpService],
})
export class AuthModule {}
