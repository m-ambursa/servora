// Shared helpers for the k6 scripts. Plain JS: k6 runs its own JavaScript runtime.

export const API = (__ENV.API_URL || 'http://127.0.0.1:4200') + '/api/v1';

let n = 0;
/**
 * A different client address per request (the API trusts one proxy hop), so per-IP limits model
 * many customers rather than one very busy one. Never point this at production.
 */
export function clientIp() {
  n += 1;
  return `10.${(__VU >> 8) & 255}.${__VU & 255}.${(n % 250) + 1}`;
}

export function json(extra) {
  return Object.assign(
    { 'Content-Type': 'application/json', 'X-Forwarded-For': clientIp() },
    extra,
  );
}
