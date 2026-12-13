import { request } from 'node:https';
import { fail, Identity, AuthError } from './githubIdentity';
export type RefreshTransport = (
  who: Identity,
  refreshToken: string,
  signal: AbortSignal,
) => Promise<unknown>;
export const githubRefresh: RefreshTransport = (who, refreshToken, signal) =>
  new Promise((resolve, reject) => {
    const body = new URLSearchParams({
      client_id: who.clientId,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    }).toString();
    let settled = false;
    const finish = (value?: unknown, error = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal.removeEventListener('abort', abort);
      if (error) reject(new AuthError('reauth-required'));
      else resolve(value);
    };
    const req = request(
      {
        protocol: 'https:',
        hostname: 'github.com',
        port: 443,
        path: '/login/oauth/access_token',
        method: 'POST',
        rejectUnauthorized: true,
        agent: false,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => {
        if (
          res.statusCode !== 200 ||
          !/^application\/json(?:\s*;|$)/i.test(res.headers['content-type'] ?? '')
        ) {
          res.destroy();
          finish(undefined, true);
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 32768) {
            res.destroy();
            finish(undefined, true);
          } else chunks.push(chunk);
        });
        res.on('error', () => finish(undefined, true));
        res.on('aborted', () => finish(undefined, true));
        res.on('end', () => {
          try {
            finish(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            finish(undefined, true);
          }
        });
      },
    );
    const abort = () => {
      req.destroy();
      finish(undefined, true);
    };
    const deadline = setTimeout(abort, 10000);
    req.on('error', () => finish(undefined, true));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    else req.end(body);
  });
export function safeTransport(transport: RefreshTransport): RefreshTransport {
  return async (who, refreshToken, signal) => {
    try {
      return await transport(who, refreshToken, signal);
    } catch {
      return fail();
    }
  };
}
