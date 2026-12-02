import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

type PayMode =
  | 'deliver'
  /** Records and delivers the transaction, then drops the connection (lost response). */
  | 'deliver-then-drop'
  /** Drops the connection before the request reaches VTpass (nothing recorded). */
  | 'drop'
  | 'low-balance'
  | 'pending';

interface FakeTxn {
  requestId: string;
  serviceID: string;
  billersCode: string | null;
  variation: string | null;
  amount: number;
  status: 'delivered' | 'pending';
  transactionId: string;
  token: string | null;
}

/**
 * Local stand-in for the VTpass HTTP API, shaped after VTpass's public documentation (see
 * test/fixtures/vtpass/README.md). Integration tests drive the REAL VtpassProvider through it:
 * auth headers, request ids, requery, merchant-verify, variations and balance. Test code only.
 */
export class FakeVtpass {
  readonly apiKey = 'fake-api-key';
  readonly secretKey = 'SK_fake_secret';
  readonly publicKey = 'PK_fake_public';
  readonly txns = new Map<string, FakeTxn>();
  readonly payCalls: Array<Record<string, unknown>> = [];
  readonly calls: string[] = [];
  /** Modes for the next /api/pay calls (FIFO); default deliver. */
  readonly payModes: PayMode[] = [];
  /** Commission VTpass keeps on each sale, percent (total_amount = amount × (1 − c)). */
  commissionPercent = 3;
  balanceNaira = 500_000;
  dataPlans: Array<{ variation_code: string; name: string; variation_amount: string }> = [
    { variation_code: 'mtn-1gb-500', name: 'MTN 1GB - 1 day', variation_amount: '500.00' },
    { variation_code: 'mtn-10gb-3000', name: 'MTN 10GB - 30 days', variation_amount: '3000.00' },
  ];
  private seq = 0;
  private server!: Server;
  url = '';

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  env(): Record<string, string> {
    return {
      VTPASS_API_KEY: this.apiKey,
      VTPASS_SECRET_KEY: this.secretKey,
      VTPASS_PUBLIC_KEY: this.publicKey,
      VTPASS_BASE_URL: this.url,
    };
  }

  private async body(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  }

  private send(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private txnJson(t: FakeTxn) {
    const amount = t.amount;
    const total = Math.round(amount * (100 - this.commissionPercent)) / 100;
    return {
      code: '000',
      content: {
        transactions: {
          status: t.status,
          product_name: t.serviceID,
          unique_element: t.billersCode,
          unit_price: amount,
          quantity: 1,
          commission: amount - total,
          total_amount: total,
          transactionId: t.transactionId,
          amount,
        },
      },
      response_description: 'TRANSACTION SUCCESSFUL',
      requestId: t.requestId,
      amount,
      purchased_code: t.token ? `Token : ${t.token}` : '',
      ...(t.token ? { mainToken: t.token.replaceAll(' ', ''), units: '64.2 kWh' } : {}),
    };
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', this.url);
    this.calls.push(`${req.method} ${url.pathname}`);
    const h = req.headers;
    const authed =
      h['api-key'] === this.apiKey &&
      (req.method === 'GET'
        ? h['public-key'] === this.publicKey
        : h['secret-key'] === this.secretKey);
    if (!authed)
      return this.send(res, 401, { code: '087', response_description: 'INVALID CREDENTIALS' });

    if (req.method === 'GET' && url.pathname === '/api/balance') {
      return this.send(res, 200, { code: 1, contents: { balance: this.balanceNaira } });
    }
    if (req.method === 'GET' && url.pathname === '/api/service-variations') {
      const id = url.searchParams.get('serviceID') ?? '';
      const plans =
        id === 'mtn-data'
          ? this.dataPlans
          : id === 'dstv'
            ? [
                {
                  variation_code: 'dstv-padi',
                  name: 'DStv Padi N3,600',
                  variation_amount: '3600.00',
                },
              ]
            : [];
      // VTpass spells it "varations".
      return this.send(res, 200, {
        response_description: '000',
        content: { serviceID: id, varations: plans },
      });
    }
    const body = await this.body(req);
    if (url.pathname === '/api/merchant-verify') {
      const code = typeof body.billersCode === 'string' ? body.billersCode : '';
      if (code.endsWith('0000'))
        return this.send(res, 200, { code: '000', content: { error: 'Invalid meter' } });
      if (body.serviceID === 'dstv') {
        return this.send(res, 200, {
          code: '000',
          content: {
            Customer_Name: 'TEST DSTV',
            Current_Bouquet: 'DStv Compact',
            Renewal_Amount: 10500,
            Status: 'ACTIVE',
            WrongBillersCode: false,
          },
        });
      }
      return this.send(res, 200, {
        code: '000',
        content: {
          Customer_Name: 'ADA OBI',
          Address: '1 Test Street, Ikeja',
          Min_Purchase_Amount: 900,
          WrongBillersCode: false,
        },
      });
    }
    if (url.pathname === '/api/requery') {
      const t = this.txns.get(String(body.request_id));
      if (!t)
        return this.send(res, 200, { code: '015', response_description: 'INVALID REQUEST ID' });
      return this.send(res, 200, this.txnJson(t));
    }
    if (url.pathname === '/api/pay') {
      this.payCalls.push(body);
      const mode = this.payModes.shift() ?? 'deliver';
      const requestId = String(body.request_id);
      if (!/^\d{12}/.test(requestId))
        return this.send(res, 200, { code: '085', response_description: 'IMPROPER REQUEST ID' });
      if (mode === 'drop') return req.socket.destroy();
      if (mode === 'low-balance')
        return this.send(res, 200, { code: '018', response_description: 'LOW WALLET BALANCE' });
      if (this.txns.has(requestId))
        return this.send(res, 200, {
          code: '014',
          response_description: 'REQUEST ID ALREADY EXIST',
        });
      const [variation] = [body.variation_code as string | undefined];
      const isPrepaid = String(body.serviceID).endsWith('-electric') && variation === 'prepaid';
      this.seq += 1;
      const t: FakeTxn = {
        requestId,
        serviceID: String(body.serviceID),
        billersCode: (body.billersCode as string | undefined) ?? null,
        variation: variation ?? null,
        amount: Number(body.amount),
        status: mode === 'pending' ? 'pending' : 'delivered',
        transactionId: `1741600${String(this.seq).padStart(10, '0')}`,
        token: isPrepaid ? `${1000 + this.seq} 2045 3302 7712 4466` : null,
      };
      this.txns.set(requestId, t);
      this.balanceNaira -= t.amount;
      if (mode === 'deliver-then-drop') return req.socket.destroy();
      return this.send(
        res,
        200,
        mode === 'pending' ? { ...this.txnJson(t), code: '099' } : this.txnJson(t),
      );
    }
    return this.send(res, 404, { code: '404' });
  }

  /** Completes a pending transaction (as VTpass would later). */
  deliver(requestId: string) {
    const t = this.txns.get(requestId);
    if (t) t.status = 'delivered';
  }
}
