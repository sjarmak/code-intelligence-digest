import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runDailySync } from './daily-sync';
import { initializeDatabase } from '../db/index';
import { getDbClient } from '../db/driver';
import { getNewestItemTimestamp } from '../db/items';

export interface LocalPollStatus {
  version: 1;
  authority: 'local-primary';
  source: 'inoreader';
  status: 'running' | 'complete' | 'empty' | 'incomplete' | 'failed' | 'skipped';
  startedAt: string;
  completedAt: string | null;
  since: string;
  until: string;
  rawItemsFetched?: number;
  processedItems?: number;
}

/** One recent source poll, not proof of uninterrupted historical coverage. */
export async function runLocalIngest(options: {
  root?: string;
  recovery?: boolean;
  skipped?: boolean;
  since?: Date;
  until?: Date;
  maxPages?: number;
  pageSize?: number;
  maxRawItems?: number;
  maxProcessedItems?: number;
} = {}) {
  const recovery = options.recovery ?? true;
  const now = Math.floor(Date.now() / 1000);
  const limits = {
    maxPages: options.maxPages ?? 10,
    pageSize: options.pageSize ?? 1000,
    maxRawItems: options.maxRawItems ?? 10000,
    maxProcessedItems: options.maxProcessedItems ?? 10000,
  };
  for (const [name, value] of Object.entries(limits)) {
    const ceiling = name === 'maxPages' ? 10 : name === 'pageSize' ? 1000 : 10000;
    if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) {
      throw new Error(`Invalid local poll limit: ${name}`);
    }
  }

  const directory = join(options.root ?? process.cwd(), '.local-state');
  const path = join(directory, 'ingest-status.json');
  const lock = join(directory, 'ingest.lock');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // A crashed owner deliberately leaves this lock and running evidence behind.
  // Never let a concurrent/older poll overwrite the active owner's status.
  await mkdir(lock, { mode: 0o700 });
  const status: LocalPollStatus = {
    version: 1, authority: 'local-primary', source: 'inoreader', status: 'running',
    startedAt: new Date().toISOString(), completedAt: null,
    since: new Date((now - (recovery ? 8 : 7) * 86400) * 1000).toISOString(),
    until: new Date(now * 1000).toISOString(),
  };
  const publish = async () => {
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(status)}\n`, { mode: 0o600, flag: 'wx' });
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
  };
  try {
    let previous: LocalPollStatus | undefined;
    try {
      previous = JSON.parse(await readFile(path, 'utf8')) as LocalPollStatus;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await publish();
    if (previous?.version === 1 && previous.authority === 'local-primary' && previous.source === 'inoreader'
      && ['running', 'incomplete', 'failed', 'skipped'].includes(previous.status)) {
      // No retained token: retry the whole original window after any non-success.
      status.since = previous.since;
      status.until = previous.until;
    }
    const url = new URL(process.env.LOCAL_DATABASE_URL ?? '');
    if (process.env.USE_LOCAL_DB !== 'true' || !['postgres:', 'postgresql:'].includes(url.protocol)
      || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.search || url.hash) {
      throw new Error('Local ingestion requires an unambiguous loopback database');
    }

    if (!recovery && !options.skipped) {
      // Preserve scheduled initialization; recovery uses the existing schema.
      await initializeDatabase();
      const newest = await getNewestItemTimestamp();
      const since = newest ? Math.max(now - 7 * 86400, newest - 60) : now - 4 * 3600;
      if (!previous || ['complete', 'empty'].includes(previous.status)) {
        status.since = new Date(since * 1000).toISOString();
      }
      if (previous?.version === 1 && previous.authority === 'local-primary' && previous.source === 'inoreader') {
        if (['complete', 'empty'].includes(previous.status)) {
          status.since = new Date(Math.max(now - 7 * 86400,
            Math.min(since, Date.parse(previous.until) / 1000 - 60)) * 1000).toISOString();
        }
      }
    }
    if (options.since) status.since = options.since.toISOString();
    if (options.until) status.until = options.until.toISOString();
    const since = Date.parse(status.since) / 1000;
    const until = Date.parse(status.until) / 1000;
    if (!Number.isSafeInteger(since) || !Number.isSafeInteger(until)
      || since >= until || until > now || until - since > 8 * 86400) {
      throw new Error('Invalid local poll window (maximum eight days)');
    }
    await publish();
    if (recovery && !options.skipped) {
      // Prime this dedicated process's shared client before source repositories
      // request it, so recovery never runs the driver's user-ID migrations.
      await getDbClient({ skipMigrations: true });
    }
    const result = options.skipped
      ? { success: false, paused: true, itemsAdded: 0, apiCallsUsed: 0, categoriesProcessed: [],
        resumed: false, rawItemsFetched: 0, processedItems: 0, exhausted: false, incomplete: false }
      : await runDailySync({ window: { since, until }, ...limits,
        sourceOnly: recovery, strictPersistence: true });
    status.status = options.skipped ? 'skipped' : result.success && result.exhausted
      ? result.rawItemsFetched === 0 ? 'empty' : 'complete'
      : result.incomplete ? 'incomplete' : 'failed';
    status.completedAt = new Date().toISOString();
    status.rawItemsFetched = result.rawItemsFetched;
    status.processedItems = result.processedItems;
    await publish();
    return result;
  } catch {
    // Provider/storage errors can contain credentials, item contents or tokens.
    status.status = 'failed';
    status.completedAt = new Date().toISOString();
    await publish();
    throw new Error('Local ingestion failed; source poll is not complete');
  } finally {
    await rm(lock, { recursive: true });
  }
}
