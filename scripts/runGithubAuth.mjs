import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { root, upstream, prepare } from './upstream.mjs';
import { developmentProfile, developmentArguments } from './developmentProfile.mjs';
import { buildLocalArtifact } from './localExtensionArtifact.mjs';
import {
  ensureLocalExtension,
  nativeCLI,
  nativeRuntime,
  localEnvironment,
} from './localExtensionInstall.mjs';
import {
  developmentSession,
  fixturePayload,
  writePrivate,
  verifyOwned,
  leakScan,
  launch,
  activation,
  stage,
  quit,
  stopOwned,
  canonicalExternal,
  waitFor,
} from './githubAuthSession.mjs';
const nonce = randomBytes(16).toString('hex'),
  hosts = [],
  profiles = [];
const deadline = performance.now() + 240000;
const stageDeadline = () => Math.min(deadline, performance.now() + 45000);
const parent = process.env.DEVLOOM_EVIDENCE_DIR;
if (!parent || !isAbsolute(parent))
  throw new Error('Set an absolute external DEVLOOM_EVIDENCE_DIR');
const evidence = mkdtempSync(join(canonicalExternal(parent, root), 'github-auth-'));
const temporary = mkdtempSync('/tmp/da-');
writePrivate(join(temporary, '.owner'), { nonce });
const result = {
  status: 'fail',
  nonce,
  started: Date.now(),
  completed: [],
  observations: [],
  leftovers: [],
  evidence,
  temporary,
};
const runtime = join(temporary, 'g');
mkdirSync(runtime, { mode: 0o700 });
const canaries = ['access', 'refresh', 'rotated-access', 'rotated-refresh'].map((label) =>
  createHash('sha256').update(`devloom-auth-fixture:${nonce}:${label}`).digest('hex'),
);
async function installed(role) {
  const profile = developmentProfile(root, `auth-${nonce.slice(0, 10)}-${role}`);
  assert.equal(profile.created, true);
  const channel = join(evidence, role);
  mkdirSync(channel, { mode: 0o700 });
  writePrivate(join(profile.path, '.auth-owner'), { nonce });
  profile.channel = channel;
  profile.nonce = nonce;
  profile.markerBytes = readFileSync(join(profile.path, '.devloom-owner.json'), 'utf8');
  profiles.push(profile);
  const defaults = JSON.parse(readFileSync(profile.settings, 'utf8'));
  writeFileSync(
    profile.settings,
    JSON.stringify({
      ...defaults,
      'security.workspace.trust.enabled': false,
      'workbench.startupEditor': 'none',
      'window.openFoldersInNewWindow': 'on',
      'window.restoreWindows': 'none',
    }),
  );
  const bootstrap = await ensureLocalExtension(root, profile, buildLocalArtifact(root));
  const artifact = buildLocalArtifact(root, fixturePayload(root, channel, nonce));
  const fixture = await ensureLocalExtension(root, profile, artifact);
  writePrivate(join(channel, 'installation.json'), { bootstrap, fixture });
  return { profile, artifact };
}
function start(profile, label, args = [], env = {}) {
  assert.ok(profile.ipc.every(({ bytes }) => bytes < 103));
  const host = launch(root, upstream, profile, evidence, label, args, {
    DEVLOOM_GIT_TEST_DIRECTORY: runtime,
    DEVLOOM_AUTH_NODE: process.execPath,
    ...env,
  });
  hosts.push(host);
  return host;
}
async function observed(profile, active, name, action) {
  const value = await stage(profile, active, name, action, stageDeadline());
  result.observations.push(value);
  return value;
}

