import { test } from 'node:test';
import https from 'node:https';
import assert from 'node:assert/strict';
import { promises as fs, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GithubAuth } from '../extensions/devloom-bootstrap/src/githubAuth';
import { GithubVault, SecretStore } from '../extensions/devloom-bootstrap/src/githubVault';
import {
  accountKey,
  ActiveRecord,
  AuthError,
  identity,
} from '../extensions/devloom-bootstrap/src/githubIdentity';
import { RefreshTransport } from '../extensions/devloom-bootstrap/src/githubRefresh';
const who = identity({ host: 'github.com', clientId: 'public', accountId: '12' });
const credentials = (account = who): ActiveRecord => ({
  schema: 1,
  state: 'active',
  identity: account,
  revision: 1,
  provenance: 'device-flow',
  accessToken: 'memoryOnlyAccess',
  refreshToken: 'memoryOnlyRefresh',
  issuedAt: 100000,
  accessExpiresAt: 200000,
  refreshExpiresAt: 500000,
  tokenType: 'bearer',
  scopes: ['repo'],
});
const response = {
  access_token: 'rotatedMemoryAccess',
  refresh_token: 'rotatedMemoryRefresh',
  expires_in: 3600,
  refresh_token_expires_in: 86400,
  token_type: 'bearer',
  scope: 'repo',
};
async function setup(transport: RefreshTransport) {
  const root = await fs.mkdtemp('/private/tmp/da-auth-');
  await fs.chmod(root, 0o700);
  const values = new Map<string, string>();
  let clock = 100000,
    writes = 0;
  const listeners = new Set<(event: { key: string }) => void>();
  const secrets: SecretStore = {
    async get(key) {
      return values.get(key);
    },
    async store(key, value) {
      writes++;
      values.set(key, value);
      listeners.forEach((fn) => fn({ key }));
    },
    async delete(key) {
      values.delete(key);
      listeners.forEach((fn) => fn({ key }));
    },
    onDidChange(fn) {
      listeners.add(fn);
      return {
        dispose() {
          listeners.delete(fn);
        },
      };
    },
  };
  const capability = async () => ({
    schema: 1,
    contract: 1,
    type: 'persisted',
    encryption: true,
    provider: 'keychain_access',
    platform: 'darwin',
    globalStorageHome: root,
  });
  const vault = new GithubVault(secrets, capability);
  const auth = new GithubAuth(vault, transport, () => clock);
  return {
    auth,
    capability,
    values,
    root,
    secrets,
    writes: () => writes,
    time: (now: number) => {
      clock = now;
    },
    cleanup: async () => {
      await auth.close();
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}
function held() {
  let resolve!: (value: unknown) => void, entered!: () => void;
  const started = new Promise<void>((done) => {
    entered = done;
  });
  const promise = new Promise<unknown>((done) => {
    resolve = done;
  });
  let calls = 0;
  const transport: RefreshTransport = async () => {
    calls++;
    entered();
    return promise;
  };
  return {
    transport,
    started,
    resolve: (value: unknown = response) => resolve(value),
    calls: () => calls,
  };
}
test('refresh is single flight and success follows complete pair verified persistence', async () => {
  const h = held(),
    f = await setup(h.transport);
  try {
    await f.auth.importCredentials(credentials());
    f.time(150000);
    const first = f.auth.access(who),
      second = f.auth.access(who);
    await h.started;
    const journal = JSON.parse(
      await fs.readFile(join(f.root, 'devloom-auth-v1/state.json'), 'utf8'),
    );
    assert.equal(journal[accountKey(who)].state, 'pending-refresh');
    assert.equal(h.calls(), 1);
    h.resolve();
    assert.deepEqual(await Promise.all([first, second]), [
      response.access_token,
      response.access_token,
    ]);
    const saved = JSON.parse(f.values.get(accountKey(who))!);
    assert.equal(saved.refreshToken, response.refresh_token);
    assert.equal(saved.accessToken, response.access_token);
    assert.equal(f.writes(), 2);
    assert.equal(await f.auth.access(who), response.access_token);
    assert.equal(h.calls(), 1);
  } finally {
    await f.cleanup();
  }
});
test('one cancelled consumer does not abort another; every consumer settles once', async () => {
  const h = held(),
    f = await setup(h.transport);
  try {
    await f.auth.importCredentials(credentials());
    f.time(150000);
    const abort = new AbortController();
    const a = f.auth.access(who, abort.signal);
    const rejected = assert.rejects(a, { code: 'cancelled' });
    const b = f.auth.access(who);
    await h.started;
    abort.abort();
    await rejected;
    h.resolve();
    assert.equal(await b, response.access_token);
    assert.equal(h.calls(), 1);
  } finally {
    await f.cleanup();
  }
});
test('all cancelled after dispatch makes rotation unusable and cannot replay', async () => {
  const h = held(),
    f = await setup(h.transport);
  try {
    await f.auth.importCredentials(credentials());
    f.time(150000);
    const abort = new AbortController();
    const pending = assert.rejects(f.auth.access(who, abort.signal), AuthError);
    await h.started;
    abort.abort();
    await pending;
    h.resolve();
    await new Promise((done) => setImmediate(done));
    await assert.rejects(f.auth.access(who), AuthError);
    assert.equal(h.calls(), 1);
  } finally {
    await f.cleanup();
  }
});
for (const action of ['logout', 'reportedUnauthorized', 'switch'] as const)
  test(`${action} fences a late response without resurrection or cross-account credentials`, async () => {
    const h = held(),
      f = await setup(h.transport);
    try {
      await f.auth.importCredentials(credentials());
      f.auth.selectAccount(who);
      f.time(150000);
      const pending = assert.rejects(f.auth.access(who), AuthError);
      await h.started;
      if (action === 'switch') f.auth.selectAccount({ ...who, accountId: '13' });
      else await f.auth[action](who);
      h.resolve();
      await pending;
      await assert.rejects(f.auth.access(who), AuthError);
      assert.equal(h.calls(), 1);
      if (action === 'logout') {
        assert.equal(f.values.has(accountKey(who)), false);
        const journal = JSON.parse(
          await fs.readFile(join(f.root, 'devloom-auth-v1/state.json'), 'utf8'),
        );
        assert.equal(journal[accountKey(who)].state, 'signed-out');
      }
      await assert.rejects(f.auth.access({ ...who, accountId: '13' }), AuthError);
      if (action === 'switch') {
        const accountB = { ...who, accountId: '13' };
        await f.auth.importCredentials({
          ...credentials(accountB),
          issuedAt: 150000,
          accessExpiresAt: 300000,
          accessToken: 'accountBMemoryAccess',
          refreshToken: 'accountBMemoryRefresh',
        });
        assert.equal(await f.auth.access(accountB), 'accountBMemoryAccess');
      }
    } finally {
      await f.cleanup();
    }
  });
for (const failure of [
  'disconnect',
  'bad_refresh_token',
  'missing-pair',
  'scope-change',
  'bad-type',
  'oversized',
] as const)
  test(`ambiguous ${failure} never restores or retries old refresh token`, async () => {
    let calls = 0;
    const f = await setup(async () => {
      calls++;
      if (failure === 'disconnect') throw new Error('untrustedRawTokenLikeMessage');
      if (failure === 'bad_refresh_token')
        return { error: 'bad_refresh_token', error_description: 'untrustedDescription' };
      if (failure === 'missing-pair') return { ...response, refresh_token: undefined };
      if (failure === 'scope-change') return { ...response, scope: 'admin' };
      if (failure === 'bad-type') return { ...response, token_type: 'Basic' };
      return { ...response, access_token: 'x'.repeat(32769) };
    });
    try {
      await f.auth.importCredentials(credentials());
      f.time(150000);
      await assert.rejects(
        f.auth.access(who),
        (error: unknown) => error instanceof AuthError && !String(error).includes('untrusted'),
      );
      await assert.rejects(f.auth.access(who), AuthError);
      assert.equal(calls, 1);
      assert.equal(f.values.has(accountKey(who)), false);
    } finally {
      await f.cleanup();
    }
  });
test('failure before pending journal commit sends no refresh; secret readback failure publishes no success', async () => {
  let calls = 0;
  const f = await setup(async () => {
    calls++;
    return response;
  });
  try {
    await f.auth.importCredentials(credentials());
    f.time(150000);
    await fs.chmod(join(f.root, 'devloom-auth-v1'), 0o500);
    await assert.rejects(f.auth.access(who), AuthError);
    assert.equal(calls, 0);
    await fs.chmod(join(f.root, 'devloom-auth-v1'), 0o700);
  } finally {
    await f.cleanup();
  }
  const g = await setup(async () => response);
  try {
    await g.auth.importCredentials(credentials());
    g.time(150000);
    g.secrets.store = async () => {};
    await assert.rejects(g.auth.access(who), AuthError);
    await assert.rejects(g.auth.access(who), AuthError);
  } finally {
    await g.cleanup();
  }
});
test('revocation, near expiry, clock rollback and inactive disposal never return old tokens', async () => {
  let calls = 0;
  const f = await setup(async () => {
    calls++;
    return response;
  });
  try {
    await f.auth.importCredentials(credentials());
    f.time(39999);
    await assert.rejects(f.auth.access(who), AuthError);
    assert.equal(calls, 0);
    f.time(500000);
    await assert.rejects(f.auth.access(who), AuthError);
    assert.equal(calls, 0);
    await f.auth.reportedUnauthorized(who);
    await assert.rejects(f.auth.access(who), AuthError);
    await f.auth.close();
    await assert.rejects(f.auth.access(who), { code: 'cancelled' });
  } finally {
    await f.cleanup();
  }
});
test('production transport fixes endpoint, TLS and body policy without endpoint/proxy environment switches', () => {
  const source = readFileSync('extensions/devloom-bootstrap/src/githubRefresh.ts', 'utf8');
  assert.match(source, /hostname: 'github.com'/);
  assert.match(source, /path: '\/login\/oauth\/access_token'/);
  assert.match(source, /rejectUnauthorized: true/);
  assert.match(source, /agent: false/);
  assert.match(source, /10000/);
  assert.match(source, /32768/);
  assert.doesNotMatch(
    source,
    /client_secret|process\.env|error_description|Location|setGlobalDispatcher/,
  );
});

test('HTTPS transport rejects redirects, size/content failures and cancellation without real network', async () => {
  const { EventEmitter } = await import('node:events');
  const { githubRefresh } = await import('../extensions/devloom-bootstrap/src/githubRefresh.js');
  let options: Record<string, unknown> = {},
    body = '',
    mode = 'success',
    dispatches = 0;
  const fakeRequest = ((input: Record<string, unknown>, callback: (res: unknown) => void) => {
    dispatches++;
    options = input;
    const request = new EventEmitter() as import('node:events').EventEmitter & {
      end(data: string): void;
      destroy(): void;
    };
    request.destroy = () => {};
    request.end = (data) => {
      body = data;
      const res = new EventEmitter() as import('node:events').EventEmitter & {
        statusCode: number;
        headers: object;
        destroy(): void;
      };
      res.statusCode = mode === 'redirect' ? 302 : mode === 'server-error' ? 500 : 200;
      res.headers = { 'content-type': mode === 'content-type' ? 'text/plain' : 'application/json' };
      res.destroy = () => {};
      queueMicrotask(() => {
        callback(res);
        if (mode === 'hold') return;
        res.emit(
          'data',
          Buffer.from(
            mode === 'oversized'
              ? 'x'.repeat(32769)
              : mode === 'json'
                ? '{'
                : JSON.stringify(response),
          ),
        );
        res.emit('end');
      });
    };
    return request;
  }) as unknown as typeof https.request;
  const original = https.request;
  https.request = fakeRequest;
  try {
    assert.ok(await githubRefresh(who, credentials().refreshToken!, new AbortController().signal));
    assert.equal(options.hostname, 'github.com');
    assert.equal(options.path, '/login/oauth/access_token');
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.agent, false);
    const fields = new URLSearchParams(body);
    assert.deepEqual([...fields.keys()].sort(), ['client_id', 'grant_type', 'refresh_token']);
    assert.equal(fields.get('grant_type'), 'refresh_token');
    for (mode of ['redirect', 'server-error', 'content-type', 'oversized', 'json'])
      await assert.rejects(
        githubRefresh(who, credentials().refreshToken!, new AbortController().signal),
        AuthError,
      );
    mode = 'hold';
    const cancel = new AbortController();
    const aborted = assert.rejects(
      githubRefresh(who, credentials().refreshToken!, cancel.signal),
      AuthError,
    );
    cancel.abort();
    await aborted;
    assert.equal(dispatches, 7);
  } finally {
    https.request = original;
  }
});

test('selected B refuses fresh A access and late A import before writes or fencing', async () => {
  const f = await setup(async () => response);
  try {
    await f.auth.importCredentials(credentials());
    f.auth.selectAccount(who);
    f.auth.selectAccount({ ...who, accountId: '13' });
    const generations = f.auth as unknown as { generations: Map<string, number> };
    const generation = generations.generations.get(accountKey(who));
    const writes = f.writes(),
      prior = f.values.get(accountKey(who));
    await assert.rejects(f.auth.access(who), { code: 'cancelled' });
    await assert.rejects(f.auth.importCredentials(credentials()), { code: 'cancelled' });
    assert.equal(generations.generations.get(accountKey(who)), generation);
    assert.equal(f.writes(), writes);
    assert.ok(f.values.get(accountKey(who)) === prior);
  } finally {
    await f.cleanup();
  }
});
test('mismatched import is refused independently before touching persisted A', async () => {
  const f = await setup(async () => response);
  try {
    await f.auth.importCredentials(credentials());
    f.auth.selectAccount({ ...who, accountId: '13' });
    const generations = f.auth as unknown as { generations: Map<string, number> };
    const generation = generations.generations.get(accountKey(who));
    const writes = f.writes(),
      prior = f.values.get(accountKey(who));
    await assert.rejects(f.auth.importCredentials(credentials()), { code: 'cancelled' });
    assert.equal(generations.generations.get(accountKey(who)), generation);
    assert.equal(f.writes(), writes);
    assert.ok(f.values.get(accountKey(who)) === prior);
  } finally {
    await f.cleanup();
  }
});
for (const returnA of [false, true])
  test(`selection while unselected import is queued prevents its commit, return A=${returnA}`, async () => {
    const f = await setup(async () => response);
    let release!: () => void;
    try {
      (f.auth as unknown as { queue: Promise<unknown> }).queue = new Promise<void>((done) => {
        release = done;
      });
      const pending = assert.rejects(f.auth.importCredentials(credentials()), {
        code: 'cancelled',
      });
      f.auth.selectAccount({ ...who, accountId: '13' });
      if (returnA) f.auth.selectAccount(who);
      release();
      await pending;
      assert.equal(f.writes(), 0);
    } finally {
      release();
      await f.cleanup();
    }
  });
for (const source of ['cached', 'refreshed', 'import'] as const)
  for (const action of ['switch', 'logout'] as const)
    test(`${source} result does not publish after a post-result microtask ${action}`, async () => {
      const f = await setup(async () => response);
      let revocation: Promise<void> | undefined;
      try {
        await f.auth.importCredentials(credentials());
        f.auth.selectAccount(who);
        if (source === 'refreshed') f.time(150000);
        const boundary = source === 'import' ? 'serial' : 'run';
        const internals = f.auth as unknown as Record<
          'run' | 'serial',
          (...args: unknown[]) => Promise<unknown>
        >;
        const original = internals[boundary].bind(f.auth);
        internals[boundary] = (...args) =>
          original(...args).then((value) => {
            internals[boundary] = original;
            queueMicrotask(() => {
              if (action === 'switch') f.auth.selectAccount({ ...who, accountId: '13' });
              else {
                revocation = f.auth.logout(who);
                revocation.catch(() => {});
              }
            });
            return value;
          });
        await assert.rejects(
          source === 'import' ? f.auth.importCredentials(credentials()) : f.auth.access(who),
          { code: 'cancelled' },
        );
        await revocation;
      } finally {
        await revocation;
        await f.cleanup();
      }
    });
for (const initiallySelected of [false, true])
  test(`A to B to A never republishes prior generation, initially selected=${initiallySelected}`, async () => {
    const h = held(),
      f = await setup(h.transport);
    try {
      await f.auth.importCredentials(credentials());
      if (initiallySelected) f.auth.selectAccount(who);
      f.time(150000);
      const pending = assert.rejects(f.auth.access(who), AuthError);
      await h.started;
      f.auth.selectAccount({ ...who, accountId: '13' });
      f.auth.selectAccount(who);
      h.resolve();
      await pending;
      await assert.rejects(f.auth.access(who), AuthError);
      assert.equal(h.calls(), 1);
    } finally {
      await f.cleanup();
    }
  });

test('restored unselected service retains A generation through flight cleanup and B to A publication gap', async () => {
  const f = await setup(async () => response);
  let restored: GithubAuth | undefined;
  try {
    await f.auth.importCredentials(credentials());
    await f.auth.close();
    restored = new GithubAuth(
      new GithubVault(f.secrets, f.capability),
      async () => response,
      () => 100000,
    );
    const current = restored;
    const internals = current as unknown as { flights: Map<string, unknown> };
    const remove = internals.flights.delete.bind(internals.flights);
    let crossed = false;
    internals.flights.delete = (key) => {
      const removed = remove(key);
      queueMicrotask(() => {
        crossed = true;
        current.selectAccount({ ...who, accountId: '13' });
        current.selectAccount(who);
      });
      return removed;
    };
    await assert.rejects(current.access(who), { code: 'cancelled' });
    assert.equal(crossed, true);
  } finally {
    await restored?.close();
    await f.cleanup();
  }
});
