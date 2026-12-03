import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DISCLAIMER_VERSION } from '@servora/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppConfig } from '../src/common/config/app-config.js';
import { EICAR_MARKER, MOCK_SCAN_ERROR_MARKER } from '../src/integrations/scanner/mock.scanner.js';
import { LocalObjectStorage } from '../src/integrations/storage/local.storage.js';
import { OBJECT_STORAGE } from '../src/integrations/storage/storage.port.js';
import { LedgerService } from '../src/modules/ledger/ledger.service.js';
import { FulfilmentService } from '../src/modules/orders/fulfilment.service.js';
import { DocumentsService } from '../src/modules/service-requests/documents.service.js';
import { WalletService } from '../src/modules/wallets/wallet.service.js';
import { balance, jobs, setSetting } from './support/commerce.js';
import {
  PASSWORD,
  type TestContext,
  createCustomer,
  createStaff,
  createTestContext,
  stepUp,
} from './support/test-app.js';

let ctx: TestContext;
type Customer = Awaited<ReturnType<typeof createCustomer>>;
type Staff = Awaited<ReturnType<typeof createStaff>>;
type Who = { accessToken: string; ip: string };
let manager: Staff;
let support: Staff;
let cacAgent: { partnerId: string; user: Staff };
let nimcPartner: { partnerId: string; user: Staff };
let lawyer: { partnerId: string; user: Staff };
const products: Record<string, string> = {};

const PRICE = 300_000n; // ₦3,000
const FEE = 50_000n; // ₦500
const TOTAL = PRICE + FEE;
const PARTNER_FEE = 100_000n;

const PDF = (extra = '') => Buffer.from(`%PDF-1.4\n${extra}${'x'.repeat(300)}\n%%EOF`);
const JPEG = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, 1)]);

const as = (u: Who) => ({ Authorization: `Bearer ${u.accessToken}`, 'X-Forwarded-For': u.ip });

function api(u: Who, method: 'get' | 'post' | 'patch' | 'delete', path: string) {
  const req = ctx.http()[method](`/api/v1${path}`).set(as(u));
  // Creating a request is idempotent (the header is ignored elsewhere).
  return method === 'post' && path === '/service-requests'
    ? req.set('Idempotency-Key', randomUUID())
    : req;
}

const address = { line: '12 Allen Avenue', city: 'Ikeja', state: 'Lagos' };
const person = {
  fullName: 'Adaeze Okafor',
  dateOfBirth: '1990-04-12',
  phone: '08031234567',
  email: 'ada@example.com',
  address,
  occupation: 'Trader',
};
const bnDetails = {
  proposedNames: ['Ada Fresh Foods', 'Ada Fresh Kitchen'],
  natureOfBusiness: 'Sale of packaged food items and catering services',
  businessAddress: address,
  proprietor: person,
};

async function createBn(c: Who, nin = '12345678901') {
  const res = await api(c, 'post', '/service-requests').send({
    type: 'CAC_BUSINESS_NAME',
    productId: products.CAC_BN,
    details: bnDetails,
    sensitive: { proprietorNin: nin },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; requestNumber: string };
}

/** Upload intent → PUT to the presigned URL → complete. Returns the complete response. */
async function upload(
  u: Who,
  base: string,
  category: string,
  content: Buffer,
  opts: { mimeType?: string; declaredSize?: number; extra?: Record<string, unknown> } = {},
) {
  const mimeType = opts.mimeType ?? 'application/pdf';
  const intent = await api(u, 'post', `${base}/documents`).send({
    category,
    filename: `${category.toLowerCase()}.${mimeType === 'image/jpeg' ? 'jpg' : 'pdf'}`,
    mimeType,
    sizeBytes: opts.declaredSize ?? content.length,
    ...opts.extra,
  });
  expect(intent.status, JSON.stringify(intent.body)).toBe(201);
  const url = new URL(intent.body.upload.url as string);
  const put = await ctx.http().put(url.pathname).set('Content-Type', mimeType).send(content);
  const complete = await api(
    u,
    'post',
    `${base}/documents/${intent.body.document.id as string}/complete`,
  );
  return { intent, put, complete, documentId: intent.body.document.id as string };
}

async function uploadRequired(c: Who, id: string) {
  for (const cat of ['ID_CARD', 'SIGNATURE'])
    expect((await upload(c, `/service-requests/${id}`, cat, PDF())).complete.status).toBe(200);
  const photo = await upload(c, `/service-requests/${id}`, 'PASSPORT_PHOTO', JPEG(), {
    mimeType: 'image/jpeg',
  });
  expect(photo.complete.status).toBe(200);
  await jobs(ctx).drainInline();
}

async function fundedCustomer(): Promise<Customer> {
  const c = await createCustomer(ctx);
  await ctx
    .http()
    .post('/api/v1/wallet/pin')
    .set(as(c))
    .send({ pin: '2580', password: PASSWORD })
    .expect(204);
  await ctx.prisma.$transaction(async (tx) => {
    const w = await ctx.app.get(WalletService).getOrCreate(tx, c.userId, 'CUSTOMER');
    await ctx.app.get(LedgerService).post(tx, {
      kind: 'test.funding',
      idempotencyKey: `test-funding-${w.id}`,
      description: 'test funding',
      entries: [
        { accountCode: 'EQUITY:OWNER_CAPITAL', direction: 'DEBIT', amountKobo: 5_000_000n },
        { accountId: w.ledgerAccountId, direction: 'CREDIT', amountKobo: 5_000_000n },
      ],
    });
  });
  return c;
}

async function submitAndPay(c: Who, id: string) {
  const submitted = await api(c, 'post', `/service-requests/${id}/submit`).send({
    acceptDisclaimer: true,
    disclaimerVersion: DISCLAIMER_VERSION,
  });
  expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
  const orderId = submitted.body.payOrderId as string;
  await api(c, 'post', `/orders/${orderId}/pay-with-wallet`)
    .set('Idempotency-Key', `pay-${orderId}`)
    .send({ pin: '2580' })
    .expect(200);
  await jobs(ctx).drainInline();
  return orderId;
}

/** A paid request moved through review and accepted by `partner`. */
async function inProgress(
  c: Who,
  id: string,
  partner: { partnerId: string; user: Staff },
  feeKobo = PARTNER_FEE,
) {
  await api(manager, 'post', `/admin/service-requests/${id}/claim`).expect(204);
  await api(manager, 'post', `/admin/service-requests/${id}/assign`)
    .send({ partnerId: partner.partnerId, feeKobo: feeKobo.toString() })
    .expect(204);
  const offers = await api(partner.user, 'get', '/partner/assignments?status=OFFERED').expect(200);
  const offer = (offers.body as Array<{ id: string; request: { id: string } }>).find(
    (a) => a.request.id === id,
  )!;
  await api(partner.user, 'post', `/partner/assignments/${offer.id}/accept`).expect(204);
  return offer.id;
}

async function status(id: string) {
  return (await ctx.prisma.serviceRequest.findUniqueOrThrow({ where: { id } })).status;
}

async function makePartner(type: string, licence: string | null, name: string) {
  const res = await api(manager, 'post', '/admin/partners').send({
    type,
    name,
    licenceNumber: licence,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const user = await createStaff(ctx, ['PARTNER']);
  await ctx.prisma.partner.update({ where: { id: res.body.id }, data: { userId: user.userId } });
  return { partnerId: res.body.id as string, user };
}

async function storedFiles(): Promise<string[]> {
  const root = ctx.app.get(AppConfig).get('STORAGE_LOCAL_DIR');
  const walk = async (dir: string): Promise<string[]> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const out: string[] = [];
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) out.push(...(await walk(p)));
      else out.push(p.slice(root.length + 1));
    }
    return out;
  };
  return walk(root);
}

