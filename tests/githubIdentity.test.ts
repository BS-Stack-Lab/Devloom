import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  accountKey,
  ActiveRecord,
  identity,
  parseRecord,
  rotated,
  usable,
  refreshable,
  AuthError,
} from '../extensions/devloom-bootstrap/src/githubIdentity';
const who = identity({ host: 'GitHub.com', clientId: 'public123', accountId: '123' });
const record: ActiveRecord = {
  schema: 1,
  state: 'active',
  identity: who,
  revision: 1,
  provenance: 'device-flow',
  accessToken: 'syntheticAccess',
  refreshToken: 'syntheticRefresh',
  issuedAt: 100000,
  accessExpiresAt: 200000,
  refreshExpiresAt: 500000,
  tokenType: 'bearer',
  scopes: ['repo', 'user'],
};
test('host/client/immutable account key separation and hostile identities', () => {
  assert.equal(who.host, 'github.com');
  assert.notEqual(accountKey(who), accountKey({ ...who, clientId: 'other' }));
  assert.notEqual(accountKey(who), accountKey({ ...who, accountId: '124' }));
  for (const host of [
    'github.com/',
    ' github.com',
    'https://github.com',
    'github.com:443',
    'github.com@evil.test',
    'gıthub.com',
    'github.com\n',
  ])
    assert.throws(() => identity({ ...who, host }), AuthError);
  for (const accountId of ['0', '01', '-1', '1e2', 'octocat', '1'.repeat(21)])
    assert.throws(() => identity({ ...who, accountId }), AuthError);
  for (const clientId of ['', 'a\nb', 'a'.repeat(129), 'a b', 'é'])
    assert.throws(() => identity({ ...who, clientId }), AuthError);
});
test('record contract rejects extra fields, oversized secrets, partial expiry and mutated identity', () => {
  assert.deepEqual(parseRecord(JSON.stringify(record), who), record);
  const invalid = [
    { ...record, extra: true },
    { ...record, schema: 2 },
    { ...record, accessToken: 'a b' },
    { ...record, accessToken: 'x'.repeat(8193) },
    { ...record, refreshExpiresAt: null },
    { ...record, refreshToken: null },
    { ...record, revision: 1.5 },
    { ...record, issuedAt: -1 },
    { ...record, accessExpiresAt: 99999 },
    { ...record, accessExpiresAt: Number.MAX_SAFE_INTEGER },
    { ...record, tokenType: 'Bearer' },
    { ...record, scopes: ['user', 'repo'] },
    { ...record, scopes: ['repo', 'repo'] },
    { ...record, identity: { ...who, accountId: '456' } },
  ];
  for (const item of invalid)
    assert.throws(() => parseRecord(JSON.stringify(item), who), AuthError);
  for (const raw of ['{', 'null', '[]', 'x'.repeat(32769)])
    assert.throws(() => parseRecord(raw, who), AuthError);
});
test('exact skew, refresh expiry, nonexpiring access and clock rollback boundaries', () => {
  assert.equal(usable(record, 139999), true);
  assert.equal(usable(record, 140000), false);
  assert.throws(() => usable(record, 39999), AuthError);
  assert.equal(refreshable(record, 499999), record.refreshToken);
  assert.throws(() => refreshable(record, 500000), AuthError);
  const permanent = {
    ...record,
    accessExpiresAt: null,
    refreshToken: null,
    refreshExpiresAt: null,
  };
  assert.equal(usable(permanent, 999999), true);
  assert.throws(() => refreshable(permanent, 999999), AuthError);
});
test('rotation requires a complete pair, bounded durations, unchanged scopes and strict fields', () => {
  const response = {
    access_token: 'newAccess',
    refresh_token: 'newRefresh',
    expires_in: 3600,
    refresh_token_expires_in: 86400,
    token_type: 'bearer',
    scope: 'user,repo',
  };
  const next = rotated(response, record, 200000);
  assert.equal(next.accessExpiresAt, 3800000);
  assert.equal(next.revision, 2);
  assert.equal(next.refreshToken, 'newRefresh');
  for (const invalid of [
    { ...response, refresh_token: undefined },
    { ...response, expires_in: 0 },
    { ...response, refresh_token_expires_in: 1e12 },
    { ...response, scope: 'repo admin' },
    { ...response, token_type: 'Bearer' },
    { ...response, error_description: 'untrusted' },
  ])
    assert.throws(() => rotated(invalid, record, 200000), AuthError);
  assert.throws(() => rotated(response, record, Number.MAX_SAFE_INTEGER - 1), AuthError);
});
