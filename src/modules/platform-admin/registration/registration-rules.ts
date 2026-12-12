import { createHash, randomBytes } from 'node:crypto';

/** Version of the personal-data consent text the web shows (BR-95). Bump it when the text changes. */
export const CONSENT_VERSION = 'PDPD-2026-12-v1';

export const DOCUMENT_TYPES = ['BUSINESS_CERT', 'ID_FRONT', 'ID_BACK'] as const;
export type RegistrationDocumentTypeName = (typeof DOCUMENT_TYPES)[number];

export const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;
export const OPEN_STATUSES = ['PENDING', 'NEEDS_INFO', 'APPROVED'] as const;
export const FINAL_STATUSES = ['ACTIVATED', 'REJECTED', 'CANCELLED', 'EXPIRED'] as const;

export const HOUR_MS = 60 * 60_000;
export const DAY_MS = 24 * HOUR_MS;
export const NEEDS_INFO_TTL_MS = 7 * DAY_MS;
export const DOCUMENT_RETENTION_MS = 30 * DAY_MS;
export const SIGNED_LINK_TTL_SECONDS = 5 * 60;

export const OTP_TTL_MS = 10 * 60_000;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_RESEND_COOLDOWN_MS = 60_000;
export const OTP_MAX_PER_HOUR = 5;
export const TICKET_TTL_MS = 30 * 60_000;

/** Frontend route that shows the applicant tracking page; the email link is `<PUBLIC_WEB_URL>/registration/track?token=…`. */
export const TRACKING_PATH = '/registration/track';

/** Public path (under the API prefix) of the locally signed document download used when storage is not S3/R2. */
export const LOCAL_DOCUMENT_ROUTE = 'registration-documents/files';

export const APPROVAL_CHECKLIST_KEYS = [
  'mstActive',
  'businessNameMatches',
  'representativeMatchesId',
  'idCardValid',
  'noDuplicateConcern',
] as const;

export type BusinessTypeName = 'ENTERPRISE' | 'HOUSEHOLD';

export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** 256-bit URL-safe random token. */
export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Normalises a tax code (BR-95): spaces and hyphens are dropped, nothing else is allowed.
 * ENTERPRISE accepts 10 or 13 digits; HOUSEHOLD also accepts 12 (personal identification number).
 * `key` drops the 3-digit branch suffix of a 13-digit code so that 0312345678 and 0312345678-001 are the same taxpayer.
 */
export function normalizeTaxCode(raw: string, businessType: BusinessTypeName): { digits: string; key: string } | null {
  const compact = raw.replace(/[\s-]/g, '');
  if (!/^\d+$/.test(compact)) return null;
  const allowed = businessType === 'HOUSEHOLD' ? [10, 12, 13] : [10, 13];
  if (!allowed.includes(compact.length)) return null;
  return { digits: compact, key: compact.length === 13 ? compact.slice(0, 10) : compact };
}

/** Same key from a stored tax code of unknown history (legacy rows): null when it is not a usable code. */
export function taxCodeKeyFromStored(raw: string | null | undefined): string | null {
  const digits = (raw ?? '').replace(/\D/g, '');
  if (digits.length === 13) return digits.slice(0, 10);
  return digits.length === 10 || digits.length === 12 ? digits : null;
}

export function maskEmail(email: string): string {
  const [local = '', domain = ''] = email.split('@');
  return `${local.slice(0, 1)}***@${domain}`;
}

export function generateApplicationCode(): string {
  return `APP-${createHash('sha256').update(randomBytes(16)).digest('hex').slice(0, 16).toUpperCase()}`;
}

export function apiError(code: string, message: string, extra: Record<string, unknown> = {}) {
  return { code, message, ...extra };
}
