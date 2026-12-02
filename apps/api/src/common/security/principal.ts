export interface Principal {
  userId: string;
  sessionId: string;
  sessionFamilyId: string;
  roles: string[];
  permissions: ReadonlySet<string>;
  isStaff: boolean;
  mfaVerified: boolean;
  mustChangePassword: boolean;
  stepUpAt: Date | null;
  /** How the access token was presented; cookie-authenticated mutations require a CSRF token. */
  authMethod: 'bearer' | 'cookie';
}

export type AuthenticatedRequest = import('express').Request & { principal?: Principal };
