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

/** BR-100: at most this many submissions per hour for one email address, so the form cannot be used to flood someone else's mailbox. */
export const SUBMIT_PER_EMAIL_PER_HOUR = 3;

/** An activation link works for 7 days from the moment it is issued (approve, change plan, resend), never past the approval deadline. */
export const ACTIVATION_LINK_TTL_MS = 7 * DAY_MS;
/** An approved application that is still not activated this long after approval expires (APPROVAL_TIMEOUT). */
export const APPROVAL_TTL_MS = 30 * DAY_MS;
/** The reminder email goes out when the current link has at most this much time left. */
export const ACTIVATION_REMINDER_BEFORE_MS = 2 * DAY_MS;

/** Applicant-requested new activation link: per application (at most 1 per 10 minutes and 3 per day) and per IP (10 per hour). */
export const RESEND_MIN_INTERVAL_MS = 10 * 60_000;
export const RESEND_PER_APPLICATION_PER_DAY = 3;
export const RESEND_PER_IP_PER_HOUR = 10;
/** Staff cannot send another link within this time of the last one being issued (by the applicant or by staff). */
export const LINK_RENEWED_GUARD_MS = 2 * 60_000;

export type ExpiredReasonName = 'NEEDS_INFO_TIMEOUT' | 'APPROVAL_TIMEOUT';

/** Expiry of a link issued at `now`: 7 days, capped by the approval deadline when there is one (older rows have none). */
export function activationLinkExpiry(now: Date, approvalExpiresAt?: Date | null): Date {
  const full = now.getTime() + ACTIVATION_LINK_TTL_MS;
  return new Date(approvalExpiresAt ? Math.min(full, approvalExpiresAt.getTime()) : full);
}

export function approvalIsOver(approvalExpiresAt: Date | null | undefined, now = new Date()): boolean {
  return Boolean(approvalExpiresAt) && approvalExpiresAt!.getTime() <= now.getTime();
}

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
