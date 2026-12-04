import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fake = vi.hoisted(() => ({ query: vi.fn(), end: vi.fn() }));
vi.mock('pg', () => ({
  Pool: class {
    query = fake.query;
    end = fake.end;
    on() {}
  },
}));
vi.mock('../../../src/lib/sync/daily-sync', async () => ({
  runDailySync: async () => {
    const { getDbClient } = await import('../../../src/lib/db/driver');
    const client = await getDbClient();
    await client.query('SELECT id FROM items LIMIT 1');
    return { success: true, exhausted: true, rawItemsFetched: 0, processedItems: 0 };
  },
}));
vi.mock('../../../src/lib/db/index', () => ({ initializeDatabase: vi.fn() }));
vi.mock('../../../src/lib/db/items', () => ({ getNewestItemTimestamp: vi.fn() }));
vi.mock('../../../src/lib/logger', () => ({ logger: {
  info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(),
} }));

import { getDbClient, resetDbClient } from '../../../src/lib/db/driver';
import { runLocalIngest } from '../../../src/lib/sync/local-ingest';

describe('recovery database initialization', () => {
  let root: string;
  beforeEach(async () => {
    vi.resetAllMocks();
    vi.stubEnv('USE_LOCAL_DB', 'true');
    vi.stubEnv('LOCAL_DATABASE_URL', 'postgres://test:test@localhost:5432/test');
    fake.query.mockResolvedValue({ rows: [], rowCount: 0 });
    root = await mkdtemp(join(tmpdir(), 'recovery-driver-test-'));
  });
  afterEach(async () => {
    await resetDbClient();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it('runs recovery against the existing schema without automatic migration DDL or backfills', async () => {
    await runLocalIngest({ root });
    const sql = fake.query.mock.calls.map(([statement]) => statement as string);
    expect(sql).toContain('SELECT id FROM items LIMIT 1');
    expect(sql.filter((statement) => /\b(?:ALTER|CREATE|UPDATE|DROP)\b/i.test(statement))).toEqual([]);
    const status = JSON.parse(await readFile(join(root, '.local-state/ingest-status.json'), 'utf8'));
    expect(status.status).toBe('empty');
  });

  it('keeps automatic user-ID migration and backfill for an unchanged legacy caller', async () => {
    await getDbClient();
    const sql = fake.query.mock.calls.map(([statement]) => statement as string);
    expect(sql).toContain("ALTER TABLE saved_items ADD COLUMN IF NOT EXISTS user_id TEXT DEFAULT 'legacy'");
    expect(sql).toContain("UPDATE saved_items SET user_id = 'legacy' WHERE user_id IS NULL");
    expect(sql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS idx_digest_items_user_item ON digest_items(user_id, item_id)');
  });
});
