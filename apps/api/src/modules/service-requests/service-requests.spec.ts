import { describe, expect, it } from 'vitest';
import { safeFilename, sniffMimeType } from './file-type.js';
import { canTransition, SERVICE_REQUEST_TRANSITIONS } from './service-request-state.js';
import { LocalObjectStorage } from '../../integrations/storage/local.storage.js';

describe('file type sniffing', () => {
  it('recognises PDF, JPEG and PNG by their leading bytes only', () => {
    expect(sniffMimeType(Buffer.from('%PDF-1.7\n...'))).toBe('application/pdf');
    expect(sniffMimeType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe('image/jpeg');
    expect(sniffMimeType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]))).toBe(
      'image/png',
    );
    expect(sniffMimeType(Buffer.from('MZ\x90\x00 windows executable'))).toBeNull();
    expect(sniffMimeType(Buffer.from('<html><script>'))).toBeNull();
  });

  it('makes display-safe file names with the real extension', () => {
    expect(safeFilename('../../etc/passwd.exe', 'application/pdf')).toBe('.._.._etc_passwd.pdf');
    expect(safeFilename('my id\u0000card.JPG', 'image/jpeg')).toBe('my idcard.jpg');
    expect(safeFilename('.png', 'image/png')).toBe('document.png');
  });
});

describe('service request workflow', () => {
  it('only lets the right party make each move', () => {
    expect(canTransition('DRAFT', 'SUBMITTED', 'system')).toBe(true);
    expect(canTransition('DRAFT', 'SUBMITTED', 'customer')).toBe(false); // only payment submits
    expect(canTransition('SUBMITTED', 'UNDER_REVIEW', 'staff')).toBe(true);
    expect(canTransition('UNDER_REVIEW', 'ASSIGNED', 'staff')).toBe(false); // via assign()
    expect(canTransition('IN_PROGRESS', 'COMPLETED', 'partner')).toBe(true);
    expect(canTransition('IN_PROGRESS', 'REJECTED', 'partner')).toBe(false);
    expect(canTransition('IN_PROGRESS', 'CANCELLED', 'customer')).toBe(false);
    expect(canTransition('UNDER_REVIEW', 'COMPLETED', 'staff')).toBe(false); // partner work first
  });

  it('has no way out of terminal states', () => {
    for (const s of ['COMPLETED', 'REJECTED', 'CANCELLED'] as const)
      expect(SERVICE_REQUEST_TRANSITIONS[s]).toEqual({});
  });

  it('reaches COMPLETED only from partner work states', () => {
    const into = Object.entries(SERVICE_REQUEST_TRANSITIONS)
      .filter(([, to]) => 'COMPLETED' in to)
      .map(([from]) => from)
      .sort();
    expect(into).toEqual(['IN_PROGRESS', 'SUBMITTED_TO_AUTHORITY']);
  });
});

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
