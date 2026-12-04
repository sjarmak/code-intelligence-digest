import { describe, it, expect, vi } from "vitest";
import {
  extractInoreaderCategoryLabel,
  normalizeInoreaderLabelName,
  normalizeItems,
} from "../../../src/lib/pipeline/normalize";
import type { InoreaderArticle } from "../../../src/lib/inoreader/types";

const getFeedConfig = vi.hoisted(() => vi.fn());
vi.mock('../../../src/config/feeds', () => ({ getFeedConfig }));

describe("Inoreader label normalization", () => {
  it("decodes URL-encoded label names", () => {
    expect(normalizeInoreaderLabelName("Newsletter%20Misc")).toBe(
      "Newsletter Misc"
    );
  });

  it("treats '+' as space in label names", () => {
    expect(normalizeInoreaderLabelName("Newsletter+Misc")).toBe(
      "Newsletter Misc"
    );
  });

  it("applies legacy alias for renamed label", () => {
    expect(normalizeInoreaderLabelName("Elevate")).toBe("Newsletter Misc");
    expect(normalizeInoreaderLabelName("eLeVaTe")).toBe("Newsletter Misc");
  });

  it("extracts label segment from category IDs", () => {
    expect(
      extractInoreaderCategoryLabel("user/1234/label/Newsletter%20Misc")
    ).toBe("Newsletter Misc");
  });

  it('normalizes recovery payloads without subscription or arXiv network enrichment', async () => {
    const fetch = vi.fn(() => { throw new Error('No network allowed'); });
    vi.stubGlobal('fetch', fetch);
    try {
      const [item] = await normalizeItems([{
        id: 'arxiv-test', title: 'Paper', published: 1700000000,
        updated: 1700000000, crawlTimeMsec: '', timestampUsec: '', author: '',
        alternate: [], summary: { content: '', direction: 'ltr' },
        canonical: [{ href: 'https://arxiv.org/abs/2601.00001' }],
        categories: [], origin: { streamId: 'test-feed', title: 'Research', htmlUrl: '' },
      } satisfies InoreaderArticle], { networkEnrichment: false });
      expect(item).toMatchObject({ id: 'arxiv-test', category: 'research',
        publishedAt: new Date(1700000000 * 1000), sourceTitle: 'Research' });
      expect(fetch).not.toHaveBeenCalled();
      expect(getFeedConfig).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
