import * as vscode from 'vscode';
import { existsSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { GithubAuth } from '../extensions/devloom-bootstrap/src/githubAuth';
import { GithubVault, Capability } from '../extensions/devloom-bootstrap/src/githubVault';
import { accountKey, AuthError, digest } from '../extensions/devloom-bootstrap/src/githubIdentity';
import {
  initial,
  fixtureIdentity,
  hostCases,
  synthetic,
  response,
  readbackCase,
} from './githubAuthHost';
interface Fixture {
  nonce: string;
  channel: string;
}
let service: GithubAuth | undefined;
export function activate(context: vscode.ExtensionContext) {
  const fixture = JSON.parse(
    readFileSync(join(context.extensionPath, 'fixture.json'), 'utf8'),
  ) as Fixture;
  if (!/^[a-f0-9]{32}$/.test(fixture.nonce)) throw new Error('Invalid auth fixture nonce');
  const lifetime = performance.now();
  const activation = randomUUID(),
    started = Date.now(),
    mainPid = Number(process.env.VSCODE_PID);
  if (!Number.isSafeInteger(mainPid) || mainPid < 2) throw new Error('Invalid fixture Main');
  const metadata = {
    nonce: fixture.nonce,
    activation,
    started,
    mainPid,
    extensionHostPid: process.pid,
    appName: vscode.env.appName,
  };
  const publish = (name: string, value: object) =>
    writeFileSync(join(fixture.channel, name), JSON.stringify({ ...metadata, ...value }), {
      flag: 'wx',
      mode: 0o600,
    });
  let now = Date.now();
  const capability = async () =>
    vscode.commands.executeCommand<Capability>('_devloom.authStorageCapability');
  const vault = new GithubVault(context.secrets, capability);
  const auth = new GithubAuth(
    vault,
    async () => response(fixture.nonce),
    () => now,
  );
  service = auth;
  context.subscriptions.push(
    vscode.commands.registerCommand('devloomAuthFixture.runHost', async () => {
      await auth.close();
      return hostCases(context, fixture.nonce);
    }),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand('devloomAuthFixture.runReadback', async () => {
      await auth.close();
      return readbackCase(context, fixture.nonce);
    }),
  );
  publish(`activation-${activation}.json`, {});
  const processed = new Set<string>();
  let running = false;
  const observe = async (action: string) => {
    const native = await capability();
    const rootHash = digest(native!.globalStorageHome);
    if (action === 'capability')
      return {
        type: native!.type,
        provider: native!.provider,
        rootHash,
        diagnostic: await auth.diagnose(),
      };
    if (action === 'denied') {
      let refused = false;
      try {
        await auth.importCredentials(initial(fixture.nonce, now));
      } catch (error) {
        refused = error instanceof AuthError && error.code === 'storage-unavailable';
      }
      if (!refused || native!.type !== 'in-memory') throw new Error('Storage denial failed');
      return { type: native!.type, refused };
    }
    if (action === 'seed') {
      await auth.importCredentials(initial(fixture.nonce, now));
      return { seeded: true, rootHash };
    }
    if (action === 'restore') {
      const value = await auth.access(fixtureIdentity);
      if (value !== synthetic(fixture.nonce, 'access')) throw new Error('Restore mismatch');
      return { restored: true, rootHash };
    }
    if (action === 'rotate') {
      now += 70000;
      const value = await auth.access(fixtureIdentity);
      if (value !== synthetic(fixture.nonce, 'rotated-access')) throw new Error('Rotate mismatch');
      return { rotated: true, rootHash };
    }
    if (action === 'rotated-restore') {
      const value = await auth.access(fixtureIdentity);
      if (value !== synthetic(fixture.nonce, 'rotated-access'))
        throw new Error('Rotated restore mismatch');
      return { rotatedRestored: true, rootHash };
    }
    if (action === 'rollback') {
      await context.secrets.store(
        accountKey(fixtureIdentity),
        JSON.stringify(initial(fixture.nonce, now)),
      );
      let refused = false;
      try {
        await auth.access(fixtureIdentity);
      } catch (error) {
        refused = error instanceof AuthError;
      }
      if (!refused) throw new Error('Rollback refusal failed');
      return { rollbackRefused: true, rootHash };
    }
    if (action === 'follower') {
      let refusals = 0;
      for (const call of [
        () => auth.access(fixtureIdentity),
        () => auth.importCredentials(initial(fixture.nonce, now)),
        () => auth.logout(fixtureIdentity),
        () => auth.reportedUnauthorized(fixtureIdentity),
      ]) {
        try {
          await call();
        } catch (error) {
          if (error instanceof AuthError && error.code === 'auth-owned-elsewhere') refusals++;
        }
      }
      if (refusals !== 4) throw new Error('Follower refusal failed');
      return { refusals, rootHash };
    }
    if (action === 'quit' || action === 'close') {
      await auth.close();
      return { closed: true };
    }
    throw new Error('Unknown fixture action');
  };
  const timer = setInterval(() => {
    if (running || performance.now() - lifetime > 240000) return;
    const path = join(fixture.channel, 'request.json');
    if (!existsSync(path) || statSync(path).size > 4096) return;
    let request: { nonce: string; activation: string; stage: string; action: string };
    try {
      request = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      return;
    }
    if (
      request.nonce !== fixture.nonce ||
      request.activation !== activation ||
      !/^[a-z0-9-]{1,64}$/.test(request.stage) ||
      processed.has(request.stage)
    )
      return;
    processed.add(request.stage);
    running = true;
    void observe(request.action)
      .then(
        (value) => {
          publish(`result-${request.stage}.json`, {
            status: 'pass',
            action: request.action,
            ...value,
          });
          if (request.action === 'quit' || request.action === 'close')
            setTimeout(() => {
              void vscode.commands.executeCommand(
                request.action === 'quit'
                  ? 'workbench.action.quit'
                  : 'workbench.action.closeWindow',
              );
            }, 100);
        },
        (error) =>
          publish(`result-${request.stage}.json`, {
            status: 'fail',
            code: error instanceof AuthError ? error.code : 'fixture-failed',
          }),
      )
      .finally(() => {
        running = false;
      });
  }, 75);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
}
export async function deactivate() {
  await service?.close();
  service = undefined;
}
