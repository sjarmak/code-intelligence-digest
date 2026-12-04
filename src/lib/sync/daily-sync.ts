/**
 * Hourly sync strategy: fetch last 4 hours of items (fixed window)
 *
 * Features:
 * - Always fetches last 4 hours regardless of database state (reliable)
 * - Server-side filtering via `ot` parameter minimizes API calls
 * - Database handles deduplication (INSERT OR REPLACE / ON CONFLICT)
 * - Post-processing handles decomposition, categorization, etc.
 * - Resumable if interrupted by rate limits (429 errors from Inoreader)
 * - Tracks progress and continuation tokens
 * - Relies on Inoreader's 429 errors for rate limiting (no internal counting)
 *
 * Why 4 hours?
 * - Since we sync hourly, 4 hours provides overlap to catch items even if one sync fails
 * - Overlap prevents gaps while still being efficient
 * - Server-side filtering means we only get items from that window
 * - Smaller window = fewer items per sync = faster processing
 */

import { createInoreaderClient } from "../inoreader/client";
import { normalizeItems } from "../pipeline/normalize";
import { categorizeItems } from "../pipeline/categorize";
import { decomposeFeedItems } from "../pipeline/decompose";
import { saveItems, getNewestItemTimestamp } from "../db/items";
import { computeAndSaveScoresForItems } from "../pipeline/compute-scores";
import {
  mergeDegradationSummaries,
  type DegradationSummary,
} from "../observability/degradation";
import { logger } from "../logger";
import { Category, FeedItem } from "../model";
import { getDbClient } from "../db/driver";
import { getCachedUserId, setCachedUserId } from "../db/index";
import { incrementApiCalls } from "../db/api-budget";
import { syncResearchFromADS } from "./ads-research-sync";
import { findUnknownFeeds, forceRefreshFeedsCache } from "../../config/feeds";
import {
  getCircuitState,
  recordSyncFailure,
  resetSyncBackoff,
} from "./sync-backoff";

interface SyncStateRow {
  id: string;
  continuation_token: string | null;
  items_processed: number;
  calls_used: number;
  started_at: number;
  last_updated_at: number;
  status: string;
  error: string | null;
}

const VALID_CATEGORIES: Category[] = [
  "newsletters",
  "podcasts",
  "tech_articles",
  "ai_news",
  "ai_dev",
  "product_news",
  "community",
  "research",
  "marketing",
];

const SYNC_ID = "daily-sync";
// Inoreader supports up to 1000 items per request - use max to minimize API calls
const STREAM_PAGE_SIZE = 1000;

/**
 * Load existing sync state (if resuming)
 * Exported for use in cron job to check/manage pause state
 */
export async function loadSyncState(): Promise<SyncStateRow | null> {
  try {
    const client = await getDbClient();
    const result = await client.query("SELECT * FROM sync_state WHERE id = $1", [
      SYNC_ID,
    ]);

    if (result.rows.length === 0) {
      return null;
    }

    const row = result.rows[0] as unknown as SyncStateRow;
    return row;
  } catch (error) {
    logger.error("[DAILY-SYNC] Failed to load sync state", error);
    return null;
  }
}

/**
 * Save sync state (for resumability)
 */
async function saveSyncState(data: {
  continuationToken?: string | null;
  itemsProcessed: number;
  callsUsed: number;
  status: "in_progress" | "completed" | "paused";
  error?: string;
}): Promise<void> {
  try {
    const client = await getDbClient();
    const now = Math.floor(Date.now() / 1000);

    const sql = `
      INSERT INTO sync_state
      (id, continuation_token, items_processed, calls_used, started_at, last_updated_at, status, error)
      VALUES ($1, $2, $3, $4, $5, EXTRACT(EPOCH FROM NOW())::INTEGER, $6, $7)
      ON CONFLICT (id) DO UPDATE SET
        continuation_token = EXCLUDED.continuation_token,
        items_processed = EXCLUDED.items_processed,
        calls_used = EXCLUDED.calls_used,
        last_updated_at = EXTRACT(EPOCH FROM NOW())::INTEGER,
        status = EXCLUDED.status,
        error = EXCLUDED.error
    `;

    await client.run(sql, [
      SYNC_ID,
      data.continuationToken || null,
      data.itemsProcessed,
      data.callsUsed,
      now,
      data.status,
      data.error || null,
    ]);

    logger.debug("[DAILY-SYNC] Saved sync state", data);
  } catch (error) {
    logger.error("[DAILY-SYNC] Failed to save sync state", error);
  }
}

