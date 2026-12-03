'use client';

import { useQuery } from '@tanstack/react-query';
import {
  MAX_UPLOAD_BYTES,
  MIN_UPLOAD_BYTES,
  SERVICE_REQUEST_SLUGS,
  UPLOAD_MIME_TYPES,
  type ServiceRequestType,
} from '@servora/shared';
import { ApiError, api } from './api';
import type { CatalogueType, RequestDocument, ServiceRequestStatus, UploadIntent } from './types';

export function useRequestCatalogue() {
  return useQuery({
    queryKey: ['request-catalogue'],
    queryFn: () =>
      api<{ disclaimerVersion: string; types: CatalogueType[] }>('/service-requests/catalogue'),
    staleTime: 5 * 60_000,
  });
}

export function slugForType(type: string): string | undefined {
  return SERVICE_REQUEST_SLUGS[type as ServiceRequestType];
}

export const REQUEST_STATUS_TEXT: Record<ServiceRequestStatus, string> = {
  DRAFT: 'Draft',
  SUBMITTED: 'Submitted',
  UNDER_REVIEW: 'Under review',
  AWAITING_CUSTOMER_INFO: 'Needs your reply',
  ASSIGNED: 'Assigned to partner',
  IN_PROGRESS: 'In progress',
  SUBMITTED_TO_AUTHORITY: 'With the authority',
  COMPLETED: 'Completed',
  REJECTED: 'Rejected',
  CANCELLED: 'Cancelled',
};

export const REQUEST_STATUS_TONE: Record<
  ServiceRequestStatus,
  'neutral' | 'success' | 'warning' | 'danger' | 'info'
> = {
  DRAFT: 'neutral',
  SUBMITTED: 'info',
  UNDER_REVIEW: 'info',
  AWAITING_CUSTOMER_INFO: 'warning',
  ASSIGNED: 'info',
  IN_PROGRESS: 'info',
  SUBMITTED_TO_AUTHORITY: 'info',
  COMPLETED: 'success',
  REJECTED: 'danger',
  CANCELLED: 'neutral',
};

export const CATEGORY_TEXT: Record<string, string> = {
  ID_CARD: 'Valid ID',
  PASSPORT_PHOTO: 'Passport photograph',
  SIGNATURE: 'Signature',
  PROOF_OF_ADDRESS: 'Proof of address',
  CERTIFICATE: 'Certificate',
  AFFIDAVIT_FINAL: 'Sworn affidavit',
  RECEIPT: 'Official receipt',
  OTHER: 'Supporting document',
};

/** Checks a file before asking for an upload URL; the server checks again from the bytes. */
export function checkFile(file: File): string | null {
  if (!(UPLOAD_MIME_TYPES as readonly string[]).includes(file.type))
    return 'Upload a PDF, JPG or PNG file.';
  if (file.size > MAX_UPLOAD_BYTES) return 'Files must be 5 MB or smaller.';
  if (file.size < MIN_UPLOAD_BYTES) return 'This file is empty or too small.';
  return null;
}

/**
 * Upload in three steps: ask for a presigned URL (`base` is the request's API path), PUT the file
 * straight to storage, then confirm so the server can check and scan it. If the PUT fails the
 * pending record expires on its own; nothing is left half-registered.
 */
export async function uploadDocument(
  base: string,
  file: File,
  category: string,
  extra: Record<string, unknown> = {},
): Promise<RequestDocument> {
  const problem = checkFile(file);
  if (problem) throw new ApiError(422, 'UPLOAD_INVALID', problem);
  const intent = await api<UploadIntent>(`${base}/documents`, {
    method: 'POST',
    body: { category, filename: file.name, mimeType: file.type, sizeBytes: file.size, ...extra },
  });
  let put: Response;
  try {
    put = await fetch(intent.upload.url, {
      method: intent.upload.method,
      headers: intent.upload.headers,
      body: file,
    });
  } catch {
    throw new ApiError(0, 'NETWORK_ERROR', 'The upload was interrupted. Please try again.');
  }
  if (!put.ok)
    throw new ApiError(
      put.status,
      'UPLOAD_FAILED',
      put.status === 403
        ? 'The upload link expired. Please try again.'
        : 'The upload did not go through. Please try again.',
    );
  return api<RequestDocument>(`${base}/documents/${intent.document.id}/complete`, {
    method: 'POST',
  });
}

/** Opens a short-lived download link (each one is logged on the server). */
export async function openDocument(path: string): Promise<void> {
  const { url } = await api<{ url: string }>(path);
  // Same-tab navigation: the file is served as an attachment, and pop-ups opened after an await
  // are blocked on many phones.
  window.location.assign(url);
}
