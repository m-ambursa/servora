import { nairaToKobo } from '@servora/shared';
import { GatewayHttpError, obj, str } from '../payments/http.js';
import {
  type CatalogueItem,
  type CustomerVerification,
  lagosRequestIdPrefix,
  type VtuProviderAdapter,
  type VtuPurchaseRequest,
  type VtuResult,
} from './vtu-provider.port.js';

export interface VtpassConfig {
  apiKey: string;
  secretKey: string;
  publicKey: string;
  baseUrl: string;
  timeoutMs?: number;
}

/**
 * VTpass response codes (from VTpass public API documentation). Only codes that mean the request
 * was NOT processed are treated as definitive failures; anything else unknown is thrown so the
 * pipeline requeries. AWAITING CREDENTIALS: validate this table against the VTpass sandbox.
 */
export const VTPASS_FAILED_CODES: Record<string, NonNullable<VtuResult['failureKind']>> = {
  '010': 'OTHER', // variation code does not exist
  '011': 'OTHER', // invalid arguments
  '012': 'OTHER', // product does not exist
  '013': 'INVALID_BENEFICIARY', // below minimum amount
  '016': 'OTHER', // transaction failed
  '017': 'INVALID_BENEFICIARY', // above maximum amount
  '018': 'PROVIDER_LOW_BALANCE', // low wallet balance
  '019': 'OTHER', // likely duplicate (same beneficiary/amount within a short window): not processed
  '021': 'PROVIDER_UNAVAILABLE', // account locked
  '022': 'PROVIDER_UNAVAILABLE', // account suspended
  '023': 'PROVIDER_UNAVAILABLE', // API access not enabled
  '024': 'PROVIDER_UNAVAILABLE', // account inactive
  '027': 'PROVIDER_UNAVAILABLE', // service suspended
  '028': 'PROVIDER_UNAVAILABLE', // product not whitelisted
  '030': 'PROVIDER_UNAVAILABLE', // biller not reachable
  '031': 'INVALID_BENEFICIARY', // below minimum quantity
  '032': 'INVALID_BENEFICIARY', // above maximum quantity
  '034': 'PROVIDER_UNAVAILABLE', // service suspended
  '035': 'PROVIDER_UNAVAILABLE', // service inactive
  '040': 'OTHER', // transaction reversed
  '085': 'OTHER', // improper request id
  '091': 'OTHER', // transaction not processed
};

const AIRTIME = [
  ['mtn', 'MTN'],
  ['airtel', 'AIRTEL'],
  ['glo', 'GLO'],
  ['etisalat', '9MOBILE'],
] as const;

const DATA = [
  ['mtn-data', 'MTN'],
  ['airtel-data', 'AIRTEL'],
  ['glo-data', 'GLO'],
  ['etisalat-data', '9MOBILE'],
] as const;

export const DISCOS = [
  ['ikeja-electric', 'IKEDC', 'Ikeja Electric'],
  ['eko-electric', 'EKEDC', 'Eko Electric'],
  ['abuja-electric', 'AEDC', 'Abuja Electric'],
  ['kano-electric', 'KEDCO', 'Kano Electric'],
  ['portharcourt-electric', 'PHED', 'Port Harcourt Electric'],
  ['jos-electric', 'JED', 'Jos Electric'],
  ['ibadan-electric', 'IBEDC', 'Ibadan Electric'],
  ['kaduna-electric', 'KAEDCO', 'Kaduna Electric'],
  ['enugu-electric', 'EEDC', 'Enugu Electric'],
  ['benin-electric', 'BEDC', 'Benin Electric'],
  ['aba-electric', 'ABA', 'Aba Power'],
  ['yola-electric', 'YEDC', 'Yola Electric'],
] as const;

const CABLE = [
  ['dstv', 'DSTV', 'DStv', true],
  ['gotv', 'GOTV', 'GOtv', true],
  ['startimes', 'STARTIMES', 'StarTimes', false],
] as const;