beforeAll(async () => {
  ctx = await createTestContext({ WEB_APP_URL: 'https://app.servora.test' });
  await setSetting(ctx, 'wallets.customer.enabled', true);
  await ctx.prisma.service.updateMany({
    where: { kind: 'ASSISTED' },
    data: { isActive: true },
  });
  const codes = {
    CAC_BN: 'CAC-BN',
    NIN_MOD: 'NIN-MODIFICATION',
    AFF_LOSS: 'AFFIDAVIT-LOSS-OF-DOCUMENT',
  };
  for (const [k, code] of Object.entries(codes)) {
    const p = await ctx.prisma.serviceProduct.findUniqueOrThrow({ where: { code } });
    products[k] = p.id;
    await ctx.prisma.servicePricing.create({
      data: {
        productId: p.id,
        audience: 'CUSTOMER',
        mode: 'FIXED',
        priceKobo: PRICE,
        feeKobo: FEE,
        effectiveFrom: new Date(Date.now() - 60_000),
      },
    });
  }
  products.CAC_LTD = (
    await ctx.prisma.serviceProduct.findUniqueOrThrow({ where: { code: 'CAC-LTD' } })
  ).id;
  manager = await createStaff(ctx, ['SERVICE_MANAGER']);
  support = await createStaff(ctx, ['SUPPORT']);
  cacAgent = await makePartner('CAC_AGENT', null, 'Lagos CAC Agents Ltd');
  nimcPartner = await makePartner('NIMC_PARTNER', 'NIMC-FEP-0042', 'Ikeja Enrolment Centre');
  lawyer = await makePartner('LEGAL_PRACTITIONER', 'SCN-123456', 'Barr. Bello & Co');
}, 60_000);

afterAll(async () => {
  await ctx.close();
});

describe('catalogue and forms', () => {
  it('lists only priced options, with the intermediary notice', async () => {
    const res = await ctx.http().get('/api/v1/service-requests/catalogue').expect(200);
    const bn = res.body.types.find((t: { type: string }) => t.type === 'CAC_BUSINESS_NAME');
    expect(bn.available).toBe(true);
    expect(bn.options).toEqual([
      expect.objectContaining({ productId: products.CAC_BN, totalKobo: TOTAL.toString() }),
    ]);
    expect(bn.disclaimer).toMatch(/not a government agency/);
    // CAC-LTD has no price yet → not offered.
    const ltd = res.body.types.find((t: { type: string }) => t.type === 'CAC_LIMITED_COMPANY');
    expect(ltd.available).toBe(false);
    expect(res.body.disclaimerVersion).toBe(DISCLAIMER_VERSION);
  });

  it('validates the form, encrypts the NIN and masks it on the way out', async () => {
    const c = await createCustomer(ctx);
    const bad = await api(c, 'post', '/service-requests').send({
      type: 'CAC_BUSINESS_NAME',
      productId: products.CAC_BN,
      details: {
        ...bnDetails,
        proposedNames: ['Same', 'same'],
        proprietor: { ...person, dateOfBirth: '2015-01-01' },
      },
      sensitive: { proprietorNin: '1234' },
    });
    expect(bad.status).toBe(422);
    const paths = (bad.body.errors as Array<{ path: string }>).map((e) => e.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        'details.proposedNames',
        'details.proprietor.dateOfBirth',
        'sensitive.proprietorNin',
      ]),
    );
    const wrongProduct = await api(c, 'post', '/service-requests').send({
      type: 'CAC_BUSINESS_NAME',
      productId: products.NIN_MOD,
      details: bnDetails,
      sensitive: { proprietorNin: '12345678901' },
    });
    expect(wrongProduct.status).toBe(422);

    const r = await createBn(c, '98765432109');
    const row = await ctx.prisma.serviceRequest.findUniqueOrThrow({ where: { id: r.id } });
    expect(JSON.stringify(row)).not.toContain('98765432109');
    expect(row.sensitiveDataEnc).toMatch(/^e1\./);
    expect(row.ninBlindIndex).toBe(ctx.crypto.hmac('nin', '98765432109'));
    const view = await api(c, 'get', `/service-requests/${r.id}`).expect(200);
    expect(view.body.sensitive).toEqual({ proprietorNin: '*******2109' });
    expect(view.body.status).toBe('DRAFT');
    expect(view.body.requirements.map((x: { category: string }) => x.category)).toEqual([
      'ID_CARD',
      'PASSPORT_PHOTO',
      'SIGNATURE',
    ]);
    // Another customer cannot see it.
    const other = await createCustomer(ctx);
    await api(other, 'get', `/service-requests/${r.id}`).expect(404);
  });
});

