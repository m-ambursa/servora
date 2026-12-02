import { HttpStatus } from '@nestjs/common';
import { guessNetwork, maskPhone, normalizeNigerianPhone, type Network } from '@servora/shared';
import { AppError } from '../../common/errors/app-error.js';
import type {
  ServiceFulfilmentSpec,
  ValidationContext,
} from '../../integrations/vtu/vtu-provider.port.js';
import {
  type CustomerVerificationService,
  maskAccountNumber,
  normaliseAccountNumber,
} from './customer-verification.service.js';

/** Our catalogue names 9mobile `9MOBILE`; the shared phone helpers call it `NINEMOBILE`. */
export function catalogueNetwork(n: Network): string {
  return n === 'NINEMOBILE' ? '9MOBILE' : n;
}

function wholeNaira(ctx: ValidationContext): void {
  if (ctx.amountKobo !== undefined && ctx.amountKobo % 100n !== 0n) {
    throw AppError.validation([{ path: 'amountKobo', message: 'Amount must be in whole naira' }]);
  }
}

function phoneFrom(value: unknown, path: string): string {
  const phone = typeof value === 'string' ? normalizeNigerianPhone(value) : null;
  if (!phone) throw AppError.validation([{ path, message: 'Enter a valid Nigerian phone number' }]);
  return phone;
}

/** Contact phone for bills: the one supplied, else the account's own. VTpass requires one. */
function contactPhone(attributes: Record<string, unknown>, ctx: ValidationContext): string {
  if (attributes.phone !== undefined) return phoneFrom(attributes.phone, 'attributes.phone');
  if (ctx.userPhone) return ctx.userPhone;
  throw AppError.validation([
    { path: 'attributes.phone', message: 'A contact phone number is required' },
  ]);
}

function mobileSpec(serviceCode: 'AIRTIME' | 'DATA'): ServiceFulfilmentSpec {
  return {
    serviceCode,
    async validate(attributes, ctx) {
      await Promise.resolve();
      wholeNaira(ctx);
      const phone = phoneFrom(attributes.phone, 'attributes.phone');
      // Prefix → network is only a hint (number portability): never reject, just record it.
      const guessed = guessNetwork(phone);
      const beneficiary: Record<string, string> = { phone: maskPhone(phone) };
      if (ctx.product.networkOrBiller) beneficiary.network = ctx.product.networkOrBiller;
      if (
        guessed &&
        ctx.product.networkOrBiller &&
        catalogueNetwork(guessed) !== ctx.product.networkOrBiller
      ) {
        beneficiary.networkWarning = `Number looks like ${catalogueNetwork(guessed)}`;
      }
      return { attributes: { phone }, beneficiary };
    },
  };
}

function verificationRequired(): AppError {
  return new AppError(
    'VERIFICATION_REQUIRED',
    'Please verify the number before paying.',
    HttpStatus.UNPROCESSABLE_ENTITY,
  );
}

function electricitySpec(verify: CustomerVerificationService): ServiceFulfilmentSpec {
  return {
    serviceCode: 'ELECTRICITY',
    async validate(attributes, ctx) {
      wholeNaira(ctx);
      const meterNumber = normaliseAccountNumber(attributes.meterNumber);
      if (!meterNumber) {
        throw AppError.validation([
          { path: 'attributes.meterNumber', message: 'Enter a valid meter number' },
        ]);
      }
      const phone = contactPhone(attributes, ctx);
      const verified = await verify.cached(ctx.product.id, meterNumber);
      if (!verified) throw verificationRequired();
      if (
        verified.minimumAmountKobo !== null &&
        ctx.amountKobo !== undefined &&
        ctx.amountKobo < verified.minimumAmountKobo
      ) {
        throw AppError.validation([
          {
            path: 'amountKobo',
            message: `Minimum amount for this meter is ₦${(verified.minimumAmountKobo / 100n).toString()}`,
          },
        ]);
      }
      const meterType =
        typeof ctx.product.attributes.meterType === 'string'
          ? ctx.product.attributes.meterType
          : '';
      return {
        attributes: {
          meterNumber,
          phone,
          customerName: verified.customerName,
          ...(meterType ? { meterType } : {}),
        },
        beneficiary: {
          meterNumber: maskAccountNumber(meterNumber),
          customerName: verified.customerName,
          ...(meterType ? { meterType } : {}),
          ...(ctx.product.networkOrBiller ? { biller: ctx.product.networkOrBiller } : {}),
        },
      };
    },
  };
}

function cableSpec(verify: CustomerVerificationService): ServiceFulfilmentSpec {
  return {
    serviceCode: 'CABLE_TV',
    async validate(attributes, ctx) {
      wholeNaira(ctx);
      const smartcardNumber = normaliseAccountNumber(attributes.smartcardNumber);
      if (!smartcardNumber) {
        throw AppError.validation([
          { path: 'attributes.smartcardNumber', message: 'Enter a valid smartcard / IUC number' },
        ]);
      }
      const phone = contactPhone(attributes, ctx);
      const verified = await verify.cached(ctx.product.id, smartcardNumber);
      if (!verified) throw verificationRequired();
      const renew = ctx.product.attributes.subscriptionType === 'renew';
      if (renew) {
        // Renewal must be for exactly what the operator quoted, or the decoder may not reactivate.
        if (verified.renewalAmountKobo === null) {
          throw new AppError(
            'RENEWAL_UNAVAILABLE',
            'This card cannot be renewed automatically. Choose a bouquet instead.',
            HttpStatus.UNPROCESSABLE_ENTITY,
          );
        }
        if (ctx.amountKobo !== verified.renewalAmountKobo) {
          throw AppError.validation([
            {
              path: 'amountKobo',
              message: `Renewal amount is ₦${(verified.renewalAmountKobo / 100n).toString()}`,
            },
          ]);
        }
      }
      return {
        attributes: {
          smartcardNumber,
          phone,
          customerName: verified.customerName,
          subscriptionType: renew ? 'renew' : 'change',
        },
        beneficiary: {
          smartcardNumber: maskAccountNumber(smartcardNumber),
          customerName: verified.customerName,
          ...(verified.details.currentBouquet
            ? { currentBouquet: verified.details.currentBouquet }
            : {}),
          ...(ctx.product.networkOrBiller ? { biller: ctx.product.networkOrBiller } : {}),
        },
      };
    },
  };
}

export function buildServiceSpecs(verify: CustomerVerificationService): ServiceFulfilmentSpec[] {
  return [mobileSpec('AIRTIME'), mobileSpec('DATA'), electricitySpec(verify), cableSpec(verify)];
}
