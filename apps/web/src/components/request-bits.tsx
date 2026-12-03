'use client';

import {
  CheckCircle2,
  Download,
  FileText,
  Loader2,
  ShieldAlert,
  Trash2,
  Upload,
} from 'lucide-react';
import { useRef, useState } from 'react';
import { Alert, Badge, Button, Field, Select } from '@servora/ui';
import { errorMessage } from '@/lib/api';
import { dateTime } from '@/lib/format';
import {
  CATEGORY_TEXT,
  REQUEST_STATUS_TEXT,
  REQUEST_STATUS_TONE,
  openDocument,
  uploadDocument,
} from '@/lib/requests';
import type { RequestDocument, ServiceRequestStatus, TimelineEntry } from '@/lib/types';

export function RequestStatusBadge({ status }: { status: ServiceRequestStatus }) {
  return <Badge tone={REQUEST_STATUS_TONE[status]}>{REQUEST_STATUS_TEXT[status]}</Badge>;
}

/** Short notice that we are an intermediary; the full text comes from the shared type info. */
export function IntermediaryNotice({ text }: { text: string }) {
  return (
    <Alert tone="info" title="Please read">
      {text}
    </Alert>
  );
}

export function Timeline({ entries }: { entries: TimelineEntry[] }) {
  if (entries.length === 0) return <p className="text-sm text-muted-foreground">No updates yet.</p>;
  return (
    <ol className="grid gap-4 border-l-2 border-border pl-4 text-sm">
      {entries.map((e, i) => (
        <li key={i}>
          <p className="font-medium">
            {e.kind === 'STATUS' && e.status
              ? REQUEST_STATUS_TEXT[e.status]
              : e.kind === 'CUSTOMER_MESSAGE'
                ? 'Your reply'
                : 'Update'}
          </p>
          {e.note ? <p className="mt-0.5 whitespace-pre-line break-words">{e.note}</p> : null}
          <p className="text-muted-foreground">{dateTime(e.at)}</p>
        </li>
      ))}
    </ol>
  );
}

function sizeText(bytes: number | null): string {
  if (bytes === null) return '';
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function DocState({ doc }: { doc: RequestDocument }) {
  switch (doc.state) {
    case 'READY':
      return (
        <span className="inline-flex items-center gap-1 text-sm text-primary">
          <CheckCircle2 className="size-4" aria-hidden="true" /> Checked
        </span>
      );
    case 'SCANNING':
    case 'UPLOADING':
      return (
        <span className="inline-flex items-center gap-1 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          {doc.state === 'SCANNING' ? 'Security check…' : 'Uploading…'}
        </span>
      );
    case 'REJECTED':
      return (
        <span className="inline-flex items-center gap-1 text-sm text-danger">
          <ShieldAlert className="size-4" aria-hidden="true" /> Rejected
        </span>
      );
  }
}

export function DocumentList({
  documents,
  downloadPath,
  onRemove,
}: {
  documents: RequestDocument[];
  /** API path for a document's download link. */
  downloadPath: (doc: RequestDocument) => string;
  onRemove?: ((doc: RequestDocument) => void) | undefined;
}) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  if (documents.length === 0)
    return <p className="text-sm text-muted-foreground">No documents yet.</p>;
  return (
    <div className="grid gap-2">
      {error ? <Alert tone="danger">{error}</Alert> : null}
      <ul className="divide-y divide-border rounded-card border border-border">
        {documents.map((d) => (
          <li key={d.id} className="flex flex-wrap items-center justify-between gap-3 px-3 py-3">
            <span className="flex min-w-0 items-start gap-2">
              <FileText
                className="mt-0.5 size-5 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
              <span className="min-w-0">
                <span className="block truncate font-medium">{d.filename}</span>
                <span className="block text-sm text-muted-foreground">
                  {CATEGORY_TEXT[d.category] ?? d.category}
                  {d.sizeBytes ? ` · ${sizeText(d.sizeBytes)}` : ''}
                  {d.visibility === 'STAFF_ONLY' ? ' · Internal' : ''}
                </span>
                {d.rejectionReason ? (
                  <span className="block text-sm text-danger">{d.rejectionReason}</span>
                ) : null}
              </span>
            </span>
            <span className="flex items-center gap-2">
              <DocState doc={d} />
              {d.state === 'READY' ? (
                <Button
                  size="sm"
                  variant="secondary"
                  loading={busy === d.id}
                  aria-label={`Download ${d.filename}`}
                  onClick={() => {
                    setError(null);
                    setBusy(d.id);
                    openDocument(downloadPath(d))
                      .catch((err: unknown) => setError(errorMessage(err)))
                      .finally(() => setBusy(null));
                  }}
                >
                  <Download className="size-4" aria-hidden="true" />
                </Button>
              ) : null}
              {onRemove && d.state !== 'REJECTED' ? (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Remove ${d.filename}`}
                  onClick={() => onRemove(d)}
                >
                  <Trash2 className="size-4" aria-hidden="true" />
                </Button>
              ) : null}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Pick a category and a file; the file goes straight to storage through a short-lived link, then
 * the server checks it. `onUploaded` runs after each upload so the parent can refresh.
 */
export function UploadBox({
  base,
  categories,
  extra,
  onUploaded,
}: {
  base: string;
  categories: Array<{ category: string; label: string; hint?: string }>;
  extra?: Record<string, unknown>;
  onUploaded: (doc: RequestDocument) => void;
}) {
  const [category, setCategory] = useState(categories[0]?.category ?? 'OTHER');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const hint = categories.find((c) => c.category === category)?.hint;

  async function onFile(file: File | undefined) {
    if (!file) return;
    setError(null);
    setBusy(true);
    try {
      onUploaded(await uploadDocument(base, file, category, extra));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
      if (input.current) input.current.value = '';
    }
  }

  return (
    <div className="grid gap-3 rounded-card border border-dashed border-border p-4">
      {error ? <Alert tone="danger">{error}</Alert> : null}
      <Field label="Document type" hint={hint}>
        {(p) => (
          <Select {...p} value={category} onChange={(e) => setCategory(e.target.value)}>
            {categories.map((c) => (
              <option key={c.category + c.label} value={c.category}>
                {c.label}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <div>
        <label className="inline-flex h-11 cursor-pointer items-center gap-2 rounded-control bg-primary-soft px-4 font-medium text-primary-soft-foreground focus-within:outline-2 focus-within:outline-ring hover:opacity-90 has-[:disabled]:cursor-wait has-[:disabled]:opacity-60">
          <input
            ref={input}
            type="file"
            accept="application/pdf,image/jpeg,image/png"
            className="sr-only"
            disabled={busy}
            onChange={(e) => void onFile(e.target.files?.[0])}
          />
          {busy ? (
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          ) : (
            <Upload className="size-4" aria-hidden="true" />
          )}
          {busy ? 'Uploading…' : 'Choose file'}
        </label>
        <p className="mt-2 text-sm text-muted-foreground">PDF, JPG or PNG, up to 5 MB.</p>
      </div>
    </div>
  );
}
