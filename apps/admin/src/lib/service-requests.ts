/** Shapes returned by /admin/service-requests/:id and the staff transitions (ADR-0015). */

export interface RequestDocument {
  id: string;
  category: string;
  filename: string;
  mimeType: string | null;
  sizeBytes: number | null;
  visibility: string;
  state: string;
  rejectionReason: string | null;
  uploadedAt: string | null;
  createdAt: string;
}

export interface WorkView {
  id: string;
  requestNumber: string;
  type: string;
  title: string;
  status: string;
  channel: string;
  officialReference: string | null;
  closureReason: string | null;
  submittedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
  assignedManagerId: string | null;
  disclaimerVersion: string | null;
  customer: { name: string; phone?: string | null; email?: string | null };
  details: Record<string, unknown> | null;
  sensitive: Record<string, unknown>;
  order: { id: string; orderNumber: string; status: string; totalKobo: string } | null;
  assignments: Array<{
    id: string;
    status: string;
    partner: { id: string; name: string; type: string };
    feeKobo: string | null;
    notes: string | null;
    createdAt: string;
    respondedAt: string | null;
  }>;
  documents: RequestDocument[];
  timeline: Array<{
    kind: string;
    from: string | null;
    status: string | null;
    note: string | null;
    visibleToCustomer: boolean;
    actorId: string | null;
    at: string;
  }>;
}

export interface Partner {
  id: string;
  type: 'CAC_AGENT' | 'NIMC_PARTNER' | 'LEGAL_PRACTITIONER';
  name: string;
  licenceNumber: string | null;
  licenceExpiresAt: string | null;
  email: string | null;
  phone: string | null;
  status: string;
  hasPortalAccount: boolean;
  createdAt: string;
}

export const PARTNER_TYPES = ['CAC_AGENT', 'NIMC_PARTNER', 'LEGAL_PRACTITIONER'] as const;

/** Which partner type does the regulated work for each request type. */
export const PARTNER_FOR: Record<string, Partner['type']> = {
  CAC_BUSINESS_NAME: 'CAC_AGENT',
  CAC_LIMITED_COMPANY: 'CAC_AGENT',
  NIN_ENROLMENT: 'NIMC_PARTNER',
  NIN_MODIFICATION: 'NIMC_PARTNER',
  AFFIDAVIT: 'LEGAL_PRACTITIONER',
};

/** Moves staff may make from each status (mirrors SERVICE_REQUEST_TRANSITIONS in the API). */
export const STAFF_MOVES: Record<string, string[]> = {
  SUBMITTED: ['UNDER_REVIEW', 'REJECTED', 'CANCELLED'],
  UNDER_REVIEW: ['AWAITING_CUSTOMER_INFO', 'REJECTED', 'CANCELLED'],
  AWAITING_CUSTOMER_INFO: ['UNDER_REVIEW', 'REJECTED', 'CANCELLED'],
  ASSIGNED: ['REJECTED', 'CANCELLED'],
  IN_PROGRESS: ['SUBMITTED_TO_AUTHORITY', 'AWAITING_CUSTOMER_INFO', 'COMPLETED', 'REJECTED'],
  SUBMITTED_TO_AUTHORITY: ['COMPLETED', 'AWAITING_CUSTOMER_INFO', 'REJECTED'],
};

export const MOVE_LABEL: Record<string, string> = {
  UNDER_REVIEW: 'Start review',
  AWAITING_CUSTOMER_INFO: 'Ask customer for information',
  SUBMITTED_TO_AUTHORITY: 'Mark submitted to authority',
  COMPLETED: 'Complete',
  REJECTED: 'Reject',
  CANCELLED: 'Cancel',
};
