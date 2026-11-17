import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { GithubAuth } from '../extensions/devloom-bootstrap/src/githubAuth';
import { GithubVault, SecretStore } from '../extensions/devloom-bootstrap/src/githubVault';
import {
  accountKey,
  ActiveRecord,
  identity,
  AuthError,
} from '../extensions/devloom-bootstrap/src/githubIdentity';
const who = identity({ host: 'github.com', clientId: 'fixture', accountId: '123' });
const record: ActiveRecord = {
  schema: 1,
  state: 'active',
  identity: who,
  revision: 1,
  provenance: 'device-flow',
  accessToken: 'memoryCanaryAccess',
  refreshToken: 'memoryCanaryRefresh',
  issuedAt: 100000,
  accessExpiresAt: 200000,
  refreshExpiresAt: 500000,
  tokenType: 'bearer',
  scopes: [],
};
async function setup() {
  const root = await fs.mkdtemp('/private/tmp/da-vault-');
  await fs.chmod(root, 0o700);
  const values = new Map<string, string>();
  const listeners = new Set<(event: { key: string }) => void>();
  const secrets: SecretStore = {
    async get(key) {
      return values.get(key);
    },
    async store(key, value) {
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
  const vault = () => new GithubVault(secrets, capability);
  return {
    root,
    values,
    secrets,
    capability,
    vault,
    cleanup: () => fs.rm(root, { recursive: true, force: true }),
  };
}
test('secure capability is mandatory and diagnostics never claim ownership', async () => {
  const f = await setup();
  try {
    for (const patch of [
      { type: 'in-memory' },
      { type: 'unknown' },
      { provider: 'basic_text' },
      { encryption: false },
      { platform: 'linux' },
      { globalStorageHome: '/missing-owned-root' },
      { schema: 2 },
    ]) {
      const vault = new GithubVault(f.secrets, async () => ({
        ...(await f.capability()),
        ...patch,
      }));
      assert.equal((await vault.diagnose()).code, 'storage-unavailable');
      await assert.rejects(vault.verify(), { code: 'storage-unavailable' });
      await vault.close();
    }
    const vault = f.vault();
    assert.equal((await vault.diagnose()).code, 'secure-storage-available');
    assert.deepEqual(await fs.readdir(f.root), []);
    await vault.close();
  } finally {
    await f.cleanup();
  }
});
test('single pair readback binds journal, survives clean owner release, rejects rollback', async () => {
  const f = await setup();
  let vault = f.vault();
  try {
    await vault.mark(who, 'pending-refresh', 1);
    await vault.save(record, () => {});
    assert.deepEqual(await vault.load(who), record);
    const journal = await fs.readFile(join(f.root, 'devloom-auth-v1/state.json'), 'utf8');
    assert.ok(!journal.includes(record.accessToken) && !journal.includes(record.refreshToken!));
    assert.equal((await fs.stat(join(f.root, 'devloom-auth-v1/state.json'))).mode & 0o777, 0o600);
    await vault.close();
    vault = f.vault();
    assert.deepEqual(await vault.load(who), record);
    f.values.set(accountKey(who), JSON.stringify({ ...record, accessToken: 'rolledBack' }));
    await assert.rejects(vault.load(who), { code: 'reauth-required' });
  } finally {
    await vault.close();
    await f.cleanup();
  }
});
test('same application root refuses every follower operation; independent roots work', async () => {
  const a = await setup(),
    b = await setup();
  const owner = a.vault(),
    follower = a.vault(),
    independent = b.vault();
  try {
    await owner.verify();
    await independent.verify();
    for (const call of [
      () => follower.load(who),
      () => follower.mark(who, 'pending-refresh', 1),
      () => follower.save(record, () => {}),
      () => follower.remove(who, 'signed-out', 2),
    ])
      await assert.rejects(call(), { code: 'auth-owned-elsewhere' });
    await independent.mark(who, 'pending-refresh', 1);
    await independent.save(record, () => {});
  } finally {
    await Promise.all([owner.close(), follower.close(), independent.close()]);
    await a.cleanup();
    await b.cleanup();
  }
});
test('pending rotation and unknown stale owner are never replayed or reclaimed', async () => {
  const f = await setup();
  const owner = f.vault();
  try {
    await owner.mark(who, 'pending-refresh', 1);
    f.values.set(accountKey(who), JSON.stringify(record));
    await assert.rejects(owner.load(who), { code: 'reauth-required' });
    await owner.close();
    const follower = f.vault();
    await assert.rejects(follower.verify(), { code: 'auth-owned-elsewhere' });
    await follower.close();
    assert.ok((await fs.readdir(join(f.root, 'devloom-auth-v1'))).includes('owner'));
  } finally {
    await f.cleanup();
  }
});
test('symlinks, unsafe permissions, nonce replacement and readback failures fail closed', async () => {
  const f = await setup();
  const vault = f.vault();
  try {
    await fs.symlink(f.root, join(f.root, 'devloom-auth-v1'));
    await assert.rejects(vault.verify(), AuthError);
    await fs.unlink(join(f.root, 'devloom-auth-v1'));
    const owner = f.vault();
    await owner.verify();
    await fs.writeFile(join(f.root, 'devloom-auth-v1/owner/nonce'), 'replacement');
    await assert.rejects(owner.mark(who, 'pending-refresh', 1), { code: 'owner-lost' });
    await owner.close();
  } finally {
    await f.cleanup();
  }
  const g = await setup();
  const failed = new GithubVault({ ...g.secrets, async store() {} }, g.capability);
  try {
    await failed.mark(who, 'pending-refresh', 1);
    await assert.rejects(
      failed.save(record, () => {}),
      { code: 'storage-unavailable' },
    );
    await failed.close();
    assert.ok(await fs.stat(join(g.root, 'devloom-auth-v1/owner')));
  } finally {
    await g.cleanup();
  }
});
test('owned child loss preserves stale lock without PID or age reclamation', async () => {
  const f = await setup();
  const module = require.resolve('../extensions/devloom-bootstrap/src/githubVault');
  const code = `const { GithubVault }=require(process.argv[1]); const root=process.argv[2]; const vault=new GithubVault({get:async()=>undefined,store:async()=>{},delete:async()=>{},onDidChange:()=>({dispose(){}})},async()=>({schema:1,contract:1,type:'persisted',encryption:true,provider:'keychain_access',platform:'darwin',globalStorageHome:root}));vault.mark({host:'github.com',clientId:'fixture',accountId:'123'},'pending-refresh',1).then(()=>{process.stdout.write('ready');setInterval(()=>{},1000)});`;
  const child = spawn(process.execPath, ['-e', code, module, f.root], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    await once(child.stdout, 'data');
    const exit = once(child, 'exit');
    child.kill('SIGTERM');
    await exit;
    const next = f.vault();
    await assert.rejects(next.verify(), { code: 'auth-owned-elsewhere' });
    await next.close();
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit');
      child.kill('SIGKILL');
      await exit;
    }
    await f.cleanup();
  }
});

test('coalesced key-only own notifications validate current value; stable foreign values fence', async () => {
  const f = await setup();
  let listener!: (event: { key: string }) => void;
  const vault = new GithubVault(
    {
      ...f.secrets,
      onDidChange(fn) {
        listener = fn;
        return { dispose() {} };
      },
      async store(key, value) {
        f.values.set(key, value);
      },
      async delete(key) {
        f.values.delete(key);
      },
    },
    f.capability,
  );
  try {
    await vault.mark(who, 'pending-refresh', 1);
    await vault.save(record, () => {});
    const next = { ...record, revision: 2, accessToken: 'nextMemoryCanary' };
    await vault.mark(who, 'pending-refresh', 2);
    await vault.save(next, () => {});
    listener({ key: accountKey(who) });
    await new Promise((done) => setImmediate(done));
    await vault.verify();
    assert.equal((await vault.load(who)).revision, 2);
    f.values.set(accountKey(who), JSON.stringify(record));
    listener({ key: accountKey(who) });
    await new Promise((done) => setTimeout(done, 10));
    await assert.rejects(vault.verify(), { code: 'owner-lost' });
  } finally {
    await vault.close();
    await f.cleanup();
  }
});
for (const deletion of [false, true])
  test(`event get crossing ${deletion ? 'delete' : 'save'} retries the current epoch`, async () => {
    const f = await setup();
    let listener!: (event: { key: string }) => void;
    let pause = false,
      entered!: () => void,
      release!: (value: string) => void;
    const vault = new GithubVault(
      {
        ...f.secrets,
        onDidChange(fn) {
          listener = fn;
          return { dispose() {} };
        },
        async store(key, value) {
          f.values.set(key, value);
        },
        async delete(key) {
          f.values.delete(key);
        },
        async get(key) {
          if (pause) {
            pause = false;
            entered();
            return new Promise<string>((done) => {
              release = done;
            });
          }
          return f.values.get(key);
        },
      },
      f.capability,
    );
    try {
      await vault.mark(who, 'pending-refresh', 1);
      await vault.save(record, () => {});
      const started = new Promise<void>((done) => {
        entered = done;
      });
      pause = true;
      listener({ key: accountKey(who) });
      await started;
      if (deletion) await vault.remove(who, 'signed-out', 2);
      else {
        await vault.mark(who, 'pending-refresh', 2);
        await vault.save({ ...record, revision: 2, accessToken: 'nextMemoryCanary' }, () => {});
      }
      release(JSON.stringify(record));
      await new Promise((done) => setImmediate(done));
      await vault.verify();
      if (deletion) await assert.rejects(vault.load(who), { code: 'signed-out' });
      else assert.equal((await vault.load(who)).revision, 2);
    } finally {
      await vault.close();
      await f.cleanup();
    }
  });

test('event wait gap cannot read prior own value after a new mutation begins', async () => {
  const f = await setup();
  let listener!: (event: { key: string }) => void;
  let release!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  let pause = false,
    readDuringMutation = false;
  const prior = JSON.stringify(record);
  const vault = new GithubVault(
    {
      ...f.secrets,
      onDidChange(fn) {
        listener = fn;
        return { dispose() {} };
      },
      async store(key, value) {
        f.values.set(key, value);
      },
      async get(key) {
        const value = f.values.get(key);
        if (pause && value === prior) {
          pause = false;
          readDuringMutation = !!internals.mutation;
          await gate;
        }
        return value;
      },
    },
    f.capability,
  );
  const internals = vault as unknown as { mutation?: Promise<void>; events: Promise<void> };
  const auth = new GithubAuth(
    vault,
    async () => {
      throw new Error('Unexpected synthetic dispatch');
    },
    () => 100000,
  );
  let saving: Promise<void> | undefined;
  try {
    await auth.importCredentials(record);
    const next = { ...record, revision: 2, accessToken: 'nextMemoryCanary' };
    await vault.mark(who, 'pending-refresh', 2);
    pause = true;
    listener({ key: accountKey(who) });
    queueMicrotask(() => {
      saving = vault.save(next, () => {});
      saving.then(release, release);
    });
    await new Promise((done) => setImmediate(done));
    await saving;
    await internals.events;
    assert.equal(readDuringMutation, false);
    await vault.verify();
    assert.deepEqual(await vault.load(who), next);
  } finally {
    release();
    await saving;
    await auth.close();
    await f.cleanup();
  }
});
