import { createHmac, timingSafeEqual } from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import { AppError } from '../../common/errors/app-error.js';
import { GatewayHttpError, intKobo, obj, str } from '../payments/http.js';
import type {
  CatalogueItem,
  CustomerVerification,
  VtuProviderAdapter,
  VtuPurchaseRequest,
  VtuResult,
  VtuWebhookEvent,
} from './vtu-provider.port.js';

export interface VmonieConfig {
  /** Base URL VMonie gives at account setup, without the `/api/v1/business/v1` suffix. */
  baseUrl: string;
  apiKey: string;
  /** `whsec_…` webhook signing secret; webhooks are refused without it. */
  webhookSecret?: string;
  timeoutMs?: number;
}

type BillType = 'AIRTIME' | 'DATA' | 'CABLE_TV' | 'ELECTRICITY';

const API_PREFIX = '/api/v1/business/v1';

/**
 * Error codes returned when VMonie did NOT create (or charge) a bill. Anything not listed here,
 * or any 5xx/timeout, leaves the outcome unknown and is thrown so the pipeline asks
 * `GET /bills/by-key/{requestId}` instead of buying again.
 */
export const VMONIE_FAILED_CODES: Record<string, NonNullable<VtuResult['failureKind']>> = {
  INSUFFICIENT_FUNDS: 'PROVIDER_LOW_BALANCE',
  PHONE_INVALID: 'INVALID_BENEFICIARY',
  IDENTIFIER_INVALID: 'INVALID_BENEFICIARY',
  BILL_VALIDATION_FAILED: 'INVALID_BENEFICIARY',
  AMOUNT_TOO_LOW: 'INVALID_BENEFICIARY',
  AMOUNT_TOO_HIGH: 'INVALID_BENEFICIARY',
  BAD_REQUEST: 'OTHER',
  AMOUNT_REQUIRED: 'OTHER',
  AMOUNT_INVALID: 'OTHER',
  AMOUNT_MISMATCH: 'OTHER', // the plan was repriced: fail over rather than pay a new price
  PRODUCT_REQUIRED: 'OTHER',
  PRODUCT_UNKNOWN: 'OTHER',
  BILLER_UNKNOWN: 'OTHER',
  QUOTE_REJECTED: 'OTHER',
  BILL_REJECTED: 'OTHER',
};

const NETWORKS: Record<string, string> = {
  mtn: 'MTN',
  airtel: 'AIRTEL',
  glo: 'GLO',
  '9mobile': '9MOBILE',
  etisalat: '9MOBILE',
  t2: '9MOBILE',
};

/** VMonie biller id suffix (or name word) → our DisCo code (matches the VTpass catalogue). */
const DISCOS: Record<string, string> = {
  ikedc: 'IKEDC',
  ikeja: 'IKEDC',
  ekedc: 'EKEDC',
  eko: 'EKEDC',
  aedc: 'AEDC',
  abuja: 'AEDC',
  kedco: 'KEDCO',
  kano: 'KEDCO',
  phed: 'PHED',
  phedc: 'PHED',
  portharcourt: 'PHED',
  jed: 'JED',
  jedc: 'JED',
  jos: 'JED',
  ibedc: 'IBEDC',
  ibadan: 'IBEDC',
  kaedco: 'KAEDCO',
  kaedc: 'KAEDCO',
  kaduna: 'KAEDCO',
  eedc: 'EEDC',
  enugu: 'EEDC',
  bedc: 'BEDC',
  benin: 'BEDC',
  aba: 'ABA',
  apl: 'ABA',
  yedc: 'YEDC',
  yola: 'YEDC',
};

const CABLES: Record<string, string> = { dstv: 'DSTV', gotv: 'GOTV', startimes: 'STARTIMES' };

function codeFrom(table: Record<string, string>, billerId: string, name: string): string {
  const words = [...billerId.toLowerCase().split(/[^a-z0-9]+/), ...name.toLowerCase().split(/\W+/)];
  for (const w of words) if (table[w]) return table[w];
  return slug(billerId.replace(/^(airtime|data|power|electricity|cable|tv)-/i, '')).slice(0, 32);
}

function slug(code: string): string {
  return code
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 60);
}

