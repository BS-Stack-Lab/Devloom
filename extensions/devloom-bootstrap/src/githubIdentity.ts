import { createHash } from 'node:crypto';
export type AuthCode =
  | 'storage-unavailable'
  | 'auth-owned-elsewhere'
  | 'reauth-required'
  | 'signed-out'
  | 'cancelled'
  | 'owner-lost';
const GUIDANCE: Record<AuthCode, string> = {
  'storage-unavailable': 'Secure storage unavailable. Use macOS Keychain and restart Devloom.',
  'auth-owned-elsewhere': 'Use the window owning GitHub authentication, or close it cleanly first.',
  'reauth-required': 'Authorize this GitHub account again. Refresh was not retried.',
  'signed-out': 'Authorize this GitHub account to continue.',
  cancelled: 'Authentication request cancelled.',
  'owner-lost':
    'Authentication ownership is uncertain. Inspect owned processes and storage before manual recovery.',
};
export class AuthError extends Error {
  constructor(readonly code: AuthCode) {
    super(GUIDANCE[code]);
    this.name = 'AuthError';
  }
}
export function fail(code: AuthCode = 'reauth-required'): never {
  throw new AuthError(code);
}
export function safeError(error: unknown): AuthError {
  return error instanceof AuthError ? error : new AuthError('storage-unavailable');
}
export interface Identity {
  host: 'github.com';
  clientId: string;
  accountId: string;
}
export function identity(value: unknown): Identity {
  const v = object(value);
  exact(v, ['host', 'clientId', 'accountId']);
  if (
    typeof v.host !== 'string' ||
    v.host.toLowerCase() !== 'github.com' ||
    typeof v.clientId !== 'string' ||
    !/^[A-Za-z0-9_.-]{1,128}$/.test(v.clientId) ||
    typeof v.accountId !== 'string' ||
    !/^[1-9][0-9]{0,19}$/.test(v.accountId)
  )
    fail();
  return { host: 'github.com', clientId: v.clientId, accountId: v.accountId };
}
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export function accountKey(value: Identity): string {
  const v = identity(value);
  return `devloom.github.v1:${digest(JSON.stringify([v.host, v.clientId, v.accountId]))}`;
}
export function object(value: unknown): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    fail();
  return value as Record<string, unknown>;
}
export function exact(value: Record<string, unknown>, keys: string[]) {
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key)))
    fail();
}
function integer(value: unknown, minimum = 1): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) fail();
  return value;
}
export function token(value: unknown): string {
  if (typeof value !== 'string' || !/^[\x21-\x7e]{1,8192}$/.test(value)) fail();
  return value;
}
export function scopes(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length > 64 ||
    value.some((v) => typeof v !== 'string' || !/^[a-zA-Z0-9_:.-]{1,128}$/.test(v))
  )
    fail();
  const result = [...new Set(value as string[])].sort();
  if (result.length !== value.length || JSON.stringify(result) !== JSON.stringify(value)) fail();
  return result;
}
export interface ActiveRecord {
  schema: 1;
  state: 'active';
  identity: Identity;
  revision: number;
  provenance: 'device-flow';
  accessToken: string;
  refreshToken: string | null;
  issuedAt: number;
  accessExpiresAt: number | null;
  refreshExpiresAt: number | null;
  tokenType: 'bearer';
  scopes: string[];
}
export interface InactiveRecord {
  schema: 1;
  state: 'reauth' | 'signed-out';
  identity: Identity;
  revision: number;
  reason: 'invalidated' | 'logout';
}
export type TokenRecord = ActiveRecord | InactiveRecord;
export function parseRecord(raw: string, expected: Identity): TokenRecord {
  try {
    if (Buffer.byteLength(raw) > 32768) fail();
    const v = object(JSON.parse(raw));
    const who = identity(v.identity);
    if (accountKey(who) !== accountKey(expected) || v.schema !== 1) fail();
    integer(v.revision);
    if (v.state === 'reauth' || v.state === 'signed-out') {
      exact(v, ['schema', 'state', 'identity', 'revision', 'reason']);
      if (v.reason !== (v.state === 'reauth' ? 'invalidated' : 'logout')) fail();
      return v as unknown as InactiveRecord;
    }
    exact(v, [
      'schema',
      'state',
      'identity',
      'revision',
      'provenance',
      'accessToken',
      'refreshToken',
      'issuedAt',
      'accessExpiresAt',
      'refreshExpiresAt',
      'tokenType',
      'scopes',
    ]);
    if (v.state !== 'active' || v.provenance !== 'device-flow' || v.tokenType !== 'bearer') fail();
    token(v.accessToken);
    scopes(v.scopes);
    const issued = integer(v.issuedAt, 0);
    if (
      v.accessExpiresAt !== null &&
      (integer(v.accessExpiresAt) <= issued ||
        (v.accessExpiresAt as number) - issued > 366 * 86400000)
    )
      fail();
    if (v.refreshToken === null) {
      if (v.refreshExpiresAt !== null) fail();
    } else {
      token(v.refreshToken);
      if (
        v.accessExpiresAt === null ||
        integer(v.refreshExpiresAt) <= issued ||
        (v.refreshExpiresAt as number) - issued > 366 * 86400000
      )
        fail();
    }
    return v as unknown as ActiveRecord;
  } catch {
    return fail();
  }
}
export function usable(record: ActiveRecord, now: number): boolean {
  integer(now, 0);
  if (now < record.issuedAt - 60000) fail();
  return record.accessExpiresAt === null || record.accessExpiresAt > now + 60000;
}
export function refreshable(record: ActiveRecord, now: number): string {
  usable(record, now);
  if (!record.refreshToken || record.refreshExpiresAt === null || record.refreshExpiresAt <= now)
    fail();
  return record.refreshToken;
}
export function rotated(value: unknown, old: ActiveRecord, now: number): ActiveRecord {
  const v = object(value);
  exact(v, [
    'access_token',
    'refresh_token',
    'expires_in',
    'refresh_token_expires_in',
    'token_type',
    'scope',
  ]);
  if (v.token_type !== 'bearer' || typeof v.scope !== 'string' || v.scope.length > 8192) fail();
  const normalized = [...new Set(v.scope.split(/[ ,]+/).filter(Boolean))].sort();
  if (JSON.stringify(scopes(normalized)) !== JSON.stringify(old.scopes)) fail();
  const expiry = (duration: unknown) => {
    const seconds = integer(duration);
    if (seconds > 366 * 86400 || !Number.isSafeInteger(now + seconds * 1000)) fail();
    return now + seconds * 1000;
  };
  const record: ActiveRecord = {
    ...old,
    revision: old.revision + 1,
    issuedAt: now,
    accessToken: token(v.access_token),
    refreshToken: token(v.refresh_token),
    accessExpiresAt: expiry(v.expires_in),
    refreshExpiresAt: expiry(v.refresh_token_expires_in),
  };
  return parseRecord(JSON.stringify(record), old.identity) as ActiveRecord;
}
