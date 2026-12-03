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
