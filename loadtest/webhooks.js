// Payment webhook ingestion at a steady 200 requests/second, each a distinct signed
// charge.success event. k6 checks every delivery is acknowledged; loadtest/verify-webhooks.mjs
// then checks the database holds every event and that all were processed (no loss).
//
//   k6 run -e API_URL=… -e PAYSTACK_SECRET=… -e RUN_ID=… loadtest/webhooks.js
//
// The events reference payments that do not exist, so the worker verifies each one with the
// (fake) gateway and records the outcome; no money moves. Test or staging only.
import crypto from 'k6/crypto';
import http from 'k6/http';
import { check } from 'k6';
import { API, json } from './lib.js';

const RATE = Number(__ENV.RATE || 200);
const RUN = __ENV.RUN_ID || `${Date.now()}`;
const SECRET = __ENV.PAYSTACK_SECRET;

export const options = {
  scenarios: {
    deliveries: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: __ENV.DURATION || '1m',
      preAllocatedVUs: 100,
      maxVUs: 400,
    },
  },
  thresholds: {
    http_req_failed: ['rate==0'],
    checks: ['rate==1'],
    http_req_duration: ['p(95)<300'],
    dropped_iterations: ['count==0'],
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export function setup() {
  if (!SECRET) throw new Error('PAYSTACK_SECRET is required');
}

export default function () {
  const id = `${__VU}-${__ITER}`;
  const body = JSON.stringify({
    event: 'charge.success',
    data: {
      id: `${RUN}-${id}`,
      reference: `LOADTEST-${RUN}-${id}`,
      amount: 50000,
      currency: 'NGN',
      status: 'success',
    },
  });
  const res = http.post(`${API}/webhooks/paystack`, body, {
    headers: json({ 'x-paystack-signature': crypto.hmac('sha512', SECRET, body, 'hex') }),
    tags: { name: 'POST /webhooks/paystack' },
  });
  check(res, {
    'acknowledged 200': (r) => r.status === 200,
    'not a duplicate': (r) => r.json('duplicate') !== true,
  });
}
