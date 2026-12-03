import type { ServiceRequestStatus } from '../../generated/prisma/client.js';

/** Who is acting on a service request. Resolved by the controllers from the authenticated user. */
export type Actor =
  | { kind: 'customer'; userId: string }
  | { kind: 'staff'; userId: string }
  | { kind: 'partner'; userId: string; partnerId: string };

export function actorType(actor: Actor): 'USER' | 'STAFF' {
  return actor.kind === 'staff' ? 'STAFF' : 'USER';
}

export const TERMINAL_STATUSES: readonly ServiceRequestStatus[] = [
  'COMPLETED',
  'REJECTED',
  'CANCELLED',
];

/** Customers can edit the form and their documents only in these states. */
export const CUSTOMER_EDITABLE: readonly ServiceRequestStatus[] = [
  'DRAFT',
  'AWAITING_CUSTOMER_INFO',
];

/** A partner works a request while it is in one of these states (with an accepted assignment). */
export const PARTNER_ACTIVE: readonly ServiceRequestStatus[] = [
  'IN_PROGRESS',
  'SUBMITTED_TO_AUTHORITY',
  'AWAITING_CUSTOMER_INFO',
];
