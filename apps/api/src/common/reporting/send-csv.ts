import type { Response } from 'express';

/** Sends a CSV download that is never cached by proxies or the browser. */
export function sendCsv(res: Response, file: { filename: string; csv: string }) {
  res
    .status(200)
    .setHeader('Content-Type', 'text/csv; charset=utf-8')
    .setHeader('Content-Disposition', `attachment; filename="${file.filename}"`)
    .setHeader('Cache-Control', 'private, no-store')
    .send(file.csv);
}
