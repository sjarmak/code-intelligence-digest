import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fake = vi.hoisted(() => ({
  fetch: vi.fn(), save: vi.fn(), normalize: vi.fn(), decompose: vi.fn(),
  dbRun: vi.fn(), initialize: vi.fn(), score: vi.fn(), ads: vi.fn(), rename: vi.fn(),
  cachedUser: vi.fn(), userInfo: vi.fn(),
}));
vi.mock('node:fs/promises', async (original) => ({
  ...await original<typeof import('node:fs/promises')>(), rename: fake.rename,
}));
vi.mock('../../src/lib/inoreader/client', () => ({
  createInoreaderClient: () => ({ getStreamContents: fake.fetch, getUserInfo: fake.userInfo }),
}));
vi.mock('../../src/lib/db/items', () => ({
  saveItems: fake.save, getNewestItemTimestamp: async () => null,
}));
vi.mock('../../src/lib/db/index', () => ({
  getCachedUserId: fake.cachedUser, setCachedUserId: vi.fn(),
  initializeDatabase: fake.initialize,
}));
vi.mock('../../src/lib/db/driver', () => ({
  getDbClient: async () => ({ query: async () => ({ rows: [] }), run: fake.dbRun }),
}));
vi.mock('../../src/lib/db/api-budget', () => ({ incrementApiCalls: async () => ({}) }));
vi.mock('../../src/lib/pipeline/normalize', () => ({ normalizeItems: fake.normalize }));
vi.mock('../../src/lib/pipeline/decompose', () => ({ decomposeFeedItems: fake.decompose }));
vi.mock('../../src/lib/pipeline/categorize', () => ({ categorizeItems: (items: unknown) => items }));
vi.mock('../../src/lib/pipeline/compute-scores', () => ({ computeAndSaveScoresForItems: fake.score }));
vi.mock('../../src/lib/sync/ads-research-sync', () => ({ syncResearchFromADS: fake.ads }));
vi.mock('../../src/config/feeds', () => ({ findUnknownFeeds: async () => [], forceRefreshFeedsCache: vi.fn() }));
vi.mock('../../src/lib/sync/sync-backoff', () => ({
  getCircuitState: async () => ({ open: false }), resetSyncBackoff: vi.fn(), recordSyncFailure: vi.fn(),
}));
vi.mock('../../src/lib/logger', () => ({ logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { runLocalIngest } from '../../src/lib/sync/local-ingest';
import { runDailySync } from '../../src/lib/sync/daily-sync';

describe('local-primary poll evidence', () => {
  let root: string;
  const since = new Date('2026-11-24T10:00:00Z');
  const until = new Date('2026-12-02T10:00:00Z');
  const item = { id: 'one', category: 'tech_articles', title: 'One',
    timestampUsec: String(since.getTime() * 1000 + 1) };
  const status = async () => JSON.parse(await readFile(join(root, '.local-state/ingest-status.json'), 'utf8'));
  beforeEach(async () => {
    vi.resetAllMocks();
    vi.stubEnv('USE_LOCAL_DB', 'true');
    vi.stubEnv('LOCAL_DATABASE_URL', 'postgres://test:test@localhost:5432/test');
    vi.stubEnv('ADS_API_TOKEN', '');
    const actual = await vi.importActual<typeof fs>('node:fs/promises');
    fake.rename.mockImplementation(actual.rename);
    root = await mkdtemp(join(tmpdir(), 'local-ingest-test-'));
    fake.save.mockResolvedValue(undefined);
    fake.dbRun.mockResolvedValue({ changes: 1 });
    fake.cachedUser.mockResolvedValue('test-user');
    fake.normalize.mockImplementation(async (items) => items);
    fake.decompose.mockImplementation((items) => items);
  });
  afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

  it('records a true empty exhausted fetch, with running evidence already visible during fetching', async () => {
    fake.fetch.mockImplementation(async () => {
      expect((await status()).status).toBe('running');
      return { items: [] };
    });
    await runLocalIngest({ root, since, until });
    expect(await status()).toMatchObject({ version: 1, authority: 'local-primary', source: 'inoreader',
      status: 'empty', since: since.toISOString(), until: until.toISOString(), rawItemsFetched: 0 });
  });

  it('records complete after saving all fetched items, not empty when persistence deduplicates', async () => {
    fake.fetch.mockResolvedValue({ items: [item] });
    await runLocalIngest({ root, since, until });
    expect(await status()).toMatchObject({ status: 'complete', rawItemsFetched: 1, processedItems: 1 });
    expect(fake.save.mock.calls.flat(2)).toContainEqual(item);
    expect(fake.score).not.toHaveBeenCalled();
    expect(fake.ads).not.toHaveBeenCalled();
    expect(fake.normalize.mock.calls[0][1]).toEqual({ networkEnrichment: false });
    expect(fake.dbRun).not.toHaveBeenCalled(); // No legacy resume token is read/written/cleared.
  });

  it('does not claim exhaustion at the page cap and replays the original window without an old token', async () => {
    fake.fetch.mockResolvedValue({ items: [item], continuation: 'private-token' });
    await runLocalIngest({ root, since, until, maxPages: 1 });
    expect(await status()).toMatchObject({ status: 'incomplete', rawItemsFetched: 1 });
    expect(JSON.stringify(await status())).not.toContain('private-token');
    fake.fetch.mockResolvedValue({ items: [] });
    await runLocalIngest({ root, recovery: false });
    expect(fake.fetch.mock.calls[1][1]).toMatchObject({ ot: since.getTime() / 1000, n: 100 });
    expect(fake.fetch.mock.calls[1][1].nt).toBeUndefined();
    expect(fake.fetch.mock.calls[1][1].continuation).toBeUndefined();
  });

  it('filters by source microseconds before expansion, retaining old publications and both window edges', async () => {
    const lower = since.getTime() * 1000;
    const upper = until.getTime() * 1000;
    const rows = [lower - 1, lower, lower + 1, upper - 1, upper, upper + 1].map((time, index) => ({
      ...item, id: String(index), timestampUsec: String(time), published: 1,
    }));
    fake.fetch.mockResolvedValue({ items: rows });
    await runLocalIngest({ root, since, until });
    expect(fake.save.mock.calls.flat(2)).toEqual(rows.slice(2, 5));
    expect(fake.normalize.mock.calls[0][0]).toEqual(rows.slice(2, 5));
    expect(await status()).toMatchObject({ status: 'complete', rawItemsFetched: 6, processedItems: 3 });
  });

  it.each([undefined, null, '', ' ', 'bad', '1.5', '1e15', '-1', '0', 1796000000000000,
    '9007199254740992'])('fails closed on invalid source timestamp %s without saving a partial page', async (timestampUsec) => {
    fake.fetch.mockResolvedValue({ items: [item, { ...item, id: 'invalid', timestampUsec }] });
    await runLocalIngest({ root, since, until });
    expect(await status()).toMatchObject({ status: 'failed', rawItemsFetched: 2, processedItems: 0 });
    expect(fake.save).not.toHaveBeenCalled();
    expect(fake.normalize).not.toHaveBeenCalled();
  });

  it('continues through out-of-window pages and counts them against the raw cap', async () => {
    fake.fetch.mockResolvedValueOnce({
      items: [{ ...item, timestampUsec: String(until.getTime() * 1000 + 1) }], continuation: 'next',
    }).mockResolvedValueOnce({ items: [item] });
    await runLocalIngest({ root, since, until, maxRawItems: 2 });
    expect(await status()).toMatchObject({ status: 'complete', rawItemsFetched: 2, processedItems: 1 });
    expect(fake.save.mock.calls.flat(2)).toEqual([item]);
    expect(fake.fetch.mock.calls[1][1]).toMatchObject({ continuation: 'next', n: 1 });
  });

  it('does not claim exhaustion when an out-of-window page reaches the raw cap', async () => {
    fake.fetch.mockResolvedValue({
      items: [{ ...item, timestampUsec: String(until.getTime() * 1000 + 1) }], continuation: 'next',
    });
    await runLocalIngest({ root, since, until, maxRawItems: 1 });
    expect(await status()).toMatchObject({ status: 'incomplete', rawItemsFetched: 1, processedItems: 0 });
    expect(fake.save).not.toHaveBeenCalled();
  });

  it('records exhausted out-of-window input as complete, not a zero-raw empty fetch', async () => {
    fake.fetch.mockResolvedValue({
      items: [{ ...item, timestampUsec: String(until.getTime() * 1000 + 1) }],
    });
    await runLocalIngest({ root, since, until });
    expect(await status()).toMatchObject({ status: 'complete', rawItemsFetched: 1, processedItems: 0 });
    expect(fake.save).not.toHaveBeenCalled();
  });

  it('rejects a page size above the provider maximum before fetching', async () => {
    await expect(runLocalIngest({ root, since, until, pageSize: 101 })).rejects.toThrow('Invalid local poll limit');
    expect(fake.fetch).not.toHaveBeenCalled();
  });

  it.each([false, true])('uses the 100-page default and reports exhaustion honestly (continuation=%s)', async (continues) => {
    let page = 0;
    fake.fetch.mockImplementation(async () => {
      page++;
      return { items: [item], continuation: page < 100 || continues ? 'next' : undefined };
    });
    await runLocalIngest({ root, since, until });
    expect(await status()).toMatchObject({
      status: continues ? 'incomplete' : 'complete', rawItemsFetched: 100, processedItems: 100,
    });
    expect(fake.fetch.mock.calls).toHaveLength(100);
  });

  it('rejects a page cap above 100 before fetching', async () => {
    await expect(runLocalIngest({ root, since, until, maxPages: 101 })).rejects.toThrow('Invalid local poll limit');
    expect(fake.fetch).not.toHaveBeenCalled();
  });

  it('refuses a whole expanded page rather than discarding a partial-page remainder', async () => {
    fake.fetch.mockResolvedValue({ items: [item] });
    fake.decompose.mockReturnValue([item, { ...item, id: 'two' }]);
    await runLocalIngest({ root, since, until, maxProcessedItems: 1 });
    expect(await status()).toMatchObject({ status: 'incomplete', rawItemsFetched: 1, processedItems: 0 });
    expect(fake.save).not.toHaveBeenCalled();
  });

  it('records failed if required item persistence fails, without projecting error secrets', async () => {
    fake.fetch.mockResolvedValue({ items: [item] });
    fake.save.mockRejectedValue(new Error('secret connection string'));
    await runLocalIngest({ root, since, until });
    expect((await status()).status).toBe('failed');
    expect(JSON.stringify(await status())).not.toContain('secret');
  });

  it('fails closed when the exhausted poll cannot publish its final evidence', async () => {
    fake.fetch.mockResolvedValue({ items: [item] });
    const actual = await vi.importActual<typeof fs>('node:fs/promises');
    fake.rename.mockImplementation(async (from, to) => {
      if (JSON.parse(await readFile(from, 'utf8')).status === 'complete') throw new Error('disk failure');
      return actual.rename(from, to);
    });
    await expect(runLocalIngest({ root, since, until })).rejects.toThrow('not complete');
    expect((await status()).status).toBe('failed');
  });

  it('requests only the remaining raw allowance and accepts exhaustion exactly at the limit', async () => {
    fake.fetch.mockResolvedValue({ items: [item] });
    await runLocalIngest({ root, since, until, maxRawItems: 1, maxProcessedItems: 1, maxPages: 1 });
    expect(fake.fetch.mock.calls[0][1].n).toBe(1);
    expect((await status()).status).toBe('complete');
  });

  it('stops incomplete at the raw cap when a continuation remains', async () => {
    fake.fetch.mockResolvedValue({ items: [item], continuation: 'next' });
    await runLocalIngest({ root, since, until, maxRawItems: 1 });
    expect((await status()).status).toBe('incomplete');
    expect(fake.fetch.mock.calls).toHaveLength(1);
  });

  it('does not mistake an empty page with continuation for an exhausted empty poll', async () => {
    fake.fetch.mockResolvedValue({ items: [], continuation: 'next' });
    await runLocalIngest({ root, since, until, maxPages: 1 });
    expect((await status()).status).toBe('incomplete');
  });

  it('rejects an oversized server page without saving or projecting its token', async () => {
    fake.fetch.mockResolvedValue({ items: [item, { ...item, id: 'two' }], continuation: 'private' });
    await runLocalIngest({ root, since, until, pageSize: 1 });
    expect((await status()).status).toBe('incomplete');
    expect(fake.save).not.toHaveBeenCalled();
  });

  it('publishes skipped rather than reusing a previous successful poll as this invocation', async () => {
    fake.fetch.mockResolvedValue({ items: [] });
    await runLocalIngest({ root, since, until });
    await runLocalIngest({ root, recovery: false, skipped: true });
    expect((await status()).status).toBe('skipped');
    expect(fake.fetch.mock.calls).toHaveLength(1);
  });

  it('uses raw fetch count, not retained/inserted count, to distinguish empty from complete', async () => {
    fake.fetch.mockResolvedValue({ items: [item] });
    fake.decompose.mockReturnValue([]);
    await runLocalIngest({ root, since, until });
    expect(await status()).toMatchObject({ status: 'complete', rawItemsFetched: 1, processedItems: 0 });
  });

  it('prevents a second poll from overwriting a running owner', async () => {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    fake.fetch.mockImplementation(async () => { entered(); await blocked; return { items: [] }; });
    const owner = runLocalIngest({ root, since, until });
    await started;
    try {
      await expect(runLocalIngest({ root, since, until })).rejects.toThrow();
      expect((await status()).status).toBe('running');
    } finally {
      release();
      await owner;
    }
    expect((await status()).status).toBe('empty');
  });

  it('records a failed local poll without legacy state writes when uncached user lookup fails', async () => {
    fake.cachedUser.mockResolvedValue(null);
    fake.userInfo.mockRejectedValue(new Error('Unauthorized user-info request'));
    await runLocalIngest({ root, since, until });
    expect((await status()).status).toBe('failed');
    expect(fake.dbRun).not.toHaveBeenCalled();
    expect(fake.fetch).not.toHaveBeenCalled();
  });

  it('leaves legacy callers unbounded beyond ten pages and ten thousand raw/processed items', async () => {
    let page = 0;
    fake.fetch.mockImplementation(async () => {
      page++;
      return {
        items: Array.from({ length: 1000 }, (_, index) => ({ ...item, id: `${page}-${index}`, timestampUsec: undefined })),
        continuation: page < 11 ? `page-${page + 1}` : undefined,
      };
    });
    fake.score.mockResolvedValue({ totalScored: 1000, degradation: {
      degraded: false, total: 0, completionFallback: 0, pseudoEmbedding: 0, webSearchMissing: 0, neutralScore: 0,
    } });
    const result = await runDailySync();
    expect(result).toMatchObject({ success: true, exhausted: true, rawItemsFetched: 11000, processedItems: 11000 });
    expect(fake.fetch.mock.calls).toHaveLength(11);
    expect(fake.save.mock.calls.flat(2)).toHaveLength(11000);
  });
});