function minor(kobo: bigint, wholeNaira: boolean): string {
  if (wholeNaira && kobo % 100n !== 0n) throw new Error('VMonie amounts must be whole naira');
  return kobo.toString();
}

/** `billerId` or `billerId|prepaid` / `billerId|postpaid` (electricity) / `billerId|productCode`. */
export function splitVmonieCode(code: string): { billerId: string; variant?: string } {
  const [billerId = '', variant] = code.split('|');
  return { billerId, variant };
}

function listOf(json: unknown): unknown[] {
  if (Array.isArray(json)) return json;
  const o = obj(json);
  if (Array.isArray(o.items)) return o.items;
  if (Array.isArray(o.data)) return o.data;
  throw new GatewayHttpError('VMonie list response missing', 200, null);
}

export class VmonieProvider implements VtuProviderAdapter {
  readonly code = 'VMONIE';

  constructor(
    private readonly config: VmonieConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** Returns status and parsed body. Throws on network errors, 5xx and unparseable bodies. */
  private async call(
    method: 'GET' | 'POST',
    path: string,
    opts: { body?: Record<string, unknown>; query?: Record<string, string>; idemKey?: string } = {},
  ): Promise<{ status: number; json: unknown }> {
    const url = new URL(`${this.config.baseUrl.replace(/\/+$/, '')}${API_PREFIX}${path}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.config.apiKey}`,
      Accept: 'application/json',
    };
    if (opts.body) headers['Content-Type'] = 'application/json';
    if (opts.idemKey) headers['Idempotency-Key'] = opts.idemKey;
    const res = await this.fetchImpl(url, {
      method,
      headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(this.config.timeoutMs ?? 30_000),
    });
    const text = await res.text();
    if (res.status >= 500)
      throw new GatewayHttpError(`VMonie HTTP ${res.status}`, res.status, null);
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new GatewayHttpError(
        `Unparseable VMonie response (HTTP ${res.status})`,
        res.status,
        null,
      );
    }
    return { status: res.status, json };
  }

  /** Calls whose only acceptable answer is 2xx (lookups). */
  private async ok(
    method: 'GET' | 'POST',
    path: string,
    opts?: Parameters<VmonieProvider['call']>[2],
  ): Promise<unknown> {
    const { status, json } = await this.call(method, path, opts);
    if (status < 200 || status >= 300) {
      throw new GatewayHttpError(
        `VMonie ${path} HTTP ${status} ${str(obj(json).code) ?? ''}`.trim(),
        status,
        null,
      );
    }
    return json;
  }

  private body(req: VtuPurchaseRequest): Record<string, unknown> {
    const { billerId, variant } = splitVmonieCode(req.providerProductCode);
    const a = req.attributes;
    const phone = (a.phone ?? '').replace(/^\+234/, '0');
    switch (req.serviceCode) {
      case 'AIRTIME':
        return {
          type: 'AIRTIME',
          billerId,
          customerIdentifier: phone,
          amountMinor: minor(req.faceValueKobo, true),
        };
      case 'DATA':
        // Sending the price we sold at means a repriced bundle is refused (AMOUNT_MISMATCH).
        return {
          type: 'DATA',
          billerId,
          customerIdentifier: phone,
          productCode: variant,
          amountMinor: minor(req.faceValueKobo, false),
        };
      case 'ELECTRICITY':
        return {
          type: 'ELECTRICITY',
          billerId,
          customerIdentifier: a.meterNumber,
          amountMinor: minor(req.faceValueKobo, true),
        };
      case 'CABLE_TV':
        if (!variant || variant === 'renew') throw new Error('VMonie cable needs a plan code');
        return {
          type: 'CABLE_TV',
          billerId,
          customerIdentifier: a.smartcardNumber,
          productCode: variant,
        };
      default:
        throw new Error(`Unsupported service ${req.serviceCode}`);
    }
  }

  async purchase(req: VtuPurchaseRequest): Promise<VtuResult> {
    const { status, json } = await this.call('POST', '/bills', {
      body: this.body(req),
      idemKey: req.requestId,
    });
    if (status === 200 || status === 201) return this.mapBill(obj(json), req);
    return this.mapError(status, obj(json));
  }

