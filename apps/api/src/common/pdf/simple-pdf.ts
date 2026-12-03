/**
 * A minimal single-page PDF writer (text and rules only, built-in Helvetica, WinAnsi). Enough for
 * receipts without pulling a PDF library into the API. Text outside printable ASCII is replaced.
 */
export interface PdfLine {
  text: string;
  x: number;
  y: number;
  size?: number;
  bold?: boolean;
  /** Grey 0 (black) – 1 (white). */
  grey?: number;
}

export interface PdfRule {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

const REPLACE: Record<string, string> = { '₦': 'NGN ', '—': '-', '–': '-', '·': '-', '…': '...' };

export const pdfText = (s: string) =>
  s.replace(/[^\x20-\x7e]/g, (c) => REPLACE[c] ?? '?').replace(/[\\()]/g, (c) => `\\${c}`);

export function buildPdf(
  lines: PdfLine[],
  rules: PdfRule[] = [],
  meta: { title?: string } = {},
): Buffer {
  const ops: string[] = ['0.85 G 0.75 w'];
  for (const r of rules) ops.push(`${r.x1} ${r.y1} m ${r.x2} ${r.y2} l S`);
  for (const l of lines) {
    ops.push(
      `BT ${l.grey ?? 0} g /${l.bold ? 'F2' : 'F1'} ${l.size ?? 11} Tf ${l.x} ${l.y} Td (${pdfText(l.text)}) Tj ET`,
    );
  }
  const stream = ops.join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
    `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
    `<< /Title (${pdfText(meta.title ?? 'Document')}) /Producer (Servora) >>`,
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${objects.length} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
