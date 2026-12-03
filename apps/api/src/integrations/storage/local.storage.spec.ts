import { describe, expect, it } from 'vitest';
import { LocalObjectStorage } from './local.storage.js';

describe('local storage URLs', () => {
  const storage = new LocalObjectStorage('/tmp/x', 'http://api', Buffer.alloc(32, 1));

  it('rejects tampered and expired grants', () => {
    const exp = Math.floor(Date.now() / 1000) + 60;
    const token = storage.sign({ k: 'quarantine/a/b', op: 'put', exp, ct: 'image/png', len: 10 });
    expect(storage.verify(token)?.k).toBe('quarantine/a/b');
    const [body, mac] = token.split('.');
    const forged = Buffer.from(
      JSON.stringify({ k: 'documents/a/b', op: 'get', exp, ct: 'image/png' }),
    ).toString('base64url');
    expect(storage.verify(`${forged}.${mac}`)).toBeNull();
    expect(storage.verify(`${body}.${mac}`, (exp + 1) * 1000)).toBeNull();
  });

  it('refuses keys that could escape the storage directory', async () => {
    await expect(storage.head('../etc/passwd')).rejects.toThrow();
    await expect(storage.head('/abs')).rejects.toThrow();
  });
});
