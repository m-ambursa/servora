import { createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ClamAvScanner, parseClamdReply } from './clamav.scanner.js';
import { ScannerError } from './scanner.port.js';

/** Minimal clamd: decodes INSTREAM chunks and answers like the real daemon. */
function fakeClamd(answer: (content: Buffer) => string): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((socket) => {
      let buf = Buffer.alloc(0);
      socket.on('data', (d: Buffer) => {
        buf = Buffer.concat([buf, d]);
        const header = 'zINSTREAM\0';
        if (buf.length < header.length) return;
        let offset = header.length;
        const parts: Buffer[] = [];
        while (offset + 4 <= buf.length) {
          const len = buf.readUInt32BE(offset);
          if (len === 0) {
            socket.end(`${answer(Buffer.concat(parts))}\0`);
            return;
          }
          if (offset + 4 + len > buf.length) return;
          parts.push(buf.subarray(offset + 4, offset + 4 + len));
          offset += 4 + len;
        }
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: typeof addr === 'object' && addr ? addr.port : 0 });
    });
  });
}

let running: Server | null = null;
afterEach(() => {
  running?.close();
  running = null;
});

describe('ClamAV scanner', () => {
  it('streams the file in chunks and reads a clean verdict', async () => {
    let received = 0;
    const { server, port } = await fakeClamd((c) => {
      received = c.length;
      return 'stream: OK';
    });
    running = server;
    const big = Buffer.alloc(200_000, 7);
    await expect(new ClamAvScanner('127.0.0.1', port).scan(big)).resolves.toEqual({
      verdict: 'CLEAN',
    });
    expect(received).toBe(big.length);
  });

  it('reports infections with the signature', async () => {
    const { server, port } = await fakeClamd(() => 'stream: Win.Test.EICAR_HDB-1 FOUND');
    running = server;
    await expect(new ClamAvScanner('127.0.0.1', port).scan(Buffer.from('x'))).resolves.toEqual({
      verdict: 'INFECTED',
      signature: 'Win.Test.EICAR_HDB-1',
    });
  });

  it('treats errors, size limits and an unreachable daemon as failures, never clean', async () => {
    expect(() => parseClamdReply('INSTREAM size limit exceeded. ERROR')).toThrow(ScannerError);
    expect(() => parseClamdReply('')).toThrow(ScannerError);
    const { server, port } = await fakeClamd(() => 'stream: lstat() failed ERROR');
    running = server;
    await expect(new ClamAvScanner('127.0.0.1', port).scan(Buffer.from('x'))).rejects.toThrow(
      ScannerError,
    );
    await expect(new ClamAvScanner('127.0.0.1', 1).scan(Buffer.from('x'))).rejects.toThrow(
      /unreachable/,
    );
  });
});
