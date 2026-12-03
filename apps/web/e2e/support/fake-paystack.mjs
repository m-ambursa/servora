// Local stand-in for Paystack used ONLY by the end-to-end suite: the documented REST shapes,
// a hosted "checkout" page, and HMAC-SHA512 signed webhooks to the API. Never shipped.
import { createHmac, randomInt } from 'node:crypto';
import { createServer } from 'node:http';

export function startFakePaystack({ port, secret, webhookUrl }) {
  const txns = new Map();
  const base = `http://localhost:${port}`;
  const json = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const html = (res, body) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(body);
  };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', base);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString();

    // ── Hosted checkout (browser) ──
    const checkout = /^\/checkout\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && checkout) {
      const t = txns.get(decodeURIComponent(checkout[1]));
      if (!t) return html(res, '<p>Unknown transaction</p>');
      return html(
        res,
        `<!doctype html><html lang="en"><head><title>Fake Paystack checkout</title><meta name="viewport" content="width=device-width"></head>
        <body style="font-family:sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem">
        <h1>Test checkout</h1><p>Amount: NGN ${(t.amount / 100).toFixed(2)}</p><p>Reference: ${esc(t.reference)}</p>
        <form method="post" action="/checkout/${encodeURIComponent(t.reference)}/pay"><button type="submit">Pay now</button></form>
        <form method="post" action="/checkout/${encodeURIComponent(t.reference)}/cancel"><button type="submit">Cancel payment</button></form>
        </body></html>`,
      );
    }
    const action = /^\/checkout\/([^/]+)\/(pay|cancel)$/.exec(url.pathname);
    if (req.method === 'POST' && action) {
      const t = txns.get(decodeURIComponent(action[1]));
      if (!t) return json(res, 404, {});
      if (action[2] === 'pay') {
        t.status = 'success';
        t.fees = Math.min(200_000, Math.ceil(t.amount * 0.015));
        const event = JSON.stringify({
          event: 'charge.success',
          data: {
            id: t.id,
            reference: t.reference,
            amount: t.amount,
            currency: t.currency,
            status: 'success',
          },
        });
        await fetch(webhookUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-paystack-signature': createHmac('sha512', secret).update(event).digest('hex'),
          },
          body: event,
        }).catch(() => undefined);
      } else {
        t.status = 'abandoned';
      }
      const back = new URL(t.callbackUrl);
      back.searchParams.set('trxref', t.reference);
      back.searchParams.set('reference', t.reference);
      res.writeHead(303, { Location: back.toString() });
      return res.end();
    }

    // ── REST API (server to server) ──
    if (req.headers.authorization !== `Bearer ${secret}`)
      return json(res, 401, { status: false, message: 'Invalid key' });
    const body = raw ? JSON.parse(raw) : {};
    if (req.method === 'POST' && url.pathname === '/transaction/initialize') {
      const t = {
        id: randomInt(1e9),
        reference: body.reference,
        amount: Number(body.amount),
        currency: body.currency ?? 'NGN',
        status: 'abandoned',
        fees: 0,
        callbackUrl: body.callback_url,
      };
      txns.set(t.reference, t);
      return json(res, 200, {
        status: true,
        message: 'Authorization URL created',
        data: {
          authorization_url: `${base}/checkout/${encodeURIComponent(t.reference)}`,
          access_code: 'ac_e2e',
          reference: t.reference,
        },
      });
    }
    const verify = /^\/transaction\/verify\/(.+)$/.exec(url.pathname);
    if (req.method === 'GET' && verify) {
      const t = txns.get(decodeURIComponent(verify[1]));
      if (!t) return json(res, 404, { status: false, message: 'Transaction reference not found' });
      return json(res, 200, {
        status: true,
        message: 'Verification successful',
        data: {
          id: t.id,
          reference: t.reference,
          amount: t.amount,
          currency: t.currency,
          status: t.status,
          fees: t.fees,
          channel: 'card',
          gateway_response: t.status === 'success' ? 'Approved' : 'Declined',
          paid_at: t.status === 'success' ? new Date().toISOString() : null,
        },
      });
    }
    return json(res, 404, { status: false, message: 'Not found' });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}