  async requery(req: VtuPurchaseRequest): Promise<VtuResult> {
    const { status, json } = await this.call(
      'GET',
      `/bills/by-key/${encodeURIComponent(req.requestId)}`,
    );
    if (status === 404) return { outcome: 'NOT_FOUND', redactedResponse: { status: 404 } };
    if (status !== 200) {
      throw new GatewayHttpError(
        `VMonie requery HTTP ${status} ${str(obj(json).code) ?? ''}`.trim(),
        status,
        null,
      );
    }
    return this.mapBill(obj(json), req);
  }

  /** A non-2xx answer to POST /bills. Exported behaviour for contract tests. */
  mapError(status: number, json: Record<string, unknown>): VtuResult {
    const code = str(json.code) ?? '';
    const redactedResponse = { httpStatus: status, code, message: str(json.message) ?? null };
    // 409 IDEMPOTENCY_KEY_REUSED and anything undocumented: a bill may exist. Ask by key.
    // Auth, IP allowlist, suspension and rate limits are refused before any processing.
    const refused = status === 401 || status === 403 || status === 429;
    const kind = refused
      ? 'PROVIDER_UNAVAILABLE'
      : status >= 400 && status < 500 && status !== 409
        ? VMONIE_FAILED_CODES[code]
        : null;
    if (!kind) {
      throw new GatewayHttpError(
        `VMonie ambiguous response ${status} ${code}`.trim(),
        status,
        null,
      );
    }
    return {
      outcome: 'FAILED',
      failureKind: kind,
      message: (str(json.message) ?? code).slice(0, 200),
      redactedResponse,
    };
  }

  /** Maps a VMonie bill view (pay response, by-key, webhook data). */
  mapBill(
    bill: Record<string, unknown>,
    req: Pick<VtuPurchaseRequest, 'requestId' | 'serviceCode' | 'providerProductCode'>,
  ): VtuResult {
    // Never act on an answer about another request (FAILED would trigger a failover).
    if (str(bill.idempotencyKey) !== req.requestId) {
      throw new GatewayHttpError('VMonie bill for a different idempotency key', 200, null);
    }
    const status = str(bill.status) ?? '';
    const redacted = {
      reference: bill.reference ?? null,
      idempotencyKey: bill.idempotencyKey ?? null,
      status: bill.status ?? null,
      type: bill.type ?? null,
      billerId: bill.billerId ?? null,
      productCode: bill.productCode ?? null,
      vendType: bill.vendType ?? null,
      amountMinor: bill.amountMinor ?? null,
      feeMinor: bill.feeMinor ?? null,
      discountMinor: bill.discountMinor ?? null,
      totalMinor: bill.totalMinor ?? null,
      commissionMinor: bill.commissionMinor ?? null,
      failureReason: bill.failureReason ?? null,
      createdAt: bill.createdAt ?? null,
      completedAt: bill.completedAt ?? null,
      tokenPresent: Boolean(str(bill.token)),
    };
    const base = {
      providerReference: str(bill.reference),
      costKobo: intKobo(bill.totalMinor),
      redactedResponse: redacted,
    };
    switch (status) {
      case 'SUCCESSFUL': {
        const prepaid =
          req.serviceCode === 'ELECTRICITY' &&
          (bill.vendType === 'PREPAID' ||
            splitVmonieCode(req.providerProductCode).variant === 'prepaid');
        if (!prepaid) return { outcome: 'SUCCESS', ...base };
        const token = str(bill.token)
          ?.replace(/^\s*token\s*:\s*/i, '')
          .trim();
        // Paid prepaid electricity without a token is not done for the customer: keep asking.
        if (!token || !/\d{4}/.test(token))
          return { outcome: 'PENDING', ...base, message: 'Successful without token yet' };
        return { outcome: 'SUCCESS', ...base, token: token.slice(0, 128) };
      }
      case 'PENDING':
        return { outcome: 'PENDING', ...base };
      case 'FAILED':
      case 'REVERSED':
        // Both are refunded to the VMonie wallet in full.
        return {
          outcome: 'FAILED',
          failureKind: 'OTHER',
          message: (str(bill.failureReason) ?? `Bill ${status.toLowerCase()}`).slice(0, 200),
          ...base,
        };
      default:
        throw new GatewayHttpError(`VMonie unknown bill status "${status}"`, 200, null);
    }
  }

