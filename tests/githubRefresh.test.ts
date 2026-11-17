import { test } from 'node:test';
import https from 'node:https';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AuthError, identity } from '../extensions/devloom-bootstrap/src/githubIdentity';
const who = identity({ host: 'github.com', clientId: 'public', accountId: '12' });
const credentials = () => ({ refreshToken: 'memoryOnlyRefresh' });
const response = {
  access_token: 'rotatedMemoryAccess',
  refresh_token: 'rotatedMemoryRefresh',
  expires_in: 3600,
  refresh_token_expires_in: 86400,
  token_type: 'bearer',
  scope: 'repo',
};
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
