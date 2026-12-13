import { constants, promises as fs } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Entry, Journal, GithubJournal, safeNode, readOwned, syncDirectory } from './githubJournal';
import {
  accountKey,
  AuthError,
  digest,
  fail,
  Identity,
  object,
  exact,
  parseRecord,
  safeError,
  TokenRecord,
} from './githubIdentity';
export interface SecretStore {
  get(key: string): Thenable<string | undefined> | Promise<string | undefined>;
  store(key: string, value: string): Thenable<void> | Promise<void>;
  delete(key: string): Thenable<void> | Promise<void>;
  onDidChange(listener: (event: { key: string }) => void): { dispose(): void };
}
export interface Capability {
  schema: 1;
  contract: 1;
  type: string;
  encryption: boolean;
  provider: string;
  platform: string;
  globalStorageHome: string;
}
export class GithubVault {
  private root = '';
  private directory = '';
  private nonce = randomBytes(24).toString('hex');
  private identities = new Map<string, string | undefined>();
  private stamp = '';
  private directoryStamp = '';
  private rootStamp = '';
  private mutation?: Promise<void>;
  private changeVersion = 0;
  private fence = false;
  private claimed = false;
  private pending = new Set<string>();
  private listener: { dispose(): void };
  private events: Promise<void> = Promise.resolve();
  constructor(
    private secrets: SecretStore,
    private capability: () => Promise<unknown>,
  ) {
    this.listener = secrets.onDidChange(({ key }) => {
      if (!this.identities.has(key)) return;
      this.events = this.events
        .then(async () => {
          for (;;) {
            await this.mutation;
            if (this.mutation) continue;
            const version = this.changeVersion;
            const raw = await this.secrets.get(key);
            if (version !== this.changeVersion || this.mutation) continue;
            if ((raw === undefined ? undefined : digest(raw)) !== this.identities.get(key)) {
              this.fence = true;
            }
            break;
          }
        })
        .catch(() => {
          this.fence = true;
        });
    });
  }
  private async mutate(key: string, expected: string | undefined, operation: () => Promise<void>) {
    let release!: () => void;
    this.mutation = new Promise<void>((done) => {
      release = done;
    });
    this.changeVersion++;
    try {
      await this.verify();
      this.identities.set(key, expected);
      await operation();
    } finally {
      this.mutation = undefined;
      release();
    }
  }
  async diagnose(): Promise<{ code: string; guidance: string }> {
    try {
      await this.checkCapability();
      return {
        code: 'secure-storage-available',
        guidance:
          'macOS Keychain storage is available. Authentication ownership is claimed only by an auth request.',
      };
    } catch (error) {
      const safe = safeError(error);
      return { code: safe.code, guidance: safe.message };
    }
  }
  private async checkCapability(): Promise<string> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const value = await Promise.race([
        this.capability(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new AuthError('storage-unavailable')), 3000);
        }),
      ]);
      const v = object(value);
      exact(v, [
        'schema',
        'contract',
        'type',
        'encryption',
        'provider',
        'platform',
        'globalStorageHome',
      ]);
      if (
        v.schema !== 1 ||
        v.contract !== 1 ||
        v.type !== 'persisted' ||
        v.encryption !== true ||
        v.provider !== 'keychain_access' ||
        v.platform !== 'darwin' ||
        typeof v.globalStorageHome !== 'string' ||
        !isAbsolute(v.globalStorageHome)
      )
        fail('storage-unavailable');
      const root = await fs.realpath(v.globalStorageHome);
      await safeNode(root, true, false);
      return root;
    } catch {
      return fail('storage-unavailable');
    } finally {
      clearTimeout(timer);
    }
  }
  async verify(): Promise<void> {
    try {
      if (this.fence) fail('owner-lost');
      const root = await this.checkCapability();
      if (!this.claimed) {
        this.root = root;
        this.rootStamp = await safeNode(root, true, false);
        this.directory = join(root, 'devloom-auth-v1');
        try {
          await fs.mkdir(this.directory, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        this.directoryStamp = await safeNode(this.directory, true);
        const owner = join(this.directory, 'owner');
        try {
          await fs.mkdir(owner, { mode: 0o700 });
        } catch {
          return fail('auth-owned-elsewhere');
        }
        this.stamp = await safeNode(owner, true);
        const file = await fs.open(
          join(owner, 'nonce'),
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
          0o600,
        );
        try {
          await file.writeFile(this.nonce);
          await file.sync();
        } finally {
          await file.close();
        }
        await syncDirectory(owner);
        await syncDirectory(this.directory);
        this.claimed = true;
      }
      if (
        root !== this.root ||
        (await safeNode(root, true, false)) !== this.rootStamp ||
        (await safeNode(this.directory, true)) !== this.directoryStamp ||
        (await safeNode(join(this.directory, 'owner'), true)) !== this.stamp
      )
        fail('owner-lost');
      await safeNode(join(this.directory, 'owner/nonce'), false);
      if ((await readOwned(join(this.directory, 'owner/nonce'), 4096)) !== this.nonce)
        fail('owner-lost');
    } catch (error) {
      if (!(error instanceof AuthError) || error.code !== 'auth-owned-elsewhere') {
        this.fence = true;
      }
      throw safeError(error);
    }
  }
  private async journal(): Promise<Journal> {
    try {
      await this.verify();
      return await new GithubJournal(this.directory, () => this.verify()).read();
    } catch (error) {
      if (!(error instanceof AuthError) || error.code !== 'auth-owned-elsewhere') {
        this.fence = true;
      }
      throw safeError(error);
    }
  }
  private async writeJournal(journal: Journal) {
    try {
      await new GithubJournal(this.directory, () => this.verify()).write(journal);
    } catch {
      this.fence = true;
      fail('storage-unavailable');
    }
  }
  async load(who: Identity): Promise<TokenRecord> {
    try {
      const key = accountKey(who),
        journal = await this.journal(),
        entry = journal[key];
      if (!entry || entry.state !== 'ready')
        fail(entry?.state === 'signed-out' ? 'signed-out' : 'reauth-required');
      const raw = await this.secrets.get(key);
      if (!raw || digest(raw) !== entry.digest) fail();
      const record = parseRecord(raw, who);
      if (record.revision !== entry.revision || record.state !== 'active') fail();
      this.identities.set(key, entry.digest);
      await this.verify();
      return record;
    } catch (error) {
      throw safeError(error);
    }
  }
  async mark(who: Identity, state: Entry['state'], revision: number) {
    const journal = await this.journal();
    journal[accountKey(who)] = { state, revision };
    await this.writeJournal(journal);
    if (state === 'pending-refresh') this.pending.add(accountKey(who));
    else this.pending.delete(accountKey(who));
  }
  async save(
    record: TokenRecord,
    assertCurrent: () => void,
    pendingRevision = record.revision,
  ): Promise<void> {
    const raw = JSON.stringify(record);
    parseRecord(raw, record.identity);
    const key = accountKey(record.identity);
    try {
      await this.mutate(key, digest(raw), async () => {
        await this.verify();
        assertCurrent();
        const pending = (await this.journal())[key];
        if (pending?.state !== 'pending-refresh' || pending.revision !== pendingRevision) fail();
        assertCurrent();
        await this.secrets.store(key, raw);
        if ((await this.secrets.get(key)) !== raw) fail('storage-unavailable');
        await this.verify();
        assertCurrent();
        const journal = await this.journal();
        assertCurrent();
        if (journal[key]?.state !== 'pending-refresh' || journal[key].revision !== pendingRevision)
          fail();
        journal[key] = { state: 'ready', revision: record.revision, digest: digest(raw) };
        await this.writeJournal(journal);
        assertCurrent();
        this.pending.delete(key);
      });
    } catch (error) {
      if (!(error instanceof AuthError) || error.code !== 'auth-owned-elsewhere') this.fence = true;
      throw safeError(error);
    }
  }
  async remove(who: Identity, state: 'signed-out' | 'reauth', revision: number) {
    try {
      const key = accountKey(who);
      await this.mutate(key, undefined, async () => {
        await this.mark(who, state, revision);
        await this.verify();
        await this.secrets.delete(key);
        if ((await this.secrets.get(key)) !== undefined) fail('storage-unavailable');
      });
    } catch (error) {
      if (!(error instanceof AuthError) || error.code !== 'auth-owned-elsewhere') this.fence = true;
      throw safeError(error);
    }
  }
  async close() {
    await this.events;
    this.listener.dispose();
    if (!this.claimed || this.fence || this.pending.size) return;
    try {
      await this.verify();
      await fs.unlink(join(this.directory, 'owner/nonce'));
      await fs.rmdir(join(this.directory, 'owner'));
      await syncDirectory(this.directory);
      this.claimed = false;
    } catch {
      this.fence = true;
      fail('owner-lost');
    }
  }
}
