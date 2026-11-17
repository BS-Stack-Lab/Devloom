import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  stopOwned,
  verifyOwned,
  leakScan,
  waitFor,
  writePrivate,
} from '../scripts/githubAuthSession.mjs';
test('owned fixture identity and exclusive private evidence preserve unknown sentinel', async () => {
  const root = mkdtempSync('/private/tmp/da-runner-');
  const sentinel = join(root, 'unknown');
  mkdirSync(sentinel);
  writeFileSync(join(sentinel, 'keep'), 'unchanged');
  try {
    writePrivate(join(root, '.owner'), { nonce: 'owned' });
    verifyOwned(root, 'owned');
    assert.throws(() => verifyOwned(root, 'other'));
    assert.equal(statSync(join(root, '.owner')).mode & 0o777, 0o600);
    assert.throws(() => writePrivate(join(root, '.owner'), {}));
    assert.equal(readFileSync(join(sentinel, 'keep'), 'utf8'), 'unchanged');
    await assert.rejects(
      waitFor('deadline', () => false, performance.now() + 20),
      /deadline/,
    );
  } finally {
    rmSync(root, { recursive: true });
  }
});
test('leak scan checks bytes and never echoes synthetic canary in errors', () => {
  const root = mkdtempSync('/private/tmp/da-scan-');
  try {
    writeFileSync(join(root, 'log'), 'memory-canary-phrase');
    assert.throws(
      () => leakScan(root, ['memory-canary-phrase']),
      (error) => error.message === 'Secret leak detected',
    );
    assert.doesNotThrow(() => leakScan(root, ['absent-memory-canary']));
  } finally {
    rmSync(root, { recursive: true });
  }
});

test('owned launcher timeout terminates only its captured group; ambiguous routing preserves it', async () => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const root = mkdtempSync('/private/tmp/da-timeout-');
  const child = spawn(
    process.execPath,
    [
      '-e',
      "process.stdout.write('ready');setInterval(()=>{},1000)",
      '--',
      `--user-data-dir=${root}`,
    ],
    { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  let closed = false;
  child.once('close', () => {
    closed = true;
  });
  try {
    await Promise.race([
      once(child.stdout, 'data'),
      once(child, 'exit').then(() => {
        throw new Error('Owned launcher exited before ready');
      }),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Owned launcher handshake deadline')), 3000),
      ),
    ]);
    const host = {
      child,
      get closed() {
        return closed;
      },
      mains: new Set([child.pid]),
      profile: { userData: `${root}/wrong` },
    };
    await assert.rejects(stopOwned([host]), /Ambiguous owned process/);
    assert.equal(closed, false);
    host.profile.userData = root;
    const stopped = await stopOwned([host]);
    assert.equal(stopped.forced, true);
    assert.equal(stopped.exited, true);
  } finally {
    if (!closed) {
      const exit = once(child, 'close');
      child.kill('SIGKILL');
      await exit;
    }
    rmSync(root, { recursive: true });
  }
});