/**
 * Clear sync state when completed or to recover from pause state
 */
export async function clearSyncState(): Promise<void> {
  try {
    const client = await getDbClient();
    const sql = "DELETE FROM sync_state WHERE id = $1";
    await client.run(sql, [SYNC_ID]);
    logger.info("[DAILY-SYNC] Cleared sync state (sync complete)");
  } catch (error) {
    logger.warn(
      "[DAILY-SYNC] Could not clear sync state",
      error as Record<string, unknown>,
    );
  }
}

export async function runDailySync(options?: {
  lookbackDays?: number;
  forceLookback?: boolean;
  window?: { since: number; until: number };
  maxPages?: number;
  pageSize?: number;
  maxRawItems?: number;
  maxProcessedItems?: number;
  sourceOnly?: boolean;
  strictPersistence?: boolean;
}): Promise<{
  success: boolean;
  itemsAdded: number;
  apiCallsUsed: number;
  categoriesProcessed: Category[];
  resumed: boolean;
  paused: boolean;
  error?: string;
  rawItemsFetched?: number;
  processedItems?: number;
  exhausted?: boolean;
  incomplete?: boolean;
}> {
  logger.info("[DAILY-SYNC] Starting daily sync (fetch newer items)");

  const client = createInoreaderClient(options?.strictPersistence);
  let totalItemsAdded = 0;
  let rawItemsFetched = 0;
  let processedItems = 0;
  let callsUsed = 0; // Tracked locally and in database budget
  const categoriesProcessed: Category[] = [];
  const isCatchup = !!options?.lookbackDays;
  const lookbackDays = options?.lookbackDays;
  const forceLookback = options?.forceLookback ?? false;

  // Load existing state (if resuming)
  // Explicit local polls always replay their fixed window from page one. A
  // legacy continuation has no source/window binding and cannot prove coverage.
  const existingState = options?.window ? null : await loadSyncState();
  const resumed = !!existingState && existingState.status === "paused";
  let continuation = existingState?.continuation_token || undefined;

  let researchItemsAdded = 0;
  let researchItemsScored = 0;

  try {
    // Sync research from ADS instead of Inoreader
    const adsToken = process.env.ADS_API_TOKEN;

    if (adsToken && !options?.sourceOnly) {
      try {
        logger.info("[DAILY-SYNC] Syncing research papers from ADS...");
        const researchResult = await syncResearchFromADS(adsToken);
        researchItemsAdded = researchResult.itemsAdded;
        researchItemsScored = researchResult.itemsScored;
        logger.info(
          `[DAILY-SYNC] ADS research sync: ${researchItemsAdded} items added, ${researchItemsScored} scored`,
        );

        // Add research to categories processed
        if (
          researchItemsAdded > 0 &&
          !categoriesProcessed.includes("research")
        ) {
          categoriesProcessed.push("research");
        }
      } catch (error) {
        logger.error(
          "[DAILY-SYNC] ADS research sync failed (continuing with Inoreader sync)",
          error,
        );
      }
    }

    // Circuit breaker: after repeated Inoreader failures (auth/config or 429),
    // back off instead of hammering the API every hour. Auto-recovers once the
    // backoff window elapses (see ./sync-backoff). ADS research above runs
    // independently and is unaffected by the Inoreader circuit.
    const circuit = await getCircuitState(SYNC_ID);
    if (circuit.open) {
      const retryAtIso = new Date(circuit.nextRetryAt * 1000).toISOString();
      logger.warn(
        `[DAILY-SYNC] Circuit open after ${circuit.attempts} consecutive failure(s); skipping Inoreader fetch until ${retryAtIso}`,
      );
      return {
        success: false,
        itemsAdded: totalItemsAdded + researchItemsAdded,
        apiCallsUsed: callsUsed,
        categoriesProcessed,
        resumed,
        paused: true,
        error: `Sync backing off after ${circuit.attempts} consecutive failure(s); next attempt at ${retryAtIso}`,
      };
    }

    // Get user ID (cached, no API call if available)
    let userId: string | null = await getCachedUserId();

    if (!userId) {
      logger.debug("[DAILY-SYNC] User ID not cached. Fetching from API...");
      try {
        const userInfo = (await client.getUserInfo()) as
          | Record<string, unknown>
          | undefined;
        userId = (userInfo?.userId || userInfo?.id) as string | null;

        if (!userId) {
          throw new Error("Could not determine user ID from Inoreader");
        }

        // Cache it for future syncs
        await setCachedUserId(userId);
        logger.info("[DAILY-SYNC] Cached user ID for future syncs");

        callsUsed++;
        await incrementApiCalls(1);
      } catch (error) {
        // If getUserInfo fails (e.g., 429 error), handle based on error type
        const errorMsg = error instanceof Error ? error.message : String(error);
        logger.error(`[DAILY-SYNC] Failed to fetch user info: ${errorMsg}`);

        // Check if it's a 429 (rate limit) or other error
        const isRateLimit =
          errorMsg.includes("429") ||
          errorMsg.includes("rate limit") ||
          errorMsg.includes("Too Many Requests");

        if (isRateLimit) {
          // Rate limits are transient: record a failure (exponential backoff via
          // the circuit breaker) and exit cleanly. The hourly cron retries once
          // the backoff window elapses — no manual recovery needed.
          await recordSyncFailure(SYNC_ID, "429 (user-info)");
          logger.warn(
            `[DAILY-SYNC] Rate limit hit (429). Exiting cleanly; circuit breaker governs retry. Attempt ${totalItemsAdded > 0 ? "had some progress" : "was fresh"}.`,
          );
          return {
            success: false,
            itemsAdded: totalItemsAdded,
            apiCallsUsed: callsUsed,
            categoriesProcessed,
            resumed,
            paused: false, // Don't pause - circuit breaker governs retry timing
            error: `Rate limit (429). Backing off before next attempt.`,
          };
        }

        // For permanent errors (auth, config, etc), record a failure so the
        // circuit breaker backs off; recovery is automatic once the backoff
        // window elapses (no manual clear required).
        await recordSyncFailure(SYNC_ID, `user-info: ${errorMsg}`);
        logger.error(`[DAILY-SYNC] Permanent error, backing off sync: ${errorMsg}`);
        if (!options?.window) {
          await saveSyncState({
            continuationToken: continuation,
            itemsProcessed: totalItemsAdded,
            callsUsed,
            status: "paused",
            error: `Failed to fetch user info: ${errorMsg}. Backing off; will retry automatically.`,
          });
        }
        return {
          success: false,
          itemsAdded: totalItemsAdded,
          apiCallsUsed: callsUsed,
          categoriesProcessed,
          resumed,
          paused: true,
          error: `Failed to fetch user info: ${errorMsg}`,
        };
      }
    } else {
      logger.debug("[DAILY-SYNC] Using cached user ID");
    }

    // Determine sync time window
    // Using `nt` (newer than) for server-side filtering - Inoreader only returns items newer than this
    // Key insight: use the newest item timestamp to avoid gaps when syncs are delayed/blocked
    let syncSinceTimestamp: number;
    let reason: string;

    // Get newest item timestamp first - used in both modes
    const newestItemTimestamp = options?.window ? null : await getNewestItemTimestamp();
    const DEFAULT_WINDOW_HOURS = 4;
    const defaultTimestamp = Math.floor(
      (Date.now() - DEFAULT_WINDOW_HOURS * 60 * 60 * 1000) / 1000,
    );

    if (options?.window) {
      syncSinceTimestamp = options.window.since;
      reason = "explicit bounded source window";
    } else if (isCatchup && lookbackDays) {
      // Catch-up mode: SMART catch-up that avoids re-fetching existing items
      // Only go back further than newestItemTimestamp if there's actually a gap
      // Unless forceLookback=true, which bypasses the optimization (for re-categorizing)
      const lookbackTimestamp = Math.floor(
        (Date.now() - lookbackDays * 24 * 60 * 60 * 1000) / 1000,
      );

      if (forceLookback) {
        // Force mode: re-fetch all items from lookback period (expensive, for re-categorizing)
        syncSinceTimestamp = lookbackTimestamp;
        reason = `last ${lookbackDays} days (FORCE mode - re-fetching all items)`;
        logger.warn(
          `[DAILY-SYNC] Force catch-up: will re-fetch ALL items from last ${lookbackDays} days (expensive!)`,
        );
      } else if (
        newestItemTimestamp &&
        newestItemTimestamp > lookbackTimestamp
      ) {
        // We have items newer than the lookback - use newest item timestamp instead
        // This prevents re-fetching thousands of existing items
        syncSinceTimestamp = newestItemTimestamp - 60; // 60s buffer
        const hoursAgo = (Date.now() / 1000 - syncSinceTimestamp) / 3600;
        reason = `since newest item (${hoursAgo.toFixed(1)}h ago) - catch-up mode but DB has recent items`;
        logger.info(
          `[DAILY-SYNC] Catch-up requested ${lookbackDays}d but DB has items from ${hoursAgo.toFixed(1)}h ago - using smart sync`,
        );
      } else {
        // No items in lookback period - do full catch-up
        syncSinceTimestamp = lookbackTimestamp;
        reason = `last ${lookbackDays} days (catch-up mode, no recent items in DB)`;
      }
    } else {
      // Normal mode: fetch items newer than our newest item (with fallback)
      // This ensures no gaps even if syncs are blocked for hours
      const MAX_LOOKBACK_DAYS = 7; // Safety limit to avoid massive catch-ups
      const maxLookbackTimestamp = Math.floor(
        (Date.now() - MAX_LOOKBACK_DAYS * 24 * 60 * 60 * 1000) / 1000,
      );

      if (newestItemTimestamp && newestItemTimestamp > maxLookbackTimestamp) {
        // Use newest item timestamp (subtract 60s buffer for edge cases)
        syncSinceTimestamp = newestItemTimestamp - 60;
        const hoursAgo = (Date.now() / 1000 - syncSinceTimestamp) / 3600;
        reason = `since last sync (${hoursAgo.toFixed(1)}h ago, server-side nt filter)`;
      } else if (newestItemTimestamp) {
        // Newest item is older than max lookback - use max lookback to avoid huge catch-up
        syncSinceTimestamp = maxLookbackTimestamp;
        reason = `last ${MAX_LOOKBACK_DAYS} days (capped, server-side nt filter)`;
      } else {
        // No items yet - use default window
        syncSinceTimestamp = defaultTimestamp;
        reason = `last ${DEFAULT_WINDOW_HOURS} hours (first sync, server-side nt filter)`;
      }
    }

    const allItemsStreamId = `user/${userId}/state/com.google/all`;

    logger.info(
      `[DAILY-SYNC] Fetching items ${reason} (${new Date(syncSinceTimestamp * 1000).toISOString()})`,
    );

    let batchNumber = 0;
    let hasMoreItems = true;
    const allItemsToScore: FeedItem[] = [];
    let totalScoresComputed = 0;
    // Per-scoring-call degradation summaries (bd-sgo), rolled up into the
    // completion summary so a degraded daily sync is visible at a glance rather
    // than only as scattered per-batch warns.
    const scoringDegradations: DegradationSummary[] = [];

    while (hasMoreItems) {
      const remainingRaw = (options?.maxRawItems ?? Infinity) - rawItemsFetched;
      if (batchNumber >= (options?.maxPages ?? Infinity) || remainingRaw <= 0) {
        return { success: false, itemsAdded: totalItemsAdded + researchItemsAdded,
          apiCallsUsed: callsUsed, categoriesProcessed, resumed, paused: false,
          rawItemsFetched, processedItems, exhausted: false, incomplete: true,
          error: "Source pagination limit reached before exhaustion" };
      }
      batchNumber++;

      logger.debug(
        `[DAILY-SYNC] Fetching batch ${batchNumber}${continuation ? " (continuation)" : ""} (${callsUsed} calls used so far)`,
      );

      try {
        // Fetch batch - use `ot` for server-side filtering (only items NEWER than timestamp)
        // Note: Inoreader's naming is counterintuitive:
        //   - `ot` = "older than" = exclude items older than this = return items PUBLISHED AFTER this time
        //   - `nt` = "newer than" = exclude items newer than this = return items PUBLISHED BEFORE this time
        // We want items NEWER than syncSinceTimestamp, so we use `ot`
        const requestedSize = Math.min(options?.pageSize ?? STREAM_PAGE_SIZE, remainingRaw);
        const response = await client.getStreamContents(allItemsStreamId, {
          n: requestedSize,
          continuation,
          ot: syncSinceTimestamp,
          nt: options?.window?.until,
        });

        callsUsed++;
        await incrementApiCalls(1);

        rawItemsFetched += response.items.length;
        if (((options?.pageSize !== undefined || options?.maxRawItems !== undefined) && response.items.length > requestedSize)
          || rawItemsFetched > (options?.maxRawItems ?? Infinity)) {
          return { success: false, itemsAdded: totalItemsAdded + researchItemsAdded,
            apiCallsUsed: callsUsed, categoriesProcessed, resumed, paused: false,
            rawItemsFetched, processedItems, exhausted: false, incomplete: true,
            error: "Source exceeded requested raw-item limit" };
        }
        if (response.items.length === 0 && !response.continuation) {
          logger.info("[DAILY-SYNC] No more items to fetch (empty response)");
          hasMoreItems = false;
          break;
        }

        // Check for unknown feeds on first batch - auto-refresh cache if new subscriptions detected
        if (batchNumber === 1 && !options?.sourceOnly) {
          const streamIds = response.items
            .map((item) => item.origin?.streamId)
            .filter((id): id is string => !!id);
          const uniqueStreamIds = [...new Set(streamIds)];
          const unknownFeeds = await findUnknownFeeds(uniqueStreamIds);

          if (unknownFeeds.length > 0) {
            logger.info(
              `[DAILY-SYNC] Detected ${unknownFeeds.length} unknown feeds - refreshing feeds cache`,
              {
                unknownFeeds: unknownFeeds.slice(0, 5), // Log first 5
              },
            );

            try {
              const refreshResult = await forceRefreshFeedsCache();
              callsUsed++; // forceRefreshFeedsCache makes 1 API call
              await incrementApiCalls(1);

              logger.info(
                `[DAILY-SYNC] Feeds cache refreshed: ${refreshResult.total} total, ${refreshResult.newFeeds.length} new`,
              );
            } catch (refreshError) {
              logger.warn(
                "[DAILY-SYNC] Failed to refresh feeds cache, continuing with existing cache",
                {
                  error: refreshError,
                },
              );
            }
          }
        }

        // Normalize, decompose newsletters, and categorize
        let items = await normalizeItems(response.items, { networkEnrichment: !options?.sourceOnly });
        items = decomposeFeedItems(items);
        items = categorizeItems(items);
        if (processedItems + items.length > (options?.maxProcessedItems ?? Infinity)) {
          // Never save a sliced page or advance past its unsaved remainder.
          return { success: false, itemsAdded: totalItemsAdded + researchItemsAdded,
            apiCallsUsed: callsUsed, categoriesProcessed, resumed, paused: false,
            rawItemsFetched, processedItems, exhausted: false, incomplete: true,
            error: "Expanded page exceeds processed-item limit" };
        }

        // Server-side `ot` filter + DB deduplication (ON CONFLICT) handle filtering.
        // No client-side timestamp filter needed — it previously caused items to be
        // silently discarded when crawlTimeMsec diverged from the DB created_at used
        // to compute the sync window.
        logger.info(
          `[DAILY-SYNC] Batch ${batchNumber}: ${response.items.length} raw -> ${items.length} processed items`,
        );

        // Save and score by category
        for (const category of VALID_CATEGORIES) {
          const categoryItems = items.filter((i) => i.category === category);
          if (categoryItems.length === 0) continue;

          try {
            await saveItems(categoryItems);
            totalItemsAdded += categoryItems.length;

            if (!categoriesProcessed.includes(category)) {
              categoriesProcessed.push(category);
            }

            // Score items immediately after saving
            try {
              logger.debug(
                `[DAILY-SYNC] Batch ${batchNumber}: scoring ${categoryItems.length} items immediately after save...`,
              );
              if (!options?.sourceOnly) {
                const batchScoreResult = await computeAndSaveScoresForItems(categoryItems);
                totalScoresComputed += batchScoreResult.totalScored;
                scoringDegradations.push(batchScoreResult.degradation);
              }
            } catch (scoreError) {
              logger.error(
                `[DAILY-SYNC] Batch ${batchNumber}: Failed to score items (will retry at end)`,
                scoreError,
              );
              allItemsToScore.push(...categoryItems);
            }
          } catch (error) {
            logger.error(`[DAILY-SYNC] Failed to save ${category}`, error);
            if (options?.strictPersistence) throw error;
          }
        }
        processedItems += items.length;

        // Save progress
        continuation = response.continuation || undefined;
        if (!options?.window) {
          await saveSyncState({
            continuationToken: continuation,
            itemsProcessed: totalItemsAdded,
            callsUsed,
            status: continuation ? "in_progress" : "completed",
          });
        }

        hasMoreItems = !!continuation && continuation.length > 0;
      } catch (error) {
        // Check if it's a 429 (rate limit) error
        const errorMsg = error instanceof Error ? error.message : String(error);
        const isRateLimit =
          errorMsg.includes("429") ||
          errorMsg.includes("rate limit") ||
          errorMsg.includes("Too Many Requests");

        if (isRateLimit) {
          // Rate limits are transient: record a failure (exponential backoff via
          // the circuit breaker) and exit cleanly. The persisted continuation
          // token lets the next run resume mid-stream rather than restart.
          await recordSyncFailure(SYNC_ID, "429 (stream)");
          logger.warn(
            `[DAILY-SYNC] Rate limit reached (429). Exiting cleanly; circuit breaker governs retry.`,
          );
          logger.info(
            `[DAILY-SYNC] Made progress: ${totalItemsAdded} items added, ${callsUsed} API calls used`,
          );

          // Persist the continuation token so the next run resumes mid-stream.
          if (continuation && !options?.window) {
            await saveSyncState({
              continuationToken: continuation,
              itemsProcessed: totalItemsAdded,
              callsUsed,
              status: "in_progress",
              error: "Rate limited - will resume from continuation token",
            });
          }

          return {
            success: false,
            itemsAdded: totalItemsAdded,
            apiCallsUsed: callsUsed,
            categoriesProcessed,
            resumed,
            paused: false, // Don't pause - circuit breaker governs retry timing
            error: `Rate limit (429) after ${totalItemsAdded} items. Backing off before next attempt.`,
          };
        }

        // For other errors, re-throw to be handled by caller
        throw error;
      }
    }

    // Score any remaining items that weren't scored during batch processing
    let scoresComputed = totalScoresComputed;
    if (allItemsToScore.length > 0) {
      logger.info(
        `[DAILY-SYNC] Computing relevance scores for ${allItemsToScore.length} remaining items...`,
      );
      try {
        const scoreResult = await computeAndSaveScoresForItems(allItemsToScore);
        scoresComputed += scoreResult.totalScored;
        scoringDegradations.push(scoreResult.degradation);
        logger.info(
          `[DAILY-SYNC] Computed and saved scores for ${scoreResult.totalScored} remaining items across ${scoreResult.categoriesScored.length} categories`,
        );
      } catch (error) {
        logger.error(
          `[DAILY-SYNC] Failed to compute scores for remaining items (items still saved)`,
          error,
        );
      }
    } else {
      logger.info(
        `[DAILY-SYNC] All items were scored during batch processing - no remaining items to score`,
      );
    }

    // Sync completed: close the circuit breaker and clear continuation state.
    await resetSyncBackoff(SYNC_ID);
    if (!options?.window) await clearSyncState();

    const avgItemsPerCall =
      totalItemsAdded > 0 ? (totalItemsAdded / callsUsed).toFixed(1) : "0";
    const totalItemsIncludingResearch = totalItemsAdded + researchItemsAdded;
    const totalScoresIncludingResearch = scoresComputed + researchItemsScored;

    logger.info(
      `[DAILY-SYNC] Complete: ${totalItemsIncludingResearch} items (${totalItemsAdded} from Inoreader, ${researchItemsAdded} from ADS), ${totalScoresIncludingResearch} scored, ${categoriesProcessed.length} categories, ${callsUsed} API calls (${avgItemsPerCall} items/call)`,
    );

    // Sync-level rollup of silent scoring fallbacks (bd-sgo). Each scoring call
    // already warns per batch; this surfaces the aggregate so an operator sees
    // how many items got non-semantic (pseudo-embedding / neutral) scores.
    const scoringDegradation = mergeDegradationSummaries(scoringDegradations);
    if (scoringDegradation.degraded) {
      logger.warn(
        `[DAILY-SYNC] Scoring degraded: ${scoringDegradation.total} fallback(s) — ` +
          `${scoringDegradation.pseudoEmbedding} pseudo-embedding, ` +
          `${scoringDegradation.neutralScore} neutral-score`,
        { degradation: scoringDegradation },
      );
    }

    return {
      success: true,
      itemsAdded: totalItemsAdded + researchItemsAdded,
      apiCallsUsed: callsUsed,
      categoriesProcessed,
      resumed,
      paused: false,
      rawItemsFetched,
      processedItems,
      exhausted: true,
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);

    // Check if it's a rate limit error
    const isRateLimit =
      errorMsg.includes("429") ||
      errorMsg.includes("rate limit") ||
      errorMsg.includes("Too Many Requests");
    const pauseError = isRateLimit
      ? "Rate limit reached (429). Will resume automatically."
      : errorMsg;

    // Record the failure so the circuit breaker backs off; the persisted
    // continuation token (saved below) lets the next run resume mid-stream.
    await recordSyncFailure(SYNC_ID, isRateLimit ? "429 (unhandled)" : errorMsg);
    if (!options?.window) {
      await saveSyncState({
        continuationToken: continuation,
        itemsProcessed: totalItemsAdded,
        callsUsed,
        status: "paused",
        error: pauseError,
      });
    }

    logger.error("[DAILY-SYNC] Sync failed", error);

    return {
      success: false,
      itemsAdded: totalItemsAdded,
      apiCallsUsed: callsUsed,
      categoriesProcessed,
      resumed,
      paused: isRateLimit,
      error: pauseError,
      rawItemsFetched,
      processedItems,
      exhausted: false,
    };
  }
}
