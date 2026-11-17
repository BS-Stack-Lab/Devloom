import * as vscode from 'vscode';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ActiveRecord,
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
  const vault = new GithubVault(context.secrets, capability);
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
  try {
    nativeMetadata = await capability();
    const diagnostic = await auth.diagnose();
    diagnosticCode = diagnostic.code;
    progress(diagnostic.code);
    assert.equal(diagnostic.code, 'secure-storage-available');
    phase = 'rotation';
    await auth.importCredentials(initial(nonce, now));
    now += 70000;
    hold();
    const a = auth.access(fixtureIdentity),
      b = auth.access(fixtureIdentity);
    await started;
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
    const cancelled = assert.rejects(auth.access(fixtureIdentity, abort.signal), AuthError),
      remaining = auth.access(fixtureIdentity);
    await started;
    abort.abort();
    await cancelled;
    release(response(nonce));
    assert.ok((await remaining) === synthetic(nonce, 'rotated-access'));
    completed.push('native-partial-cancel');
    phase = 'logout';
    await auth.importCredentials(initial(nonce, now));
    now += 70000;
    hold();
    const pending = assert.rejects(auth.access(fixtureIdentity), AuthError);
    await started;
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
      lost = assert.rejects(auth.access(fixtureIdentity, all.signal), AuthError);
    await started;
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
