// Catalogue and order APIs at a steady 100 requests/second.
// Target (IMPLEMENTATION_PLAN Phase 7): p95 < 300 ms, under 1% errors.
//
//   k6 run -e API_URL=http://127.0.0.1:4200 -e RATE=100 -e DURATION=2m loadtest/catalogue-orders.js
//
// Needs a customer account (CUSTOMER_PHONE / CUSTOMER_PASSWORD; defaults are the e2e stack's).
// Creates real orders awaiting payment; run against a test or staging database only.
import http from 'k6/http';
import { check, fail } from 'k6';
import { API, json } from './lib.js';

const RATE = Number(__ENV.RATE || 100);

export const options = {
  scenarios: {
    mixed: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: __ENV.DURATION || '2m',
      preAllocatedVUs: 50,
      maxVUs: 300,
    },
  },
  thresholds: {
    'http_req_duration{api:catalogue}': ['p(95)<300'],
    'http_req_duration{api:orders}': ['p(95)<300'],
    http_req_failed: ['rate<0.01'],
    dropped_iterations: ['count<' + Math.ceil(RATE * 0.01 * 120)],
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export function setup() {
  const catalogue = http.get(`${API}/services`, { headers: json() }).json();
  const services = catalogue.categories.flatMap((c) => c.services);
  const airtime = services.find((x) => x.code === 'AIRTIME');
  const data = services.find((x) => x.code === 'DATA');
  if (!airtime || !data) fail('AIRTIME and DATA services must be active');
  const mtn = (serviceId) =>
    http
      .get(`${API}/services/${serviceId}/products`, { headers: json() })
      .json()
      .products.find((p) => p.networkOrBiller === 'MTN');
  const bundle = mtn(data.id);
  const topup = mtn(airtime.id);
  if (!bundle || !topup) fail('MTN airtime and data products must be on sale');

  const login = http.post(
    `${API}/auth/login`,
    JSON.stringify({
      identifier: __ENV.CUSTOMER_PHONE || '08031111101',
      password: __ENV.CUSTOMER_PASSWORD || 'E2e-card-Passw0rd',
    }),
    { headers: json({ 'X-Auth-Mode': 'bearer' }) },
  );
  if (login.status !== 200) fail(`login failed: ${login.status} ${login.body}`);
  return {
    token: login.json('accessToken'),
    serviceIds: [airtime.id, data.id],
    bundleId: bundle.id,
    topupId: topup.id,
  };
}

const pick = (a) => a[Math.floor(Math.random() * a.length)];

export default function (s) {
  const auth = { Authorization: `Bearer ${s.token}` };
  const r = Math.random();
  let res;
  if (r < 0.35) {
    res = http.get(`${API}/services`, {
      headers: json(),
      tags: { api: 'catalogue', name: 'GET /services' },
    });
  } else if (r < 0.6) {
    res = http.get(`${API}/services/${pick(s.serviceIds)}/products`, {
      headers: json(),
      tags: { api: 'catalogue', name: 'GET /services/:id/products' },
    });
  } else if (r < 0.75) {
    res = http.post(
      `${API}/orders/quote`,
      JSON.stringify({ productId: s.topupId, amountKobo: '50000' }),
      {
        headers: json(auth),
        tags: { api: 'orders', name: 'POST /orders/quote' },
      },
    );
  } else if (r < 0.85) {
    res = http.post(
      `${API}/orders`,
      JSON.stringify({ productId: s.bundleId, attributes: { phone: '08035550101' } }),
      {
        headers: json(
          Object.assign({ 'Idempotency-Key': `lt-${__VU}-${__ITER}-${Date.now()}` }, auth),
        ),
        tags: { api: 'orders', name: 'POST /orders' },
      },
    );
  } else {
    res = http.get(`${API}/orders?pageSize=10`, {
      headers: json(auth),
      tags: { api: 'orders', name: 'GET /orders' },
    });
  }
  check(res, { 'status 2xx': (x) => x.status >= 200 && x.status < 300 });
}
