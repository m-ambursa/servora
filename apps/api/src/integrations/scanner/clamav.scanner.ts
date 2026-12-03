import { connect } from 'node:net';
import { type MalwareScanner, ScannerError, type ScanResult } from './scanner.port.js';

const CHUNK = 64 * 1024;

/**
 * ClamAV daemon (clamd) over TCP using the INSTREAM command: the file is streamed in
 * length-prefixed chunks and clamd answers `stream: OK` or `stream: <signature> FOUND`.
 * Any other answer (size limit, error) is a scanner failure, never a clean verdict.
 */
export class ClamAvScanner implements MalwareScanner {
  readonly name = 'clamav';

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly timeoutMs = 30_000,
  ) {}

  scan(content: Buffer): Promise<ScanResult> {
    return new Promise<ScanResult>((resolve, reject) => {
      const socket = connect({ host: this.host, port: this.port });
      const chunks: Buffer[] = [];
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        fn();
      };
      socket.setTimeout(this.timeoutMs, () =>
        finish(() => reject(new ScannerError('ClamAV timed out'))),
      );
      socket.on('error', (err) =>
        finish(() => reject(new ScannerError(`ClamAV unreachable: ${err.message}`))),
      );
      socket.on('data', (d: Buffer) => chunks.push(d));
      socket.on('end', () =>
        finish(() => {
          try {
            resolve(parseClamdReply(Buffer.concat(chunks).toString('utf8')));
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        }),
      );
      socket.on('connect', () => {
        socket.write('zINSTREAM\0');
        for (let i = 0; i < content.length; i += CHUNK) {
          const part = content.subarray(i, i + CHUNK);
          const len = Buffer.alloc(4);
          len.writeUInt32BE(part.length, 0);
          socket.write(len);
          socket.write(part);
        }
        socket.end(Buffer.alloc(4)); // zero-length chunk ends the stream
      });
    });
  }
}

export function parseClamdReply(raw: string): ScanResult {
  const reply = raw.replace(/\0/g, '').trim();
  if (/^stream: OK$/.test(reply)) return { verdict: 'CLEAN' };
  const found = /^stream: (.+) FOUND$/.exec(reply);
  if (found) return { verdict: 'INFECTED', signature: found[1]!.slice(0, 200) };
  throw new ScannerError(`ClamAV did not return a verdict: ${reply.slice(0, 200)}`);
}
