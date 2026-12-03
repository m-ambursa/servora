import { type MalwareScanner, ScannerError, type ScanResult } from './scanner.port.js';

/** The industry-standard harmless test string every scanner reports as infected. */
export const EICAR_MARKER = 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE';
/** Content containing this makes the mock scanner fail (to exercise retry and failure paths). */
export const MOCK_SCAN_ERROR_MARKER = 'SERVORA-MOCK-SCANNER-ERROR';

/**
 * Development/test scanner. It is NOT a malware scanner: it flags the EICAR test string and
 * passes everything else. Refused outside development/test (ADR-0006).
 */
export class MockMalwareScanner implements MalwareScanner {
  readonly name = 'mock';
  scans = 0;

  scan(content: Buffer): Promise<ScanResult> {
    this.scans += 1;
    const text = content.toString('latin1');
    if (text.includes(MOCK_SCAN_ERROR_MARKER))
      return Promise.reject(new ScannerError('Mock scanner failure'));
    if (text.includes(EICAR_MARKER))
      return Promise.resolve({ verdict: 'INFECTED', signature: 'Eicar-Test-Signature' });
    return Promise.resolve({ verdict: 'CLEAN' });
  }
}
