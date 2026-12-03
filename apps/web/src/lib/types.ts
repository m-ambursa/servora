export type OrderStatus =
  | 'PENDING_PAYMENT'
  | 'PAID'
  | 'PROCESSING'
  | 'SUCCESS'
  | 'FAILED'
  | 'REFUND_PENDING'
  | 'REFUNDED'
  | 'CANCELLED'
  | 'REQUIRES_REVIEW';

export interface Me {
  id: string;
  phone: string | null;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  roles: string[];
  isStaff: boolean;
  permissions?: string[];
  mfaEnabled?: boolean;
  pending?: { passwordChange: boolean; mfaSetup: boolean; mfaVerification: boolean };
}

export interface Order {
  id: string;
  orderNumber: string;
  status: OrderStatus;
  service: string;
  channel: string;
  paymentMethod: string | null;
  subtotalKobo: string;
  feeKobo: string;
  totalKobo: string;
  beneficiary: Record<string, string>;
  failureReason: string | null;
  items: Array<{
    productId: string;
    quantity: number;
    unitPriceKobo: string;
    faceValueKobo: string;
  }>;
  paidAt: string | null;
  completedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
}

export interface OrderDetail extends Order {
  units: string | null;
  hasToken: boolean;
  serviceRequestId?: string | null;
  history: Array<{ from: string | null; to: string; at: string }>;
}

export interface Product {
  id: string;
  code: string;
  name: string;
  networkOrBiller: string | null;
  attributes: Record<string, unknown>;
  faceValueKobo: string | null;
  minAmountKobo: string | null;
  maxAmountKobo: string | null;
  price: { unitPriceKobo: string; feeKobo: string } | null;
}

export interface ServiceSummary {
  id: string;
  code: string;
  name: string;
  description: string | null;
  kind: string;
}

export interface Quote {
  productId: string;
  faceValueKobo: string;
  unitPriceKobo: string;
  feeKobo: string;
  totalKobo: string;
}

export interface Verification {
  productId: string;
  identifier: string;
  customerName: string;
  details: Record<string, string>;
  renewalAmountKobo: string | null;
  minimumAmountKobo: string | null;
}

export interface WalletSummary {
  type: string;
  enabled: boolean;
  walletId: string | null;
  status: string;
  balanceKobo: string;
  hasPin: boolean;
}

export interface WalletEntry {
  id: string;
  kind: string;
  description: string;
  orderId: string | null;
  direction: 'IN' | 'OUT';
  amountKobo: string;
  balanceAfterKobo: string;
  createdAt: string;
}

export interface PaymentInit {
  reference: string;
  gateway: string;
  status: string;
  checkoutUrl: string | null;
  amountKobo: string;
}

export interface PaymentStatus {
  reference: string;
  purpose: string;
  gateway: string;
  status: string;
  expectedKobo: string;
  paidKobo: string | null;
  order: { id: string; status: OrderStatus; orderNumber: string } | null;
  /** Set when the payment funded a business wallet. */
  organizationId?: string | null;
}

export interface Notification {
  id: string;
  template: string;
  title: string;
  body: string;
  link?: string | null;
  createdAt: string;
  readAt: string | null;
}

export interface Ticket {
  id: string;
  ticketNumber: string;
  subject: string;
  status: string;
  priority: string;
  channel: string;
  orderId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TicketDetail extends Ticket {
  messages: Array<{ id: string; body: string; fromSupport: boolean; createdAt: string }>;
}

export interface Profile {
  id: string;
  userId: string;
  firstName: string;
  lastName: string;
  phone: string | null;
  email: string | null;
  phoneVerified: boolean;
  marketingOptIn: boolean;
  notifications: { whatsapp: boolean; sms: boolean; email: boolean };
  createdAt: string;
}

// ── Assisted services ──

export type ServiceRequestStatus =
  | 'DRAFT'
  | 'SUBMITTED'
  | 'UNDER_REVIEW'
  | 'AWAITING_CUSTOMER_INFO'
  | 'ASSIGNED'
  | 'IN_PROGRESS'
  | 'SUBMITTED_TO_AUTHORITY'
  | 'COMPLETED'
  | 'REJECTED'
  | 'CANCELLED';

export type DocumentState = 'UPLOADING' | 'SCANNING' | 'READY' | 'REJECTED';

export interface RequestDocument {
  id: string;
  category: string;
  filename: string;
  mimeType: string;
  sizeBytes: number | null;
  visibility: 'CUSTOMER' | 'STAFF_ONLY';
  state: DocumentState;
  rejectionReason: string | null;
  uploadedAt: string | null;
  createdAt: string;
}

export interface RequestSummary {
  id: string;
  requestNumber: string;
  type: string;
  title: string;
  status: ServiceRequestStatus;
  channel: string;
  officialReference: string | null;
  closureReason: string | null;
  submittedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TimelineEntry {
  kind: 'STATUS' | 'NOTE' | 'CUSTOMER_MESSAGE';
  status: ServiceRequestStatus | null;
  note: string | null;
  at: string;
}

export interface RequestDetail extends RequestSummary {
  details: Record<string, unknown>;
  sensitive: Record<string, unknown>;
  product: { id: string; name: string } | null;
  price: { subtotalKobo: string; feeKobo: string; totalKobo: string } | null;
  order: { id: string; orderNumber: string; status: OrderStatus; totalKobo: string } | null;
  requirements: Array<{ category: string; label: string; hint: string; min: number }>;
  documents: RequestDocument[];
  timeline: TimelineEntry[];
  canEdit: boolean;
  canCancel: boolean;
}

export interface CatalogueType {
  type: string;
  title: string;
  summary: string;
  authority: string;
  disclaimer: string;
  typicalDuration: string;
  documents: Array<{ category: string; label: string; hint: string; min: number }>;
  available: boolean;
  options: Array<{
    productId: string;
    name: string;
    affidavitType: string | null;
    totalKobo: string;
    feeKobo: string;
  }>;
}

export interface UploadIntent {
  document: RequestDocument;
  upload: { url: string; method: 'PUT'; headers: Record<string, string> };
  expiresAt: string;
}

export interface PartnerAssignment {
  id: string;
  status: 'OFFERED' | 'ACCEPTED' | 'COMPLETED' | 'DECLINED' | 'REVOKED';
  feeKobo: string | null;
  notes: string | null;
  createdAt: string;
  request: RequestSummary;
}

export interface PartnerRequestView extends RequestSummary {
  offerOnly: boolean;
  assignment: { id: string; status: PartnerAssignment['status']; notes: string | null };
  customer?: { name: string };
  details?: Record<string, unknown>;
  sensitive?: Record<string, unknown>;
  documents?: RequestDocument[];
  timeline?: Array<TimelineEntry & { from: string | null; visibleToCustomer: boolean }>;
}
