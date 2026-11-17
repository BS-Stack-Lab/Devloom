import * as vscode from 'vscode';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ActiveRecord,
  digest,
  identity,
  AuthError,
} from '../extensions/devloom-bootstrap/src/githubIdentity';
import { GithubAuth } from '../extensions/devloom-bootstrap/src/githubAuth';
import { GithubVault } from '../extensions/devloom-bootstrap/src/githubVault';
export const synthetic = (nonce: string, label: string) =>
  createHash('sha256').update(`devloom-auth-fixture:${nonce}:${label}`).digest('hex');
export const fixtureIdentity = identity({
  host: 'github.com',
  clientId: 'devloom-synthetic-public',
  accountId: '123456',
});
export function initial(nonce: string, now: number): ActiveRecord {
  return {
    schema: 1,
    state: 'active',
    identity: fixtureIdentity,
    revision: 1,
    provenance: 'device-flow',
    accessToken: synthetic(nonce, 'access'),
    refreshToken: synthetic(nonce, 'refresh'),
    issuedAt: now,
    accessExpiresAt: now + 120000,
    refreshExpiresAt: now + 86400000,
    tokenType: 'bearer',
    scopes: ['repo'],
  };
}
export function response(nonce: string) {
  return {
    access_token: synthetic(nonce, 'rotated-access'),
    refresh_token: synthetic(nonce, 'rotated-refresh'),
    expires_in: 3600,
    refresh_token_expires_in: 86400,
    token_type: 'bearer',
    scope: 'repo',
  };
}
export async function hostCases(
  context: vscode.ExtensionContext,
  nonce: string,
): Promise<string[]> {
  let now = Date.now(),
    calls = 0,
    release!: (value: unknown) => void,
    entered!: () => void;
  let started = Promise.resolve();
  const capability = async () => vscode.commands.executeCommand('_devloom.authStorageCapability');
  const observations: Record<string, string | number | boolean>[] = [];
  const own = new Map<string, { last?: string; prior?: string; seq: number }>();
  let sequence = 0;
  const observe = (stage: string, fields: Record<string, number | boolean> = {}) => {
    observations.push({ stage, sequence: ++sequence, at: performance.now(), ...fields });
    if (observations.length > 128) observations.shift();
  };
  const state = (key: string) => {
    const current = vault as unknown as {
      changeVersion: number;
      mutation?: Promise<void>;
      fence: boolean;
      identities: Map<string, string | undefined>;
    };
    return {
      epoch: current.changeVersion,
      mutation: !!current.mutation,
      fence: current.fence,
      expected: current.identities.get(key),
    };
  };
  const completedOwn = (key: string, last: string | undefined) => {
    const previous = own.get(key);
    if (previous || own.size < 128)
      own.set(key, { last, prior: previous?.last, seq: (previous?.seq ?? 0) + 1 });
  };
  const vault = new GithubVault(
    {
      get(key) {
        const before = state(key);
        observe('get-start', {
          epoch: before.epoch,
          mutation: before.mutation,
          fence: before.fence,
        });
        const pending = context.secrets.get(key);
        pending.then(
          (raw) => {
            const after = state(key),
              stored = own.get(key);
            observe('get-end', {
              epoch: after.epoch,
              mutation: after.mutation,
              fence: after.fence,
              epochChanged: before.epoch !== after.epoch,
              expectedDigestChangedDuringGet: before.expected !== after.expected,
              rawUndefined: raw === undefined,
              ownKnown: !!stored,
              ownSequence: stored?.seq ?? 0,
              rawMatchesLastCompletedStore: !!stored && raw === stored.last,
              rawMatchesPriorOwnValue: !!stored && raw === stored.prior,
              expectedMatchesLastCompletedStore:
                !!stored &&
                after.expected === (stored.last === undefined ? undefined : digest(stored.last)),
              rawMatchesExpected: (raw === undefined ? undefined : digest(raw)) === after.expected,
            });
          },
          () => observe('get-failed'),
        );
        return pending;
      },
      store(key, value) {
        observe('store-start', { ownSequence: own.get(key)?.seq ?? 0 });
        const pending = context.secrets.store(key, value);
        pending.then(
          () => {
            completedOwn(key, value);
            observe('store-complete', { ownSequence: own.get(key)?.seq ?? 0 });
          },
          () => observe('store-failed'),
        );
        return pending;
      },
      delete(key) {
        observe('delete-start', { ownSequence: own.get(key)?.seq ?? 0 });
        const pending = context.secrets.delete(key);
        pending.then(
          () => {
            completedOwn(key, undefined);
            observe('delete-complete', { ownSequence: own.get(key)?.seq ?? 0 });
          },
          () => observe('delete-failed'),
        );
        return pending;
      },
      onDidChange(listener) {
        return context.secrets.onDidChange((event) => {
          const current = state(event.key);
          observe('change', {
            epoch: current.epoch,
            mutation: current.mutation,
            fence: current.fence,
            ownSequence: own.get(event.key)?.seq ?? 0,
          });
          listener(event);
        });
      },
    },
    capability,
  );
  const auth = new GithubAuth(
    vault,
    async () => {
      calls++;
      entered();
      return new Promise((done) => {
        release = done;
      });
    },
    () => now,
  );
  const completed: string[] = [];
  let phase = 'secure-capability';
  let nativeMetadata: unknown;
  let diagnosticCode = '';
  const fixture = JSON.parse(readFileSync(join(context.extensionPath, 'fixture.json'), 'utf8')) as {
    channel: string;
  };
  const progress = (code: string) =>
    writeFileSync(
      join(fixture.channel, 'host-case-progress.json'),
      JSON.stringify({ completed, phase, code, diagnosticCode, nativeMetadata }),
      { mode: 0o600 },
    );
  const hold = () => {
    started = new Promise<void>((done) => {
      entered = done;
    });
  };
  const dispatched = (requests: Promise<unknown>[]) =>
    Promise.race([
      started,
      ...requests.map((request) =>
        request.then(() => {
          throw new Error('Request settled before dispatch');
        }),
      ),
    ]);
  try {
    nativeMetadata = await capability();
    const diagnostic = await auth.diagnose();
    diagnosticCode = diagnostic.code;
    progress(diagnostic.code);
    assert.equal(diagnostic.code, 'secure-storage-available');
    phase = 'own-update-consistency';
    for (let index = 0; index < 12; index++) {
      now += 1;
      await auth.importCredentials(initial(nonce, now));
      assert.ok((await auth.access(fixtureIdentity)) === synthetic(nonce, 'access'));
    }
    completed.push('native-own-update-event-consistency');
    phase = 'rotation';
    await auth.importCredentials(initial(nonce, now));
    now += 70000;
    hold();
    const a = auth.access(fixtureIdentity),
      b = auth.access(fixtureIdentity);
    await dispatched([a, b]);
    assert.equal(calls, 1);
    release(response(nonce));
    const pair = await Promise.all([a, b]);
    assert.ok(pair.every((value) => value === synthetic(nonce, 'rotated-access')));
    const saved = await vault.load(fixtureIdentity);
    assert.ok(
      saved.state === 'active' && saved.refreshToken === synthetic(nonce, 'rotated-refresh'),
    );
    completed.push('native-rotation-singleflight-complete-pair');
    phase = 'partial-cancel';
    await auth.importCredentials(initial(nonce, now));
    now += 70000;
    hold();
    const abort = new AbortController();
    const rawCancel = auth.access(fixtureIdentity, abort.signal);
    const cancelled = assert.rejects(rawCancel, AuthError),
      remaining = auth.access(fixtureIdentity);
    await dispatched([rawCancel, remaining]);
    abort.abort();
    await cancelled;
    release(response(nonce));
    assert.ok((await remaining) === synthetic(nonce, 'rotated-access'));
    completed.push('native-partial-cancel');
    phase = 'logout';
    await auth.importCredentials(initial(nonce, now));
    now += 70000;
    hold();
    const rawLogout = auth.access(fixtureIdentity);
    const pending = assert.rejects(rawLogout, AuthError);
    await dispatched([rawLogout]);
    await auth.logout(fixtureIdentity);
    release(response(nonce));
    await pending;
    await assert.rejects(auth.access(fixtureIdentity), { code: 'signed-out' });
    completed.push('native-logout-late-response-tombstone');
    phase = 'identity-revoke';
    await auth.importCredentials(initial(nonce, now));
    await assert.rejects(auth.access({ ...fixtureIdentity, accountId: '123457' }), AuthError);
    await assert.rejects(
      auth.access({ ...fixtureIdentity, clientId: 'another-public' }),
      AuthError,
    );
    const beforeSelection = JSON.stringify(await vault.load(fixtureIdentity));
    auth.selectAccount(fixtureIdentity);
    auth.selectAccount({ ...fixtureIdentity, accountId: '123457' });
    await assert.rejects(auth.access(fixtureIdentity), { code: 'cancelled' });
    await assert.rejects(auth.importCredentials(initial(nonce, now)), { code: 'cancelled' });
    assert.ok(JSON.stringify(await vault.load(fixtureIdentity)) === beforeSelection);
    auth.selectAccount(fixtureIdentity);
    completed.push('native-selected-account-refuses-stale-access-and-import');
    await auth.reportedUnauthorized(fixtureIdentity);
    await assert.rejects(auth.access(fixtureIdentity), AuthError);
    completed.push('native-identity-client-account-isolation-local-revoke');
    phase = 'all-cancel';
    await auth.importCredentials(initial(nonce, now));
    now += 70000;
    hold();
    const all = new AbortController(),
      rawAll = auth.access(fixtureIdentity, all.signal),
      lost = assert.rejects(rawAll, AuthError);
    await dispatched([rawAll]);
    all.abort();
    await lost;
    release(response(nonce));
    await assert.rejects(auth.access(fixtureIdentity), AuthError);
    completed.push('native-all-cancel-no-replay');
    await auth.logout(fixtureIdentity);
    await auth.close();
    phase = 'owner-loss-child';
    progress('running');
    const node = process.env.DEVLOOM_AUTH_NODE;
    if (!node) throw new Error('Missing owned node runtime');
    const childCode = `const {GithubVault}=require(process.argv[1]);const cap=JSON.parse(process.argv[2]);const vault=new GithubVault({get:async()=>undefined,store:async()=>{},delete:async()=>{},onDidChange:()=>({dispose(){}})},async()=>cap);vault.mark({host:'github.com',clientId:'devloom-synthetic-public',accountId:'123456'},'pending-refresh',1).then(()=>{process.stdout.write('ready');setInterval(()=>{},1000)});`;
    const child = spawn(
      node,
      [
        '-e',
        childCode,
        require.resolve('../extensions/devloom-bootstrap/src/githubVault'),
        JSON.stringify(nativeMetadata),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NODE_OPTIONS: '' } },
    );
    const follower = new GithubAuth(new GithubVault(context.secrets, capability), async () => {
      throw new Error('No dispatch');
    });
    let childExited = false;
    const exit = once(child, 'exit').then(() => {
      childExited = true;
    });
    let childError = '';
    child.stderr.on('data', (bytes: Buffer) => {
      if (childError.length < 8192) childError += bytes.toString();
    });
    let readyDeadline: NodeJS.Timeout;
    const readyTimeout = new Promise<never>((_, reject) => {
      readyDeadline = setTimeout(() => {
        child.kill('SIGTERM');
        reject(new Error('Owned child handshake deadline'));
      }, 5000);
    });
    try {
      const [ready] = await Promise.race([
        once(child.stdout, 'data'),
        exit.then(() => {
          throw new Error('Owned child exited before ready');
        }),
        readyTimeout,
      ]);
      if (String(ready) !== 'ready') throw new Error('Invalid owned child handshake');
      await assert.rejects(follower.access(fixtureIdentity), { code: 'auth-owned-elsewhere' });
      child.kill('SIGTERM');
      await exit;
      await assert.rejects(follower.access(fixtureIdentity), { code: 'auth-owned-elsewhere' });
      completed.push('native-parent-refuses-owned-child-pending-after-loss');
    } finally {
      clearTimeout(readyDeadline!);
      writeFileSync(
        join(fixture.channel, 'owner-child.json'),
        JSON.stringify({
          childPid: child.pid,
          exited: childExited,
          moduleMissing: childError.includes('Cannot find module'),
          code: child.exitCode,
          signal: child.signalCode,
          stderrPresent: childError.length > 0,
        }),
        { flag: 'wx', mode: 0o600 },
      );
      if (!childExited) {
        child.kill('SIGKILL');
        await exit;
      }
      await follower.close();
    }
    progress('pass');
    return completed;
  } catch (error) {
    while (Buffer.byteLength(JSON.stringify(observations)) > 60000) observations.shift();
    writeFileSync(
      join(fixture.channel, 'host-storage-observation.json'),
      JSON.stringify({ schema: 1, phase, observations }),
      { flag: 'wx', mode: 0o600 },
    );
    progress(error instanceof AuthError ? error.code : 'assertion-failed');
    throw new Error('Native fixture case failed');
  } finally {
    await auth.close();
  }
}
export async function readbackCase(context: vscode.ExtensionContext, nonce: string) {
  let now = Date.now(),
    drop = false;
  const adapter = {
    get: (key: string) => context.secrets.get(key),
    store: async (key: string, value: string) => {
      if (!drop) await context.secrets.store(key, value);
    },
    delete: (key: string) => context.secrets.delete(key),
    onDidChange: context.secrets.onDidChange,
  };
  const vault = new GithubVault(adapter, async () =>
    vscode.commands.executeCommand('_devloom.authStorageCapability'),
  );
  const auth = new GithubAuth(
    vault,
    async () => response(nonce),
    () => now,
  );
  try {
    await auth.importCredentials(initial(nonce, now));
    now += 70000;
    drop = true;
    await assert.rejects(auth.access(fixtureIdentity), { code: 'storage-unavailable' });
    await assert.rejects(auth.access(fixtureIdentity), { code: 'owner-lost' });
    return ['actual-native-secret-readback-injected-failure-refused'];
  } finally {
    await auth.close();
  }
}
export async function run(): Promise<void> {
  const parent = process.env.DEVLOOM_AUTH_CHANNEL;
  if (!parent) throw new Error('Missing owned auth test channel');
  const result: { status: string; completed?: unknown; code?: string } = { status: 'fail' };
  let phase = 'fixture-activation';
  try {
    const fixture = vscode.extensions.getExtension('devloom.github-auth-fixture');
    assert.ok(fixture);
    await fixture.activate();
    phase = 'host-cases';
    result.completed = await vscode.commands.executeCommand(
      process.env.DEVLOOM_AUTH_CASE === 'readback'
        ? 'devloomAuthFixture.runReadback'
        : 'devloomAuthFixture.runHost',
    );
    phase = 'bootstrap-diagnostic';
    const diagnostic = await vscode.commands.executeCommand<{ code: string }>(
      'devloom.diagnoseGithubTokenStorage',
    );
    assert.equal(diagnostic?.code, 'secure-storage-available');
    result.status = 'pass';
  } catch (error) {
    result.code = error instanceof AuthError ? error.code : `native-host-failed-${phase}`;
  }
  writeFileSync(join(parent, 'host-result.json'), JSON.stringify(result), {
    flag: 'wx',
    mode: 0o600,
  });
  if (result.status !== 'pass') throw new Error('Native auth host failed');
}