  async verifyCustomer(input: {
    providerProductCode: string;
    identifier: string;
  }): Promise<CustomerVerification | null> {
    const { billerId, variant } = splitVmonieCode(input.providerProductCode);
    const type: BillType =
      variant === 'prepaid' || variant === 'postpaid' ? 'ELECTRICITY' : 'CABLE_TV';
    const { status, json } = await this.call('POST', '/bills/validate', {
      body: { type, billerId, customerIdentifier: input.identifier },
    });
    const code = str(obj(json).code);
    if (
      (status === 422 && code === 'BILL_VALIDATION_FAILED') ||
      (status === 400 && code === 'IDENTIFIER_INVALID')
    )
      return null;
    if (status !== 200) {
      throw new GatewayHttpError(
        `VMonie validate HTTP ${status} ${code ?? ''}`.trim(),
        status,
        null,
      );
    }
    const v = obj(json);
    const vendType = str(v.vendType)?.toLowerCase();
    if (type === 'ELECTRICITY' && vendType && variant && vendType !== variant) {
      // VMonie picks the meter type from the meter itself; the customer chose the other option.
      throw new AppError(
        'METER_TYPE_MISMATCH',
        `This is a ${vendType} meter. Choose the ${vendType} option and try again.`,
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    const details: Record<string, string> = {};
    const address = str(v.address);
    if (address) details.address = address.slice(0, 160);
    if (vendType) details.accountType = vendType;
    const outstanding = intKobo(v.outstandingMinor);
    if (outstanding !== undefined) details.outstandingKobo = outstanding.toString();
    return {
      customerName: (str(v.customerName)?.trim() || 'Name not provided by biller').slice(0, 120),
      details,
      minimumAmountKobo: intKobo(v.minAmountMinor),
    };
  }

  async catalogue(): Promise<CatalogueItem[]> {
    const items: CatalogueItem[] = [];
    for (const b of await this.billers('AIRTIME')) {
      const network = codeFrom(NETWORKS, b.id, b.name);
      items.push({
        serviceCode: 'AIRTIME',
        productCode: `AIRTIME_${network}`,
        name: `${network === '9MOBILE' ? '9mobile' : network} Airtime`,
        networkOrBiller: network,
        providerProductCode: b.id,
        faceValueKobo: null,
        minAmountKobo: 5_000n,
        maxAmountKobo: 5_000_000n,
        publicAttributes: {},
      });
    }
    for (const b of await this.billers('ELECTRICITY')) {
      const disco = codeFrom(DISCOS, b.id, b.name);
      for (const meterType of ['prepaid', 'postpaid'] as const) {
        items.push({
          serviceCode: 'ELECTRICITY',
          productCode: `ELECTRICITY_${disco}_${meterType.toUpperCase()}`,
          name: `${b.name} ${meterType === 'prepaid' ? 'Prepaid' : 'Postpaid'}`.slice(0, 160),
          networkOrBiller: disco,
          providerProductCode: `${b.id}|${meterType}`,
          faceValueKobo: null,
          minAmountKobo: 100_000n,
          maxAmountKobo: 50_000_000n,
          publicAttributes: { meterType },
        });
      }
    }
    for (const b of await this.billers('DATA')) {
      const network = codeFrom(NETWORKS, b.id, b.name);
      for (const p of await this.products(b.id, 'DATA')) {
        items.push({
          serviceCode: 'DATA',
          // Plans are VMonie's own: a VM marker keeps them apart from other providers' plans.
          productCode: `DATA_${network}_VM_${slug(p.code)}`.slice(0, 96),
          name: p.name,
          networkOrBiller: network,
          providerProductCode: `${b.id}|${p.code}`,
          faceValueKobo: p.amountKobo,
          publicAttributes: p.validity ? { validity: p.validity } : {},
        });
      }
    }
    for (const b of await this.billers('CABLE_TV')) {
      const biller = codeFrom(CABLES, b.id, b.name);
      for (const p of await this.products(b.id, 'CABLE_TV')) {
        items.push({
          serviceCode: 'CABLE_TV',
          productCode: `CABLE_${biller}_VM_${slug(p.code)}`.slice(0, 96),
          name: p.name,
          networkOrBiller: biller,
          providerProductCode: `${b.id}|${p.code}`,
          faceValueKobo: p.amountKobo,
          publicAttributes: { subscriptionType: 'change' },
        });
      }
    }
    return items;
  }

  private async billers(type: BillType): Promise<Array<{ id: string; name: string }>> {
    const out = [];
    for (const raw of listOf(await this.ok('GET', '/bills/billers', { query: { type } }))) {
      const b = obj(raw);
      const id = str(b.id);
      if (!id || /[|]/.test(id) || (b.type !== undefined && b.type !== type)) continue;
      out.push({ id, name: (str(b.name) ?? id).slice(0, 120) });
    }
    return out;
  }

  private async products(
    billerId: string,
    type: 'DATA' | 'CABLE_TV',
  ): Promise<Array<{ code: string; name: string; amountKobo: bigint; validity?: string }>> {
    const json = await this.ok('GET', `/bills/billers/${encodeURIComponent(billerId)}/products`, {
      query: { type },
    });
    const out = [];
    for (const raw of listOf(json)) {
      const p = obj(raw);
      const code = str(p.code);
      const amount = intKobo(p.amountMinor);
      // Only fixed-price plans can be sold at a face value.
      if (!code || /[|]/.test(code) || amount === undefined || amount === 0n) continue;
      if (p.isAmountFixed === false) continue;
      const validity = str(p.validity);
      out.push({
        code,
        name: (str(p.name) ?? code).slice(0, 160),
        amountKobo: amount,
        ...(validity ? { validity: validity.slice(0, 40) } : {}),
      });
    }
    return out;
  }

  parseWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
    body: unknown,
  ): VtuWebhookEvent | null {
    const secret = this.config.webhookSecret;
    if (!secret || !verifyVmonieSignature(rawBody, headers['vmonie-signature'], secret))
      return null;
    const b = obj(body);
    const id = str(b.id);
    const event = str(b.event);
    if (!id || !event) return null;
    const data = obj(b.data);
    const isBill = event.startsWith('bill.');
    const { token, customerIdentifier, customerName, ...rest } = data;
    return {
      eventId: id,
      eventType: event,
      requestId: isBill ? (str(data.idempotencyKey) ?? null) : null,
      reversal: event === 'bill.reversed',
      redactedPayload: {
        id,
        event,
        createdAt: b.createdAt ?? null,
        data: {
          ...rest,
          tokenPresent: Boolean(token),
          customerIdentifierPresent: Boolean(customerIdentifier),
          customerNamePresent: Boolean(customerName),
        },
      },
    };
  }

  async balance(): Promise<bigint> {
    const json = obj(await this.ok('GET', '/wallet'));
    const amount = intKobo(json.balanceMinor);
    if (amount === undefined) throw new GatewayHttpError('VMonie balance missing', 200, null);
    return amount;
  }
}

/**
 * Checks `Vmonie-Signature: t=<unix>,v1=<hex>`: HMAC-SHA256 of `"<t>.<raw body>"` with the
 * `whsec_…` secret, compared in constant time, and refused if `t` is more than 5 minutes away.
 */
export function verifyVmonieSignature(
  rawBody: Buffer,
  header: string | string[] | undefined,
  secret: string,
  nowMs = Date.now(),
): boolean {
  const value = Array.isArray(header) ? header[0] : header;
  if (!value || !secret) return false;
  let t: string | undefined;
  const sigs: string[] = [];
  for (const part of value.split(',')) {
    const [k, v] = part.trim().split('=', 2);
    if (k === 't') t = v;
    else if (k === 'v1' && v) sigs.push(v);
  }
  if (!t || !/^\d{1,12}$/.test(t) || sigs.length === 0) return false;
  if (Math.abs(nowMs / 1000 - Number(t)) > 300) return false;
  const expected = createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest();
  return sigs.some((s) => {
    if (!/^[0-9a-f]{64}$/i.test(s)) return false;
    return timingSafeEqual(Buffer.from(s, 'hex'), expected);
  });
}
