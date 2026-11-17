import { constants, promises as fs, Stats } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { exact, fail, object } from './githubIdentity';
export interface Entry {
  state: 'ready' | 'pending-refresh' | 'signed-out' | 'reauth';
  revision: number;
  digest?: string;
}
export type Journal = Record<string, Entry>;
function inspect(stat: Stats, directory: boolean, privateMode: boolean, maxBytes: number) {
  if (
    stat.isSymbolicLink() ||
    (directory ? !stat.isDirectory() : !stat.isFile()) ||
    stat.uid !== process.getuid?.() ||
    stat.mode & (privateMode ? 0o077 : 0o022) ||
    (!directory && stat.size > maxBytes)
  )
    fail('owner-lost');
  return `${stat.dev}:${stat.ino}`;
}
export async function safeNode(
  path: string,
  directory: boolean,
  privateMode = true,
): Promise<string> {
  return inspect(await fs.lstat(path), directory, privateMode, 65536);
}
export async function readOwned(path: string, maxBytes: number): Promise<string> {
  const before = await safeNode(path, false);
  const file = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (inspect(await file.stat(), false, true, maxBytes) !== before) fail('owner-lost');
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > maxBytes || (await safeNode(path, false)) !== before) fail('owner-lost');
    return buffer.subarray(0, length).toString('utf8');
  } finally {
    await file.close();
  }
}
export async function syncDirectory(path: string): Promise<void> {
  const before = await safeNode(path, true);
  const directory = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (inspect(await directory.stat(), true, true, 0) !== before) fail('owner-lost');
    await directory.sync();
  } finally {
    await directory.close();
  }
}
function validate(value: unknown): Journal {
  const journal = object(value);
  if (Object.keys(journal).length > 128) fail();
  for (const [key, item] of Object.entries(journal)) {
    if (!/^devloom.github.v1:[a-f0-9]{64}$/.test(key)) fail();
    const entry = object(item);
    exact(entry, entry.state === 'ready' ? ['state', 'revision', 'digest'] : ['state', 'revision']);
    if (
      !['ready', 'pending-refresh', 'signed-out', 'reauth'].includes(String(entry.state)) ||
      !Number.isSafeInteger(entry.revision) ||
      (entry.revision as number) < 1 ||
      (entry.state === 'ready' &&
        (typeof entry.digest !== 'string' || !/^[a-f0-9]{64}$/.test(entry.digest)))
    )
      fail();
  }
  return journal as unknown as Journal;
}
export class GithubJournal {
  constructor(
    private directory: string,
    private verify: () => Promise<void>,
  ) {}
  async read(): Promise<Journal> {
    await this.verify();
    try {
      return validate(JSON.parse(await readOwned(join(this.directory, 'state.json'), 65536)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
  }
  async write(journal: Journal): Promise<void> {
    await this.verify();
    const raw = JSON.stringify(validate(journal));
    if (Buffer.byteLength(raw) > 65536) fail('storage-unavailable');
    const temporary = join(this.directory, `state-${randomBytes(16).toString('hex')}`);
    const file = await fs.open(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await file.writeFile(raw);
      await file.sync();
    } finally {
      await file.close();
    }
    await this.verify();
    await fs.rename(temporary, join(this.directory, 'state.json'));
    await syncDirectory(this.directory);
  }
}