describe('document uploads (failure handling, no orphans)', () => {
  let c: Customer;
  let base: string;
  beforeAll(async () => {
    c = await createCustomer(ctx);
    base = `/service-requests/${(await createBn(c)).id}`;
  });

  it('refuses wrong types and oversize files before anything is stored', async () => {
    const before = await ctx.prisma.document.count();
    const exe = await api(c, 'post', `${base}/documents`).send({
      category: 'ID_CARD',
      filename: 'id.exe',
      mimeType: 'application/x-msdownload',
      sizeBytes: 1000,
    });
    expect(exe.status).toBe(422);
    const big = await api(c, 'post', `${base}/documents`).send({
      category: 'ID_CARD',
      filename: 'id.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 6 * 1024 * 1024,
    });
    expect(big.status).toBe(422);
    expect(big.body.errors[0].message).toMatch(/5 MB/);
    const wrongCategory = await api(c, 'post', `${base}/documents`).send({
      category: 'CERTIFICATE',
      filename: 'cert.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 1000,
    });
    expect(wrongCategory.status).toBe(422);
    expect(await ctx.prisma.document.count()).toBe(before);
  });

  it('rejects a file whose content is not what it claims, removing row and object', async () => {
    const fake = Buffer.from(`MZ\x90\x00${'A'.repeat(300)}`); // an executable named .pdf
    const res = await upload(c, base, 'ID_CARD', fake);
    expect(res.put.status).toBe(200);
    expect(res.complete.status).toBe(422);
    expect(res.complete.body.code).toBe('FILE_TYPE_MISMATCH');
    expect(await ctx.prisma.document.findUnique({ where: { id: res.documentId } })).toBeNull();
    expect((await storedFiles()).some((f) => f.includes(res.documentId))).toBe(false);
  });

  it('the storage refuses a file of a different size than signed; nothing is kept', async () => {
    const res = await upload(c, base, 'ID_CARD', PDF(), { declaredSize: PDF().length + 10 });
    expect(res.put.status).toBe(403);
    expect(res.complete.status).toBe(409);
    expect(res.complete.body.code).toBe('UPLOAD_NOT_FOUND');
    // Abandoned: the sweeper removes the pending row once the link has expired.
    const swept = await ctx.app
      .get(DocumentsService)
      .sweepAbandoned(new Date(Date.now() + 2 * 3_600_000));
    expect(swept).toBeGreaterThanOrEqual(1);
    expect(await ctx.prisma.document.findUnique({ where: { id: res.documentId } })).toBeNull();
  });

  it('an expired upload URL is refused and completing afterwards cleans up', async () => {
    const intent = await api(c, 'post', `${base}/documents`)
      .send({
        category: 'ID_CARD',
        filename: 'id.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 400,
      })
      .expect(201);
    const doc = await ctx.prisma.document.findUniqueOrThrow({
      where: { id: intent.body.document.id },
    });
    const storage = ctx.app.get<LocalObjectStorage>(OBJECT_STORAGE);
    const expiredToken = storage.sign({
      k: doc.storageKey,
      op: 'put',
      exp: Math.floor(Date.now() / 1000) - 1,
      ct: 'application/pdf',
      len: 400,
    });
    const put = await ctx
      .http()
      .put(`/api/v1/storage/local/${expiredToken}`)
      .set('Content-Type', 'application/pdf')
      .send(PDF().subarray(0, 400));
    expect(put.status).toBe(403);
    await ctx.prisma.document.update({
      where: { id: doc.id },
      data: { uploadExpiresAt: new Date(Date.now() - 1000) },
    });
    const complete = await api(c, 'post', `${base}/documents/${doc.id}/complete`);
    expect(complete.status).toBe(410);
    expect(complete.body.code).toBe('UPLOAD_EXPIRED');
    expect(await ctx.prisma.document.findUnique({ where: { id: doc.id } })).toBeNull();
  });

  it('an infected file is deleted at once, kept only as an audit record, and blocks submit', async () => {
    const res = await upload(c, base, 'ID_CARD', PDF(EICAR_MARKER));
    expect(res.complete.status).toBe(200);
    expect(res.complete.body.state).toBe('SCANNING');
    await jobs(ctx).drainInline();
    const doc = await ctx.prisma.document.findUniqueOrThrow({ where: { id: res.documentId } });
    expect(doc.scanStatus).toBe('INFECTED');
    expect(doc.deletedAt).not.toBeNull();
    expect((await storedFiles()).some((f) => f.includes(res.documentId))).toBe(false);
    const audit = await ctx.prisma.auditLog.findFirst({
      where: { action: 'document.infected', entityId: res.documentId },
    });
    expect(audit).not.toBeNull();
    const list = await api(c, 'get', `${base}/documents`).expect(200);
    const shown = list.body.find((d: { id: string }) => d.id === res.documentId);
    expect(shown.state).toBe('REJECTED');
    expect(shown.rejectionReason).toMatch(/security check/);
    await api(c, 'get', `${base}/documents/${res.documentId}/download`).expect(404);
  });

  it('a scanner failure is retried, then the file is removed as FAILED (never treated as clean)', async () => {
    const res = await upload(c, base, 'SIGNATURE', PDF(MOCK_SCAN_ERROR_MARKER));
    expect(res.complete.status).toBe(200);
    const docs = ctx.app.get(DocumentsService);
    await expect(docs.scan(res.documentId, { attempt: 1, maxAttempts: 5 })).rejects.toThrow(
      /Mock scanner failure/,
    );
    expect(
      (await ctx.prisma.document.findUniqueOrThrow({ where: { id: res.documentId } })).scanStatus,
    ).toBe('PENDING');
    await docs.scan(res.documentId, { attempt: 5, maxAttempts: 5 });
    const doc = await ctx.prisma.document.findUniqueOrThrow({ where: { id: res.documentId } });
    expect(doc.scanStatus).toBe('FAILED');
    expect(doc.deletedAt).not.toBeNull();
    expect((await storedFiles()).some((f) => f.includes(res.documentId))).toBe(false);
    await ctx.prisma.outboxEvent.updateMany({
      where: { topic: 'document.scan', publishedAt: null },
      data: { publishedAt: new Date() },
    });
  });

  it('clean files leave quarantine; nothing pending or stray is left behind', async () => {
    const res = await upload(c, base, 'ID_CARD', PDF());
    await jobs(ctx).drainInline();
    const doc = await ctx.prisma.document.findUniqueOrThrow({ where: { id: res.documentId } });
    expect(doc.scanStatus).toBe('CLEAN');
    expect(doc.storageKey).toMatch(/^documents\//);
    expect(doc.sha256).toMatch(/^[0-9a-f]{64}$/);
    const files = await storedFiles();
    expect(files.filter((f) => f.includes(res.documentId))).toEqual([doc.storageKey]);
    // Every stored file belongs to a live, clean document; no pending rows remain unswept.
    await ctx.app.get(DocumentsService).sweepAbandoned(new Date(Date.now() + 2 * 3_600_000));
    const live = await ctx.prisma.document.findMany({ where: { deletedAt: null } });
    expect(live.every((d) => d.uploadedAt !== null)).toBe(true);
    const keys = new Set(live.map((d) => d.storageKey));
    expect(files.every((f) => keys.has(f))).toBe(true);
  });
});

describe('CAC business name: submit, pay, review, partner, complete', () => {
  it('runs end to end with guards, ledger settlement and audited document access', async () => {
    const c = await fundedCustomer();
    const r = await createBn(c);
    const base = `/service-requests/${r.id}`;

    // Missing documents, then pending scan, block submission.
    const early = await api(c, 'post', `${base}/submit`).send({
      acceptDisclaimer: true,
      disclaimerVersion: DISCLAIMER_VERSION,
    });
    expect(early.status).toBe(422);
    expect(early.body.code).toBe('DOCUMENTS_MISSING');
    for (const cat of ['ID_CARD', 'SIGNATURE']) await upload(c, base, cat, PDF());
    await upload(c, base, 'PASSPORT_PHOTO', JPEG(), { mimeType: 'image/jpeg' });
    const scanning = await api(c, 'post', `${base}/submit`).send({
      acceptDisclaimer: true,
      disclaimerVersion: DISCLAIMER_VERSION,
    });
    expect(scanning.status).toBe(409);
    expect(scanning.body.code).toBe('DOCUMENTS_PENDING_SCAN');
    await jobs(ctx).drainInline();
    const outdated = await api(c, 'post', `${base}/submit`).send({
      acceptDisclaimer: true,
      disclaimerVersion: 'old',
    });
    expect(outdated.body.code).toBe('DISCLAIMER_OUTDATED');

    const escrowBefore = await balance(ctx, 'LIABILITY:ORDER_ESCROW');
    const payableBefore = await balance(ctx, 'LIABILITY:PARTNER_PAYABLE');
    const marginBefore = await balance(ctx, 'REVENUE:SERVICE_MARGIN');
    const orderId = await submitAndPay(c, r.id);
    expect(await status(r.id)).toBe('SUBMITTED');
    const order = await ctx.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(order.status).toBe('PROCESSING');
    expect(order.totalKobo).toBe(TOTAL);
    expect(order.beneficiary).toEqual({
      requestNumber: r.requestNumber,
      service: 'Business name registration',
    });
    // Never sent to VTU fulfilment, even by the stalled-order recovery.
    await ctx.app.get(FulfilmentService).start(orderId);
    expect(await ctx.prisma.providerTransaction.count({ where: { orderId } })).toBe(0);
    const note = await ctx.prisma.notification.findFirst({
      where: { userId: c.userId, template: 'service_request.updated', channel: 'IN_APP' },
    });
    expect(note).not.toBeNull();
    expect(await api(c, 'get', base).then((x) => x.body.canEdit)).toBe(false);
    await api(c, 'patch', base).send({ details: bnDetails }).expect(409);

    // Review → information request → customer reply.
    await api(manager, 'post', `/admin/service-requests/${r.id}/claim`).expect(204);
    expect(await status(r.id)).toBe('UNDER_REVIEW');
    await api(manager, 'post', `/admin/service-requests/${r.id}/transition`)
      .send({ to: 'AWAITING_CUSTOMER_INFO' })
      .expect(422); // must say what is needed
    await api(manager, 'post', `/admin/service-requests/${r.id}/transition`)
      .send({ to: 'AWAITING_CUSTOMER_INFO', note: 'Please upload a clearer signature.' })
      .expect(204);
    await upload(c, base, 'SIGNATURE', PDF('clearer'));
    await jobs(ctx).drainInline();
    await api(c, 'post', `${base}/respond`)
      .send({ message: 'Uploaded a clearer signature.' })
      .expect(200);
    expect(await status(r.id)).toBe('UNDER_REVIEW');

    // Illegal moves.
    await api(manager, 'post', `/admin/service-requests/${r.id}/transition`)
      .send({ to: 'COMPLETED' })
      .expect(409);
    const wrongPartner = await api(manager, 'post', `/admin/service-requests/${r.id}/assign`).send({
      partnerId: lawyer.partnerId,
    });
    expect(wrongPartner.status).toBe(422);
    expect(wrongPartner.body.code).toBe('PARTNER_NOT_ELIGIBLE');

    // Assign → partner sees only a summary until accepting.
    await api(manager, 'post', `/admin/service-requests/${r.id}/assign`)
      .send({ partnerId: cacAgent.partnerId, feeKobo: PARTNER_FEE.toString() })
      .expect(204);
    expect(await status(r.id)).toBe('ASSIGNED');
    const offer = await api(cacAgent.user, 'get', `/partner/requests/${r.id}`).expect(200);
    expect(offer.body.offerOnly).toBe(true);
    expect(offer.body.details).toBeUndefined();
    const idDoc = await ctx.prisma.document.findFirstOrThrow({
      where: { serviceRequestId: r.id, category: 'ID_CARD', scanStatus: 'CLEAN' },
    });
    await api(
      cacAgent.user,
      'get',
      `/partner/requests/${r.id}/documents/${idDoc.id}/download`,
    ).expect(404);
    // Another partner cannot see it at all.
    await api(nimcPartner.user, 'get', `/partner/requests/${r.id}`).expect(404);
    await api(
      cacAgent.user,
      'post',
      `/partner/assignments/${offer.body.assignment.id}/accept`,
    ).expect(204);
    expect(await status(r.id)).toBe('IN_PROGRESS');
    const work = await api(cacAgent.user, 'get', `/partner/requests/${r.id}`).expect(200);
    expect(work.body.details.proposedNames).toEqual(bnDetails.proposedNames);
    expect(work.body.customer.phone).toBeUndefined();
    const dl = await api(
      cacAgent.user,
      'get',
      `/partner/requests/${r.id}/documents/${idDoc.id}/download`,
    ).expect(200);
    const file = await ctx
      .http()
      .get(new URL(dl.body.url as string).pathname)
      .expect(200);
    expect(file.headers['content-disposition']).toMatch(/attachment/);
    expect(
      Buffer.from(file.body as Buffer)
        .subarray(0, 5)
        .toString(),
    ).toBe('%PDF-');
    const access = await ctx.prisma.auditLog.findFirst({
      where: { action: 'document.access', entityId: idDoc.id, actorId: cacAgent.user.userId },
    });
    expect(access?.metadata).toMatchObject({ via: 'partner', partnerId: cacAgent.partnerId });

    // Customers cannot cancel once a partner is working.
    const cancel = await api(c, 'post', `${base}/cancel`).send({ reason: 'Changed my mind' });
    expect(cancel.status).toBe(409);
    // Partners cannot reject.
    await api(cacAgent.user, 'post', `/partner/requests/${r.id}/transition`)
      .send({ to: 'REJECTED', note: 'no' })
      .expect(422);

    // Completion guard: official reference + certificate.
    const tooEarly = await api(cacAgent.user, 'post', `/partner/requests/${r.id}/transition`).send({
      to: 'COMPLETED',
    });
    expect(tooEarly.status).toBe(422);
    expect(tooEarly.body.code).toBe('COMPLETION_REQUIREMENTS_NOT_MET');
    expect((tooEarly.body.errors as Array<{ path: string }>).map((e) => e.path).sort()).toEqual([
      'documents',
      'officialReference',
    ]);
    await api(cacAgent.user, 'post', `/partner/requests/${r.id}/transition`)
      .send({ to: 'SUBMITTED_TO_AUTHORITY', note: 'Filed on the CAC portal.' })
      .expect(204);
    await api(cacAgent.user, 'post', `/partner/requests/${r.id}/reference`)
      .send({ reference: 'BN 3456789' })
      .expect(204);
    const stillNo = await api(cacAgent.user, 'post', `/partner/requests/${r.id}/transition`).send({
      to: 'COMPLETED',
    });
    expect(stillNo.status).toBe(422);
    const cert = await upload(
      cacAgent.user,
      `/partner/requests/${r.id}`,
      'CERTIFICATE',
      PDF('cert'),
    );
    expect(cert.complete.status).toBe(200);
    await jobs(ctx).drainInline();
    await api(cacAgent.user, 'post', `/partner/requests/${r.id}/transition`)
      .send({ to: 'COMPLETED', note: 'Registered. Certificate attached.' })
      .expect(204);
    await jobs(ctx).drainInline();

    // Finished work stays listed, but personal data and documents are no longer available.
    const after = await api(cacAgent.user, 'get', `/partner/requests/${r.id}`).expect(200);
    expect(after.body).toMatchObject({ status: 'COMPLETED', offerOnly: false });
    expect(after.body.assignment.status).toBe('COMPLETED');
    expect(after.body.details).toBeUndefined();
    expect(after.body.documents).toBeUndefined();
    const lateReveal = await api(cacAgent.user, 'post', `/partner/requests/${r.id}/sensitive`).send(
      {
        reason: 'Checking after completion',
      },
    );
    expect([403, 404]).toContain(lateReveal.status);

    // Settlement: escrow released; partner fee payable; the rest is margin + fee revenue.
    expect(await status(r.id)).toBe('COMPLETED');
    expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe(
      'SUCCESS',
    );
    expect(await balance(ctx, 'LIABILITY:ORDER_ESCROW')).toBe(escrowBefore);
    expect((await balance(ctx, 'LIABILITY:PARTNER_PAYABLE')) - payableBefore).toBe(PARTNER_FEE);
    expect((await balance(ctx, 'REVENUE:SERVICE_MARGIN')) - marginBefore).toBe(PRICE - PARTNER_FEE);
    expect(
      (
        await ctx.prisma.partnerAssignment.findFirstOrThrow({
          where: { serviceRequestId: r.id, partnerId: cacAgent.partnerId },
        })
      ).status,
    ).toBe('COMPLETED');

    // The customer gets the certificate and the BN number; the partner loses document access.
    const done = await api(c, 'get', base).expect(200);
    expect(done.body.officialReference).toBe('BN 3456789');
    const certDoc = done.body.documents.find(
      (d: { category: string }) => d.category === 'CERTIFICATE',
    );
    expect(certDoc.state).toBe('READY');
    await api(c, 'get', `${base}/documents/${certDoc.id}/download`).expect(200);
    const lateDownload = await api(
      cacAgent.user,
      'get',
      `/partner/requests/${r.id}/documents/${certDoc.id}/download`,
    );
    expect([403, 404]).toContain(lateDownload.status);
    const completedNote = await ctx.prisma.notification.findFirst({
      where: {
        userId: c.userId,
        template: 'service_request.updated',
        payload: { path: ['status'], equals: 'COMPLETED' },
      },
    });
    expect(completedNote).not.toBeNull();
  });

  it('the database refuses to complete a CAC request without reference and certificate', async () => {
    const c = await createCustomer(ctx);
    const r = await createBn(c);
    await expect(
      ctx.prisma.serviceRequest.update({ where: { id: r.id }, data: { status: 'COMPLETED' } }),
    ).rejects.toThrow(/official reference/);
    await expect(
      ctx.prisma.serviceRequest.update({
        where: { id: r.id },
        data: { status: 'COMPLETED', officialReference: 'BN 1' },
      }),
    ).rejects.toThrow(/certificate/);
  });
});

describe('cancellation, rejection and refunds', () => {
  it('cancelling a draft cancels its unpaid order', async () => {
    const c = await fundedCustomer();
    const r = await createBn(c);
    await uploadRequired(c, r.id);
    const sub = await api(c, 'post', `/service-requests/${r.id}/submit`)
      .send({ acceptDisclaimer: true, disclaimerVersion: DISCLAIMER_VERSION })
      .expect(200);
    // Submitting again returns the same unpaid order.
    const again = await api(c, 'post', `/service-requests/${r.id}/submit`)
      .send({ acceptDisclaimer: true, disclaimerVersion: DISCLAIMER_VERSION })
      .expect(200);
    expect(again.body.payOrderId).toBe(sub.body.payOrderId);
    await api(c, 'post', `/service-requests/${r.id}/cancel`)
      .send({ reason: 'Wrong business name' })
      .expect(200);
    expect(await status(r.id)).toBe('CANCELLED');
    expect(
      (await ctx.prisma.order.findUniqueOrThrow({ where: { id: sub.body.payOrderId } })).status,
    ).toBe('CANCELLED');
  });

  it('a payment that lands after cancellation is refunded automatically', async () => {
    const c = await fundedCustomer();
    const r = await createBn(c);
    await uploadRequired(c, r.id);
    const sub = await api(c, 'post', `/service-requests/${r.id}/submit`)
      .send({ acceptDisclaimer: true, disclaimerVersion: DISCLAIMER_VERSION })
      .expect(200);
    // The customer cancelled in another tab while the payment went through.
    await ctx.prisma.serviceRequest.update({ where: { id: r.id }, data: { status: 'CANCELLED' } });
    await api(c, 'post', `/orders/${sub.body.payOrderId}/pay-with-wallet`)
      .set('Idempotency-Key', `late-${r.id}`)
      .send({ pin: '2580' })
      .expect(200);
    await jobs(ctx).drainInline();
    const order = await ctx.prisma.order.findUniqueOrThrow({ where: { id: sub.body.payOrderId } });
    expect(['REFUND_PENDING', 'REFUNDED']).toContain(order.status);
    expect(await ctx.prisma.refund.count({ where: { orderId: order.id } })).toBe(1);
  });

  it('staff rejection after payment refunds what staff decide and books the rest', async () => {
    const c = await fundedCustomer();
    const r = await createBn(c);
    await uploadRequired(c, r.id);
    const orderId = await submitAndPay(c, r.id);
    await api(manager, 'post', `/admin/service-requests/${r.id}/claim`).expect(204);
    await api(manager, 'post', `/admin/service-requests/${r.id}/transition`)
      .send({ to: 'REJECTED' })
      .expect(422); // a reason is required
    const marginBefore = await balance(ctx, 'REVENUE:SERVICE_MARGIN');
    await api(manager, 'post', `/admin/service-requests/${r.id}/transition`)
      .send({
        to: 'REJECTED',
        note: 'CAC rejected both proposed names; the filing fee was spent.',
        refundKobo: (TOTAL - 100_000n).toString(),
      })
      .expect(204);
    await jobs(ctx).drainInline();
    expect(await status(r.id)).toBe('REJECTED');
    const refund = await ctx.prisma.refund.findFirstOrThrow({ where: { orderId } });
    expect(refund.amountKobo).toBe(TOTAL - 100_000n);
    expect((await balance(ctx, 'REVENUE:SERVICE_MARGIN')) - marginBefore).toBe(100_000n);
    const view = await api(c, 'get', `/service-requests/${r.id}`).expect(200);
    expect(view.body.closureReason).toMatch(/CAC rejected/);
    // Terminal.
    await api(manager, 'post', `/admin/service-requests/${r.id}/transition`)
      .send({ to: 'UNDER_REVIEW' })
      .expect(409);
  });
});

describe('staff access to documents and NINs', () => {
  let c: Customer;
  let requestId: string;
  let documentId: string;
  beforeAll(async () => {
    c = await fundedCustomer();
    requestId = (await createBn(c, '11122233344')).id;
    await uploadRequired(c, requestId);
    await submitAndPay(c, requestId);
    documentId = (
      await ctx.prisma.document.findFirstOrThrow({
        where: { serviceRequestId: requestId, category: 'ID_CARD' },
      })
    ).id;
  });

  it('support staff can read requests but not open documents (denied and audited)', async () => {
    await api(support, 'get', `/admin/service-requests/${requestId}`).expect(200);
    await api(
      support,
      'get',
      `/admin/service-requests/${requestId}/documents/${documentId}/download?reason=checking`,
    ).expect(403);
    const denied = await ctx.prisma.auditLog.findFirst({
      where: { action: 'authz.denied', actorId: support.userId, outcome: 'DENIED' },
      orderBy: { createdAt: 'desc' },
    });
    expect(denied?.metadata).toMatchObject({ missing: ['documents:read_sensitive'] });
  });

  it('service managers need a reason, and every link is audited with it', async () => {
    const path = `/admin/service-requests/${requestId}/documents/${documentId}/download`;
    await api(manager, 'get', path).expect(422);
    const res = await api(manager, 'get', `${path}?reason=Verifying%20ID%20for%20review`).expect(
      200,
    );
    expect(res.body.url).toContain('/storage/local/');
    const log = await ctx.prisma.auditLog.findFirst({
      where: { action: 'document.access', entityId: documentId, actorId: manager.userId },
    });
    expect(log?.actorType).toBe('STAFF');
    expect(log?.metadata).toMatchObject({ reason: 'Verifying ID for review', via: 'staff' });
  });

  it('revealing a NIN needs step-up and is audited; the work view stays masked', async () => {
    const view = await api(manager, 'get', `/admin/service-requests/${requestId}`).expect(200);
    expect(view.body.sensitive).toEqual({ proprietorNin: '*******3344' });
    const path = `/admin/service-requests/${requestId}/sensitive`;
    const noStep = await api(manager, 'post', path).send({ reason: 'Check NIN against ID' });
    expect(noStep.status).toBe(403);
    expect(noStep.body.code).toBe('STEP_UP_REQUIRED');
    await stepUp(ctx, manager);
    const ok = await api(manager, 'post', path)
      .send({ reason: 'Check NIN against ID' })
      .expect(200);
    expect(ok.body.sensitive).toEqual({ proprietorNin: '11122233344' });
    expect(
      await ctx.prisma.auditLog.count({
        where: { action: 'service_request.sensitive_access', entityId: requestId },
      }),
    ).toBe(1);
    await api(support, 'post', path).send({ reason: 'curious' }).expect(403);
  });

  it('expired download links stop working', async () => {
    const storage = ctx.app.get<LocalObjectStorage>(OBJECT_STORAGE);
    const doc = await ctx.prisma.document.findUniqueOrThrow({ where: { id: documentId } });
    const expired = storage.sign({
      k: doc.storageKey,
      op: 'get',
      exp: Math.floor(Date.now() / 1000) - 1,
      ct: doc.mimeType,
    });
    await ctx.http().get(`/api/v1/storage/local/${expired}`).expect(403);
  });
});

describe('NIN assistance: licensed NIMC partners only', () => {
  it('refuses unlicensed or expired partners and requires the NIMC tracking id', async () => {
    const noLicence = await api(manager, 'post', '/admin/partners').send({
      type: 'NIMC_PARTNER',
      name: 'Unlicensed Kiosk',
    });
    expect(noLicence.status).toBe(422);

    const c = await fundedCustomer();
    const created = await api(c, 'post', '/service-requests')
      .send({
        type: 'NIN_MODIFICATION',
        productId: products.NIN_MOD,
        details: {
          fullName: 'Adaeze Okafor',
          field: 'NAME',
          reason: 'Name changed after marriage; marriage certificate attached.',
          contactPhone: '08031234567',
        },
        sensitive: {
          nin: '55566677788',
          currentValue: 'Adaeze Eze',
          requestedValue: 'Adaeze Okafor',
        },
      })
      .expect(201);
    const id = created.body.id as string;
    await upload(c, `/service-requests/${id}`, 'ID_CARD', PDF());
    await upload(c, `/service-requests/${id}`, 'OTHER', PDF('marriage'));
    await jobs(ctx).drainInline();
    await submitAndPay(c, id);
    await api(manager, 'post', `/admin/service-requests/${id}/claim`).expect(204);

    // A CAC agent is the wrong type; an expired NIMC licence is refused.
    expect(
      (
        await api(manager, 'post', `/admin/service-requests/${id}/assign`).send({
          partnerId: cacAgent.partnerId,
        })
      ).status,
    ).toBe(422);
    await ctx.prisma.partner.update({
      where: { id: nimcPartner.partnerId },
      data: { licenceExpiresAt: new Date(Date.now() - 86_400_000) },
    });
    const expired = await api(manager, 'post', `/admin/service-requests/${id}/assign`).send({
      partnerId: nimcPartner.partnerId,
    });
    expect(expired.status).toBe(422);
    expect(expired.body.detail).toMatch(/licence has expired/);
    await ctx.prisma.partner.update({
      where: { id: nimcPartner.partnerId },
      data: { licenceExpiresAt: new Date(Date.now() + 365 * 86_400_000) },
    });

    await inProgress(c, id, nimcPartner, 0n);
    const reveal = await api(nimcPartner.user, 'post', `/partner/requests/${id}/sensitive`)
      .send({ reason: 'Capture modification on NIMC system' })
      .expect(200);
    expect(reveal.body.sensitive.nin).toBe('55566677788');
    const log = await ctx.prisma.auditLog.findFirst({
      where: { action: 'service_request.sensitive_access', entityId: id },
    });
    expect(log?.metadata).toMatchObject({ via: 'partner', partnerId: nimcPartner.partnerId });

    const guard = await api(nimcPartner.user, 'post', `/partner/requests/${id}/transition`).send({
      to: 'COMPLETED',
    });
    expect(guard.status).toBe(422);
    expect(guard.body.errors[0].path).toBe('officialReference');
    await api(nimcPartner.user, 'post', `/partner/requests/${id}/reference`)
      .send({ reference: 'NIMC-TRK-889900' })
      .expect(204);
    await api(nimcPartner.user, 'post', `/partner/requests/${id}/transition`)
      .send({ to: 'COMPLETED' })
      .expect(204);
    expect(await status(id)).toBe('COMPLETED');

    // Notifications never contain the NIN.
    const rows = await ctx.prisma.notification.findMany({ where: { userId: c.userId } });
    expect(JSON.stringify(rows)).not.toContain('55566677788');
  });
});

describe('affidavit: legal practitioner and sworn document', () => {
  it('completes only with the sworn affidavit uploaded by the practitioner', async () => {
    const c = await fundedCustomer();
    const created = await api(c, 'post', '/service-requests')
      .send({
        type: 'AFFIDAVIT',
        productId: products.AFF_LOSS,
        details: {
          affidavitType: 'LOSS_OF_DOCUMENT',
          deponent: {
            fullName: 'Musa Bello',
            gender: 'MALE',
            occupation: 'Driver',
            address: { line: '4 Ahmadu Bello Way', city: 'Kaduna', state: 'Kaduna' },
            swearing: 'OATH_MUSLIM',
          },
          documentDescription: 'Original WAEC certificate (2010)',
          lossDate: '2026-10-01',
          circumstances: 'Lost while moving house in Kaduna; searched thoroughly without success.',
        },
      })
      .expect(201);
    const id = created.body.id as string;
    await upload(c, `/service-requests/${id}`, 'ID_CARD', PDF());
    await jobs(ctx).drainInline();
    await submitAndPay(c, id);
    await inProgress(c, id, lawyer, 50_000n);
    const early = await api(lawyer.user, 'post', `/partner/requests/${id}/transition`).send({
      to: 'COMPLETED',
    });
    expect(early.status).toBe(422);
    await upload(lawyer.user, `/partner/requests/${id}`, 'AFFIDAVIT_FINAL', PDF('sworn'));
    await jobs(ctx).drainInline();
    await api(lawyer.user, 'post', `/partner/requests/${id}/transition`)
      .send({ to: 'COMPLETED', note: 'Sworn before the Commissioner for Oaths, Kaduna.' })
      .expect(204);
    expect(await status(id)).toBe('COMPLETED');

    // An affidavit product cannot be used for another affidavit type.
    const mismatch = await api(c, 'post', '/service-requests').send({
      type: 'AFFIDAVIT',
      productId: products.AFF_LOSS,
      details: {
        affidavitType: 'GENERAL',
        deponent: {
          fullName: 'Musa Bello',
          gender: 'MALE',
          occupation: 'Driver',
          address: { line: '4 Ahmadu Bello Way', city: 'Kaduna', state: 'Kaduna' },
          swearing: 'AFFIRMATION',
        },
        facts: 'I am the same person as the one named on my passport and my bank records.',
      },
    });
    expect(mismatch.status).toBe(422);
  });
});

describe('partner accounts', () => {
  it('portal accounts need step-up to create and 2FA before any request is visible', async () => {
    const p = await api(manager, 'post', '/admin/partners')
      .send({ type: 'CAC_AGENT', name: 'Abuja Filing Services' })
      .expect(201);
    const path = `/admin/partners/${p.body.id as string}/portal-account`;
    const body = { email: `agent-${Date.now()}@partners.test`, firstName: 'Ike', lastName: 'Obi' };
    await ctx.prisma.session.updateMany({
      where: { userId: manager.userId },
      data: { stepUpAt: null },
    });
    expect((await api(manager, 'post', path).send(body)).body.code).toBe('STEP_UP_REQUIRED');
    await stepUp(ctx, manager);
    const created = await api(manager, 'post', path).send(body).expect(201);
    expect(created.body.temporaryPassword).toEqual(expect.any(String));
    await api(manager, 'post', path).send(body).expect(409);

    const login = await ctx
      .http()
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', '10.250.0.1')
      .set('X-Auth-Mode', 'bearer')
      .send({ identifier: body.email, password: created.body.temporaryPassword })
      .expect(200);
    expect(login.body.pending).toEqual({ mfaSetup: true, passwordChange: true });
    const token = login.body.accessToken as string;
    // Even after the password change, nothing is visible without 2FA.
    await ctx
      .http()
      .post('/api/v1/auth/password/change')
      .set('X-Forwarded-For', '10.250.0.1')
      .auth(token, { type: 'bearer' })
      .send({ currentPassword: created.body.temporaryPassword, newPassword: PASSWORD })
      .expect((r) => expect([200, 204]).toContain(r.status));
    const fresh = await ctx
      .http()
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', '10.250.0.1')
      .set('X-Auth-Mode', 'bearer')
      .send({ identifier: body.email, password: PASSWORD })
      .expect(200);
    const blocked = await ctx
      .http()
      .get('/api/v1/partner/assignments')
      .set('X-Forwarded-For', '10.250.0.1')
      .auth(fresh.body.accessToken as string, { type: 'bearer' });
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('MFA_REQUIRED');
    const me = await ctx
      .http()
      .get('/api/v1/auth/me')
      .set('X-Forwarded-For', '10.250.0.1')
      .auth(fresh.body.accessToken as string, { type: 'bearer' })
      .expect(200);
    expect(me.body.pending.mfaSetup).toBe(true);
  });

  it('customers and staff cannot use the partner portal; suspended partners are locked out', async () => {
    const c = await createCustomer(ctx);
    await api(c, 'get', '/partner/assignments').expect(403);
    await api(manager, 'get', '/partner/assignments').expect(403);
    await ctx.prisma.partner.update({
      where: { id: lawyer.partnerId },
      data: { status: 'SUSPENDED' },
    });
    const res = await api(lawyer.user, 'get', '/partner/assignments');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PARTNER_SUSPENDED');
    await ctx.prisma.partner.update({
      where: { id: lawyer.partnerId },
      data: { status: 'ACTIVE' },
    });
  });
});
