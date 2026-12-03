/** Port for malware scanning (ADR-0015). */
export interface ScanResult {
  verdict: 'CLEAN' | 'INFECTED';
  /** Signature name when infected. */
  signature?: string;
}

export interface MalwareScanner {
  readonly name: string;
  /** Throws when the scanner cannot give a verdict (unreachable, size limit, error). */
  scan(content: Buffer): Promise<ScanResult>;
}

export const MALWARE_SCANNER = Symbol('MALWARE_SCANNER');

export class ScannerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScannerError';
  }
}
