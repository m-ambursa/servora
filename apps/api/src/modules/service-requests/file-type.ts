import type { UploadMimeType } from '@servora/shared';

/**
 * Identifies an upload from its leading bytes. The declared type and file name are only hints:
 * a file is accepted only when its content matches an allowed type.
 */
export function sniffMimeType(content: Buffer): UploadMimeType | null {
  if (content.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff) return 'image/jpeg';
  if (content.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'image/png';
  return null;
}

export const EXTENSION: Record<UploadMimeType, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
};

/** A display-safe file name: no paths or control characters, sensible length and extension. */
export function safeFilename(name: string, mimeType: UploadMimeType): string {
  const base = name
    .replace(/[\\/]/g, '_')
    // eslint-disable-next-line no-control-regex -- stripping control characters is the point
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\.[A-Za-z0-9]{1,5}$/, '')
    .trim()
    .slice(0, 120);
  return `${base || 'document'}.${EXTENSION[mimeType]}`;
}