/** Kobo → VTpass naira amount. VTU amounts are whole naira. */
function naira(kobo: bigint): number {
  if (kobo % 100n !== 0n) throw new Error('VTpass amounts must be whole naira');
  return Number(kobo / 100n);
}

function toKobo(v: unknown): bigint | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return nairaToKobo(v.toFixed(2));
  if (typeof v === 'string' && /^\d+(\.\d{1,2})?$/.test(v.trim())) return nairaToKobo(v.trim());
  return undefined;
}

export { lagosRequestIdPrefix };

export function splitProductCode(code: string): { serviceID: string; variation?: string } {
  const [serviceID = '', variation] = code.split('|');
  return { serviceID, variation };
}

export class VtpassProvider implements VtuProviderAdapter {
  readonly code = 'VTPASS';

  constructor(
    private readonly config: VtpassConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
    query?: Record<string, string>,
  ) {
    const url = new URL(`/api/${path}`, this.config.baseUrl);
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
    const headers: Record<string, string> =
      method === 'GET'
        ? { 'api-key': this.config.apiKey, 'public-key': this.config.publicKey }
        : {
            'api-key': this.config.apiKey,
            'secret-key': this.config.secretKey,
            'Content-Type': 'application/json',
          };
    const res = await this.fetchImpl(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(this.config.timeoutMs ?? 30_000),
    });
    const text = await res.text();
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new GatewayHttpError(
        `Unparseable VTpass response (HTTP ${res.status})`,
        res.status,
        null,
      );
    }
    if (res.status >= 500)
      throw new GatewayHttpError(`VTpass HTTP ${res.status}`, res.status, null);
    if (res.status === 401 || res.status === 403)
      throw new GatewayHttpError('VTpass authentication failed', res.status, null);
    return json;
  }

  private body(req: VtuPurchaseRequest): Record<string, unknown> {
    const { serviceID, variation } = splitProductCode(req.providerProductCode);
    const a = req.attributes;
    const phone = (a.phone ?? a.contactPhone ?? '').replace(/^\+234/, '0');
    const base = { request_id: req.requestId, serviceID, phone };
    switch (req.serviceCode) {
      case 'AIRTIME':
        return { ...base, amount: naira(req.faceValueKobo) };
      case 'DATA':
        return {
          ...base,
          billersCode: phone,
          variation_code: variation,
          amount: naira(req.faceValueKobo),
        };
      case 'ELECTRICITY':
        return {
          ...base,
          billersCode: a.meterNumber,
          variation_code: variation,
          amount: naira(req.faceValueKobo),
        };
      case 'CABLE_TV':
        if (variation === 'renew')
          return {
            ...base,
            billersCode: a.smartcardNumber,
            amount: naira(req.faceValueKobo),
            subscription_type: 'renew',
          };
        return {
          ...base,
          billersCode: a.smartcardNumber,
          variation_code: variation,
          amount: naira(req.faceValueKobo),
          ...(serviceID === 'startimes' ? {} : { subscription_type: 'change', quantity: 1 }),
        };
      default:
        throw new Error(`Unsupported service ${req.serviceCode}`);
    }
  }

  async purchase(req: VtuPurchaseRequest): Promise<VtuResult> {
    return this.mapTransaction(await this.call('POST', 'pay', this.body(req)), req, false);
  }

  async requery(req: VtuPurchaseRequest): Promise<VtuResult> {
    return this.mapTransaction(
      await this.call('POST', 'requery', { request_id: req.requestId }),
      req,
      true,
    );
  }

  /** Exported for contract tests. */
  mapTransaction(
    json: Record<string, unknown>,
    req: Pick<VtuPurchaseRequest, 'requestId' | 'serviceCode' | 'providerProductCode'>,
    isRequery: boolean,
  ): VtuResult {
    const code = str(json.code) ?? '';
    const content = obj(json.content);
    const txn = obj(content.transactions);
    const status = (str(txn.status) ?? '').toLowerCase();
    const redacted = {
      code,
      response_description: json.response_description ?? null,
      status: txn.status ?? null,
      product_name: txn.product_name ?? null,
      transactionId: txn.transactionId ?? null,
      amount: txn.amount ?? null,
      total_amount: txn.total_amount ?? null,
      commission: txn.commission ?? null,
      requestId: json.requestId ?? null,
    };
    const base = {
      providerReference: str(txn.transactionId),
      costKobo: toKobo(txn.total_amount),
      redactedResponse: redacted,
    };

    // Never act on an answer about another request (FAILED would trigger a failover).
    if (json.requestId !== undefined && str(json.requestId) !== req.requestId) {
      throw new GatewayHttpError('VTpass response for a different request id', 200, null);
    }
    if (isRequery && code === '015') return { outcome: 'NOT_FOUND', redactedResponse: redacted };
    if (code === '099') return { outcome: 'PENDING', ...base };
    const failed = VTPASS_FAILED_CODES[code];
    if (failed)
      return {
        outcome: 'FAILED',
        failureKind: failed,
        message: str(json.response_description) ?? code,
        ...base,
      };
    if (code !== '000' && !(isRequery && code === '044')) {
      // 014 (request id exists), 083 (system error) and anything undocumented: outcome unknown.
      throw new GatewayHttpError(`VTpass ambiguous response code ${code || '(none)'}`, 200, null);
    }
    if (status === 'delivered') {
      if (
        req.serviceCode === 'ELECTRICITY' &&
        splitProductCode(req.providerProductCode).variation === 'prepaid'
      ) {
        const token = extractToken(json);
        // Paid prepaid electricity without a token is not done for the customer: keep requerying.
        if (!token) return { outcome: 'PENDING', ...base, message: 'Delivered without token yet' };
        return {
          outcome: 'SUCCESS',
          ...base,
          token,
          units: str(json.units) ?? str(json.mainTokenUnits) ?? undefined,
        };
      }
      return { outcome: 'SUCCESS', ...base };
    }
    if (status === 'failed' || status === 'reversed')
      return { outcome: 'FAILED', failureKind: 'OTHER', message: `Transaction ${status}`, ...base };
    if (status === 'pending' || status === 'initiated' || status === 'processing')
      return { outcome: 'PENDING', ...base };
    throw new GatewayHttpError(`VTpass unknown transaction status "${status}"`, 200, null);
  }

  async verifyCustomer(input: {
    providerProductCode: string;
    identifier: string;
  }): Promise<CustomerVerification | null> {
    const { serviceID, variation } = splitProductCode(input.providerProductCode);
    const json = await this.call('POST', 'merchant-verify', {
      billersCode: input.identifier,
      serviceID,
      ...(variation === 'prepaid' || variation === 'postpaid' ? { type: variation } : {}),
    });
    const c = obj(json.content);
    if (
      str(json.code) !== '000' ||
      c.error !== undefined ||
      c.WrongBillersCode === true ||
      !str(c.Customer_Name)
    )
      return null;
    const details: Record<string, string> = {};
    for (const [k, label] of [
      ['Address', 'address'],
      ['Current_Bouquet', 'currentBouquet'],
      ['Due_Date', 'dueDate'],
      ['Status', 'status'],
      ['Customer_Account_Type', 'accountType'],
    ] as const) {
      const v = str(c[k]);
      if (v) details[label] = v.slice(0, 160);
    }
    return {
      customerName: str(c.Customer_Name)!.trim().slice(0, 120),
      details,
      renewalAmountKobo: toKobo(c.Renewal_Amount),
      minimumAmountKobo: toKobo(c.Minimum_Amount) ?? toKobo(c.Min_Purchase_Amount),
    };
  }

  async catalogue(): Promise<CatalogueItem[]> {
    const items: CatalogueItem[] = [];
    for (const [serviceID, network] of AIRTIME) {
      items.push({
        serviceCode: 'AIRTIME',
        productCode: `AIRTIME_${network}`,
        name: `${network === '9MOBILE' ? '9mobile' : network} Airtime`,
        networkOrBiller: network,
        providerProductCode: serviceID,
        faceValueKobo: null,
        minAmountKobo: 5_000n,
        maxAmountKobo: 5_000_000n,
        publicAttributes: {},
      });
    }
    for (const [serviceID, biller, name] of DISCOS) {
      for (const meterType of ['prepaid', 'postpaid'] as const) {
        items.push({
          serviceCode: 'ELECTRICITY',
          productCode: `ELECTRICITY_${biller}_${meterType.toUpperCase()}`,
          name: `${name} ${meterType === 'prepaid' ? 'Prepaid' : 'Postpaid'}`,
          networkOrBiller: biller,
          providerProductCode: `${serviceID}|${meterType}`,
          faceValueKobo: null,
          minAmountKobo: 100_000n,
          maxAmountKobo: 50_000_000n,
          publicAttributes: { meterType },
        });
      }
    }
    for (const [serviceID, network] of DATA) {
      for (const v of await this.variations(serviceID)) {
        items.push({
          serviceCode: 'DATA',
          productCode: `DATA_${network}_${slug(v.code)}`,
          name: v.name,
          networkOrBiller: network,
          providerProductCode: `${serviceID}|${v.code}`,
          faceValueKobo: v.amountKobo,
          publicAttributes: {},
        });
      }
    }
    for (const [serviceID, biller, label, renewable] of CABLE) {
      if (renewable) {
        items.push({
          serviceCode: 'CABLE_TV',
          productCode: `CABLE_${biller}_RENEW`,
          name: `${label} — renew current bouquet`,
          networkOrBiller: biller,
          providerProductCode: `${serviceID}|renew`,
          faceValueKobo: null,
          minAmountKobo: 10_000n,
          maxAmountKobo: 10_000_000n,
          publicAttributes: { subscriptionType: 'renew' },
        });
      }
      for (const v of await this.variations(serviceID)) {
        items.push({
          serviceCode: 'CABLE_TV',
          productCode: `CABLE_${biller}_${slug(v.code)}`,
          name: v.name,
          networkOrBiller: biller,
          providerProductCode: `${serviceID}|${v.code}`,
          faceValueKobo: v.amountKobo,
          publicAttributes: { subscriptionType: renewable ? 'change' : 'new' },
        });
      }
    }
    return items;
  }

  private async variations(
    serviceID: string,
  ): Promise<Array<{ code: string; name: string; amountKobo: bigint }>> {
    const json = await this.call('GET', 'service-variations', undefined, { serviceID });
    const content = obj(json.content);
    const list = Array.isArray(content.varations)
      ? content.varations
      : Array.isArray(content.variations)
        ? content.variations
        : null;
    if (!list) throw new GatewayHttpError(`VTpass variations missing for ${serviceID}`, 200, null);
    const out = [];
    for (const raw of list as unknown[]) {
      const v = obj(raw);
      const code = str(v.variation_code);
      const amount = toKobo(v.variation_amount);
      if (!code || amount === undefined || amount === 0n || amount % 100n !== 0n) continue;
      out.push({ code, name: (str(v.name) ?? code).slice(0, 160), amountKobo: amount });
    }
    return out;
  }

  async balance(): Promise<bigint> {
    const json = await this.call('GET', 'balance');
    const amount = toKobo(obj(json.contents).balance);
    if (amount === undefined) throw new GatewayHttpError('VTpass balance missing', 200, null);
    return amount;
  }
}

function slug(code: string): string {
  return code
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 60);
}

/** Electricity tokens appear in different fields depending on the DisCo. */
export function extractToken(json: Record<string, unknown>): string | undefined {
  const candidates = [json.token, json.mainToken, json.Token, json.purchased_code];
  for (const c of candidates) {
    const s = str(c)
      ?.replace(/^\s*token\s*:\s*/i, '')
      .trim();
    if (s && /\d{4}/.test(s)) return s.slice(0, 128);
  }
  return undefined;
}