try {
  result.phase = 'prepare';
  prepare();
  result.phase = 'development-host';
  await developmentSession(
    { root, temporary, evidence, nonce, start, stageDeadline, observed, result },
    'host',
  );
  await developmentSession(
    { root, temporary, evidence, nonce, start, stageDeadline, observed, result },
    'readback',
  );
  result.phase = 'inmemory-host';
  await developmentSession(
    { root, temporary, evidence, nonce, start, stageDeadline, observed, result },
    'denied',
    true,
  );
  result.phase = 'ordinary-install';
  const { profile: a, artifact } = await installed('a');
  const work = join(temporary, 'w'),
    secondWork = join(temporary, 'w2'),
    thirdWork = join(temporary, 'w3');
  for (const path of [work, secondWork, thirdWork]) mkdirSync(path, { mode: 0o700 });
  const profileName = `Auth-${nonce.slice(0, 8)}`;
  const native = nativeRuntime(root);
  const profilePayload = join(temporary, 'native-profile-payload');
  mkdirSync(profilePayload, { mode: 0o700 });
  execFileSync('/usr/bin/unzip', ['-q', artifact.archive, '-d', profilePayload]);
  const priorProfileCreation = new Set(readdirSync(a.channel));
  const profileCreator = start(a, 'profile-create', [
    thirdWork,
    `--profile=${profileName}`,
    `--extensionDevelopmentPath=${join(profilePayload, 'extension')}`,
  ]);
  const creator = await activation(a, profileCreator, priorProfileCreation, stageDeadline());
  await quit(a, creator, profileCreator, 'profile-create-quit', stageDeadline());
  result.phase = 'native-profile-install';
  const profileInstall = await nativeCLI(
    native.executable,
    [
      native.entry,
      '.',
      ...developmentArguments(root, a),
      `--profile=${profileName}`,
      `--install-extension=${artifact.archive}`,
      '--do-not-include-pack-dependencies',
      '--do-not-sync',
    ],
    {
      cwd: native.cwd,
      env: { ...localEnvironment(root), ELECTRON_RUN_AS_NODE: '1', NODE_ENV: 'development' },
    },
  );
  writePrivate(join(evidence, 'native-profile-install.json'), profileInstall);
  result.phase = 'ordinary-seed';
  const beforeSeed = new Set(readdirSync(a.channel));
  let host = start(a, 'a-seed', [work]),
    active = await activation(a, host, beforeSeed, stageDeadline());
  const seeded = await observed(a, active, 'seed', 'seed');
  await quit(a, active, host, 'seed-quit', stageDeadline());
  result.completed.push('ordinary-installed-seed-clean-quit');
  let before = new Set(readdirSync(a.channel));
  host = start(a, 'a-reopen', [work]);
  active = await activation(a, host, before, stageDeadline());
  const restored = await observed(a, active, 'restore', 'restore');
  assert.equal(restored.rootHash, seeded.rootHash);
  await observed(a, active, 'rotate', 'rotate');
  result.completed.push('ordinary-installed-native-restore-rotation');
  before = new Set(readdirSync(a.channel));
  const window = start(a, 'a-window', [secondWork, '--new-window']);
  const second = await activation(a, host, before, stageDeadline());
  assert.equal(second.mainPid, active.mainPid);
  assert.notEqual(second.extensionHostPid, active.extensionHostPid);
  const follower = await observed(a, second, 'window-follower', 'follower');
  assert.equal(follower.rootHash, seeded.rootHash);
  await observed(a, second, 'window-close', 'close');
  await waitFor('second window launcher exit', () => window.closed, stageDeadline());
  before = new Set(readdirSync(a.channel));
  const profileWindow = start(a, 'a-native-profile', [
    thirdWork,
    `--profile=${profileName}`,
    '--new-window',
  ]);
  const third = await activation(a, host, before, stageDeadline());
  const profileFollower = await observed(a, third, 'profile-follower', 'follower');
  assert.equal(profileFollower.rootHash, seeded.rootHash);
  await observed(a, third, 'profile-close', 'close');
  await waitFor('profile window launcher exit', () => profileWindow.closed, stageDeadline());
  result.completed.push('same-application-multiwindow-and-native-profile-refusal');
  const { profile: b } = await installed('b');
  const hostB = start(b, 'b-independent', [secondWork]);
  const activeB = await activation(b, hostB, new Set(), stageDeadline());
  const independent = await observed(b, activeB, 'b-seed', 'seed');
  assert.notEqual(independent.rootHash, seeded.rootHash);
  await quit(b, activeB, hostB, 'b-quit', stageDeadline());
  result.completed.push('independent-native-application-roots');
  await quit(a, active, host, 'a-second-quit', stageDeadline());
  before = new Set(readdirSync(a.channel));
  host = start(a, 'a-rotated-reopen', [work]);
  active = await activation(a, host, before, stageDeadline());
  await observed(a, active, 'rotated-restore', 'rotated-restore');
  await observed(a, active, 'rollback-refusal', 'rollback');
  result.completed.push('native-secret-rollback-refused');
  await quit(a, active, host, 'a-final-quit', stageDeadline());
  result.completed.push('ordinary-rotated-pair-clean-reopen');
  result.status = 'pass';
} catch (error) {
  if (error.result) writePrivate(join(evidence, 'native-cli-failure.json'), error.result);
  result.code = 'native-auth-suite-failed';
} finally {
  let safe = false;
  try {
    const stopped = await stopOwned(hosts);
    safe = stopped.exited;
    if (stopped.forced) result.status = 'fail';
  } catch {
    result.status = 'fail';
  }
  try {
    result.leakScans = [
      leakScan(evidence, canaries),
      leakScan(temporary, canaries),
      ...profiles.map((profile) => leakScan(profile.path, canaries)),
    ];
  } catch {
    result.status = 'fail';
    result.code = 'secret-scan-failed';
  }
  for (const profile of profiles) {
    try {
      if (!safe) throw new Error('Native exit unproven');
      assert.deepEqual(JSON.parse(readFileSync(join(profile.path, '.auth-owner'), 'utf8')), {
        nonce,
      });
      assert.equal(
        readFileSync(join(profile.path, '.devloom-owner.json'), 'utf8'),
        profile.markerBytes,
      );
      assert.equal(developmentProfile(root, profile.id).created, false);
      rmSync(profile.path, { recursive: true });
    } catch {
      result.leftovers.push(profile.path);
      result.status = 'fail';
    }
  }
  if (safe) {
    verifyOwned(temporary, nonce);
    rmSync(temporary, { recursive: true });
  } else {
    result.leftovers.push(temporary);
    result.status = 'fail';
  }
  result.finished = Date.now();
  writePrivate(join(evidence, 'run-result.json'), result);
}
process.stdout.write(`GitHub auth ${result.status}: ${join(evidence, 'run-result.json')}\n`);
if (result.status !== 'pass') process.exitCode = 1;
