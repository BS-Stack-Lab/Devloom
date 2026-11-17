import {
  accountKey,
  ActiveRecord,
  AuthError,
  fail,
  Identity,
  identity,
  parseRecord,
  refreshable,
  rotated,
  safeError,
  usable,
} from './githubIdentity';
import { GithubVault } from './githubVault';
import { githubRefresh, RefreshTransport, safeTransport } from './githubRefresh';
interface Flight {
  controller: AbortController;
  generation: number;
  consumers: number;
  dispatched: boolean;
  promise: Promise<string>;
}
export class GithubAuth {
  private queue: Promise<unknown> = Promise.resolve();
  private flights = new Map<string, Flight>();
  private generations = new Map<string, number>();
  private closed = false;
  private active?: Identity;
  private transport: RefreshTransport;
  constructor(
    private vault: GithubVault,
    transport: RefreshTransport = githubRefresh,
    private now = Date.now,
  ) {
    this.transport = safeTransport(transport);
  }
  diagnose() {
    return this.vault.diagnose();
  }
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation).catch((error) => {
      throw safeError(error);
    });
    this.queue = result.catch(() => {});
    return result;
  }
  private generation(key: string) {
    return this.generations.get(key) ?? 0;
  }
  private assertCurrent(key: string, generation: number) {
    if (this.closed || this.generation(key) !== generation) fail('cancelled');
  }
  private fence(who: Identity) {
    const key = accountKey(who);
    this.generations.set(key, this.generation(key) + 1);
    this.flights.get(key)?.controller.abort();
  }
  async importCredentials(record: ActiveRecord): Promise<void> {
    const who = identity(record.identity),
      parsed = parseRecord(JSON.stringify(record), who);
    if (parsed.state !== 'active' || !usable(parsed, this.now())) fail();
    this.fence(who);
    const key = accountKey(who),
      generation = this.generation(key);
    return this.serial(async () => {
      this.assertCurrent(key, generation);
      await this.vault.verify();
      await this.vault.mark(who, 'pending-refresh', parsed.revision);
      this.assertCurrent(key, generation);
      await this.vault.save(parsed, () => this.assertCurrent(key, generation));
    });
  }
  selectAccount(value: Identity) {
    const who = identity(value);
    if (this.active && accountKey(this.active) !== accountKey(who)) this.fence(this.active);
    this.active = who;
  }
  access(value: Identity, signal?: AbortSignal): Promise<string> {
    const who = identity(value),
      key = accountKey(who);
    if (this.closed || signal?.aborted) return Promise.reject(new AuthError('cancelled'));
    let flight = this.flights.get(key);
    if (flight?.controller.signal.aborted) return Promise.reject(new AuthError('reauth-required'));
    if (!flight) {
      flight = {
        controller: new AbortController(),
        generation: this.generation(key),
        consumers: 0,
        dispatched: false,
        promise: Promise.resolve(''),
      };
      const current = flight;
      this.flights.set(key, current);
      current.promise = this.run(who, key, current).finally(() => {
        if (this.flights.get(key) === current) this.flights.delete(key);
      });
      current.promise.catch(() => {});
    }
    const current = flight;
    current.consumers++;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error?: unknown, token?: string) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', abort);
        current.consumers--;
        if (error) reject(safeError(error));
        else resolve(token!);
      };
      const abort = () => {
        finish(new AuthError('cancelled'));
        if (current.consumers === 0) this.fence(who);
      };
      signal?.addEventListener('abort', abort, { once: true });
      current.promise.then(
        (token) => finish(undefined, token),
        (error) => finish(error),
      );
      if (signal?.aborted) abort();
    });
  }
  private async run(who: Identity, key: string, flight: Flight): Promise<string> {
    const check = () => this.assertCurrent(key, flight.generation);
    let record: ActiveRecord;
    try {
      record = await this.serial(async () => {
        check();
        const stored = await this.vault.load(who);
        check();
        if (stored.state !== 'active') fail();
        if (usable(stored, this.now())) return stored;
        refreshable(stored, this.now());
        await this.vault.verify();
        check();
        await this.vault.mark(who, 'pending-refresh', stored.revision);
        check();
        flight.dispatched = true;
        return stored;
      });
      if (!flight.dispatched) {
        check();
        return record.accessToken;
      }
      const response = await this.dispatch(
        who,
        refreshable(record, this.now()),
        flight.controller.signal,
      );
      return await this.serial(async () => {
        check();
        await this.vault.verify();
        check();
        const next = rotated(response, record, this.now());
        if (!usable(next, this.now())) fail();
        await this.vault.save(next, check, record.revision);
        check();
        return next.accessToken;
      });
    } catch (error) {
      if (flight.dispatched && this.generation(key) === flight.generation)
        await this.serial(async () => {
          await this.vault.remove(who, 'reauth', Math.max(1, this.generation(key) + 1));
        }).catch(() => {});
      throw safeError(error);
    }
  }
  private dispatch(who: Identity, refreshToken: string, signal: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (value?: unknown, error = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        if (error) reject(new AuthError('reauth-required'));
        else resolve(value);
      };
      const abort = () => finish(undefined, true);
      const timer = setTimeout(abort, 10000);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      else
        this.transport(who, refreshToken, signal).then(
          (v) => finish(v),
          () => finish(undefined, true),
        );
    });
  }
  logout(value: Identity): Promise<void> {
    return this.invalidate(value, 'signed-out');
  }
  reportedUnauthorized(value: Identity): Promise<void> {
    return this.invalidate(value, 'reauth');
  }
  private invalidate(value: Identity, state: 'signed-out' | 'reauth'): Promise<void> {
    const who = identity(value);
    this.fence(who);
    const revision = this.generation(accountKey(who)) + 1;
    return this.serial(async () => {
      if (this.closed) fail('cancelled');
      await this.vault.remove(who, state, revision);
    });
  }
  async close(): Promise<void> {
    this.closed = true;
    for (const [key, flight] of this.flights) {
      this.generations.set(key, this.generation(key) + 1);
      flight.controller.abort();
    }
    await Promise.allSettled([...this.flights.values()].map((flight) => flight.promise));
    await this.queue;
    await this.vault.close();
  }
}
