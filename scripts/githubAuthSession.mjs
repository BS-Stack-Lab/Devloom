import { buildLocalArtifact } from './localExtensionArtifact.mjs';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import {
  createWriteStream,
  mkdirSync,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
  renameSync,
} from 'node:fs';
import { join } from 'node:path';
export function writePrivate(path, value) {
  writeFileSync(path, `${JSON.stringify(value)}\n`, { flag: 'wx', mode: 0o600 });
}
export function verifyOwned(path, nonce) {
  const stat = lstatSync(path);
  assert.ok(
    stat.isDirectory() &&
      !stat.isSymbolicLink() &&
      stat.uid === process.getuid() &&
      !(stat.mode & 0o077),
  );
  const marker = lstatSync(join(path, '.owner'));
  assert.ok(
    marker.isFile() &&
      !marker.isSymbolicLink() &&
      marker.uid === process.getuid() &&
      !(marker.mode & 0o077) &&
      marker.size <= 4096,
  );
  assert.deepEqual(JSON.parse(readFileSync(join(path, '.owner'), 'utf8')), { nonce });
}
export function leakScan(path, canaries) {
  let count = 0,
    bytes = 0;
  const walk = (directory, depth = 0) => {
    if (depth > 32) throw new Error('Leak scan bound');
    for (const name of readdirSync(directory)) {
      if (++count > 50000) throw new Error('Leak scan bound');
      const target = join(directory, name),
        stat = lstatSync(target);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) walk(target, depth + 1);
      else if (stat.isFile()) {
        bytes += stat.size;
        if (stat.size > 64 * 1024 * 1024 || bytes > 512 * 1024 * 1024)
          throw new Error('Leak scan bound');
        const buffer = readFileSync(target);
        if (canaries.some((value) => buffer.includes(Buffer.from(value))))
          throw new Error('Secret leak detected');
      }
    }
  };
  walk(path);
  return { files: count, bytes, status: 'pass' };
}
export const delay = (ms) => new Promise((done) => setTimeout(done, ms));
export async function waitFor(label, inspect, deadline = performance.now() + 45000) {
  while (performance.now() < deadline) {
    const value = inspect();
    if (value) return value;
    await delay(75);
  }
  throw new Error(`Auth fixture deadline: ${label}`);
}
export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}
export function launch(root, upstream, profile, evidence, label, args = [], env = {}) {
  const raw = createWriteStream(join(evidence, `${label}.log`), { flags: 'wx', mode: 0o600 });
  const child = spawn(
    join(upstream, 'scripts/code.sh'),
    [
      `--user-data-dir=${profile.userData}`,
      `--extensions-dir=${profile.extensions}`,
      '--disable-telemetry',
      '--disable-updates',
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      ...[
        'GitHub.copilot-chat',
        'GitHub.copilot',
        'vscode.github-authentication',
        'vscode.microsoft-authentication',
      ].map((id) => `--disable-extension=${id}`),
      ...args,
    ],
    {
      cwd: upstream,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        DEVLOOM_APP_ROOT: root,
        VSCODE_DEV: '1',
        VSCODE_SKIP_PRELAUNCH: '1',
        ...env,
      },
    },
  );
  const host = { child, closed: false, profile, label, mains: new Set() };
  host.completion = new Promise((done) => {
    child.once('error', () => {
      host.failed = true;
    });
    child.once('close', (code, signal) => {
      host.exit = { code, signal };
      raw.end(() => {
        host.closed = true;
        done(host.exit);
      });
    });
  });
  child.stdout.pipe(raw, { end: false });
  child.stderr.pipe(raw, { end: false });
  return host;
}
export async function activation(profile, host, previous = new Set(), deadline) {
  const value = await waitFor(
    'activation',
    () => {
      if (host.failed || (host.closed && host.exit.code !== 0))
        throw new Error('Native launch failed');
      const name = readdirSync(profile.channel).find(
        (name) => name.startsWith('activation-') && !previous.has(name),
      );
      return name && JSON.parse(readFileSync(join(profile.channel, name), 'utf8'));
    },
    deadline,
  );
  assert.equal(value.nonce, profile.nonce);
  assert.ok(alive(value.mainPid));
  const row = execFileSync('/bin/ps', ['-p', String(value.mainPid), '-o', 'pid=,pgid=,comm='], {
    encoding: 'utf8',
  }).trim();
  assert.match(row, /Code - OSS/);
  if (host.mains.size === 0) assert.equal(Number(row.split(/\s+/)[1]), host.child.pid);
  host.mains.add(value.mainPid);
  return value;
}
export async function stage(profile, active, name, action, deadline) {
  const request = join(profile.channel, `request-${name}`);
  writePrivate(request, {
    nonce: profile.nonce,
    activation: active.activation,
    stage: name,
    action,
  });
  renameSync(request, join(profile.channel, 'request.json'));
  const result = await waitFor(
    name,
    () => {
      const path = join(profile.channel, `result-${name}.json`);
      return existsSync(path) && JSON.parse(readFileSync(path, 'utf8'));
    },
    deadline,
  );
  assert.equal(result.nonce, profile.nonce);
  assert.equal(result.activation, active.activation);
  assert.equal(result.status, 'pass', result.code);
  return result;
}
export async function quit(profile, active, host, name, deadline) {
  await stage(profile, active, name, 'quit', deadline);
  await waitFor('clean native quit', () => host.closed && !alive(active.mainPid), deadline);
  assert.deepEqual(host.exit, { code: 0, signal: null });
}
export async function stopOwned(hosts) {
  let forced = false;
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    for (const host of hosts.filter((value) => !value.closed)) {
      forced = true;
      const row = execFileSync(
        '/bin/ps',
        ['-p', String(host.child.pid), '-o', 'pid=,pgid=,args='],
        { encoding: 'utf8' },
      ).trim();
      const fields = row.split(/\s+/);
      if (
        Number(fields[0]) !== host.child.pid ||
        Number(fields[1]) !== host.child.pid ||
        !row.includes(`--user-data-dir=${host.profile.userData}`)
      )
        throw new Error('Ambiguous owned process');
      try {
        process.kill(-host.child.pid, signal);
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    await delay(1000);
  }
  return {
    forced,
    exited: hosts.every((host) => host.closed && [...host.mains].every((pid) => !alive(pid))),
  };
}
export function canonicalExternal(parent, root) {
  const external = realpathSync(parent),
    source = realpathSync(root);
  if (external === source || external.startsWith(`${source}/`))
    throw new Error('Evidence must be external');
  return external;
}

export const fixturePayload = (root, channel, nonce) => ({
  manifest: {
    name: 'github-auth-fixture',
    publisher: 'devloom',
    version: '1.0.0',
    engines: { vscode: '^1.146.0' },
    main: './tests/githubAuthFixture.js',
    activationEvents: ['onStartupFinished'],
  },
  files: Object.fromEntries([
    ...['githubAuthFixture', 'githubAuthHost'].map((name) => [
      `tests/${name}.js`,
      join(root, `dist/tests/${name}.js`),
    ]),
    ...['githubIdentity', 'githubVault', 'githubAuth', 'githubRefresh', 'githubJournal'].map(
      (name) => [
        `extensions/devloom-bootstrap/src/${name}.js`,
        join(root, `dist/extensions/devloom-bootstrap/src/${name}.js`),
      ],
    ),
  ]),
  data: { 'fixture.json': { nonce, channel } },
});

export async function developmentSession(config, role, inMemory = false) {
  const { root, temporary, evidence, nonce, start, stageDeadline, observed, result } = config;
  const path = join(temporary, role);
  mkdirSync(path, { mode: 0o700 });
  const userData = join(path, 'u'),
    extensions = join(path, 'e'),
    channel = join(evidence, role);
  for (const directory of [userData, extensions, channel, join(userData, 'User')])
    mkdirSync(directory, { mode: 0o700 });
  writePrivate(join(userData, 'User/settings.json'), {
    'telemetry.telemetryLevel': 'off',
    'security.workspace.trust.enabled': false,
    'workbench.startupEditor': 'none',
  });
  const artifact = buildLocalArtifact(root, fixturePayload(root, channel, nonce));
  const extracted = join(path, 'payload');
  mkdirSync(extracted, { mode: 0o700 });
  execFileSync('/usr/bin/unzip', ['-q', artifact.archive, '-d', extracted]);
  const profile = {
    userData,
    extensions,
    channel,
    nonce,
    ipc: ['main', 'shared'].map((type) => {
      const socket = join(userData, `1.14-${type}.sock`);
      return { socket, bytes: Buffer.byteLength(socket) };
    }),
  };
  const fixturePath = join(extracted, 'extension');
  const host = start(
    profile,
    role,
    [
      `--extensionDevelopmentPath=${fixturePath}`,
      ...(inMemory
        ? ['--use-inmemory-secretstorage']
        : [
            `--extensionDevelopmentPath=${join(root, 'extensions/devloom-bootstrap')}`,
            `--extensionTestsPath=${join(root, 'dist/tests/githubAuthHost.js')}`,
          ]),
    ],
    {
      DEVLOOM_AUTH_CHANNEL: channel,
      DEVLOOM_AUTH_CASE: role === 'readback' ? 'readback' : 'lifecycle',
    },
  );
  const active = await activation(profile, host, new Set(), stageDeadline());
  if (inMemory) {
    await observed(profile, active, 'denied', 'denied');
    await quit(profile, active, host, 'denied-quit', stageDeadline());
    result.completed.push('actual-native-inmemory-denied');
  } else {
    const value = await waitFor(
      'development host result',
      () => {
        const p = join(channel, 'host-result.json');
        return existsSync(p) && JSON.parse(readFileSync(p, 'utf8'));
      },
      stageDeadline(),
    );
    assert.equal(value.status, 'pass');
    result.completed.push(...value.completed);
    await waitFor(
      'development host exit',
      () => host.closed && !alive(active.mainPid),
      stageDeadline(),
    );
    assert.equal(host.exit.code, 0);
    if (role === 'host') {
      const previous = new Set(readdirSync(channel));
      const reopened = start(
        profile,
        'owner-loss-reopen',
        [`--extensionDevelopmentPath=${fixturePath}`],
        { DEVLOOM_AUTH_CHANNEL: channel },
      );
      const fresh = await activation(profile, reopened, previous, stageDeadline());
      assert.notEqual(fresh.mainPid, active.mainPid);
      await observed(profile, fresh, 'stale-child-reopen', 'follower');
      await quit(profile, fresh, reopened, 'stale-child-quit', stageDeadline());
      result.completed.push('fresh-native-host-refuses-stale-child-pending-owner');
    }
  }
}
