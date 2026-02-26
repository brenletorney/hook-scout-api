// Hook Scout — tiktok-scraper Edge Function
// Deno / Supabase Edge Runtime
//
// Logic flow:
//   1. Validate input: { query: string, days?: number }
//   2. Check scrapes table for a cache hit (same query, scraped_at within 48 h)
//   3. If cache hit: return cached rows (optionally filtered by days param on posted_at)
//   4. On miss: detect @ (username) vs # (hashtag), call Apify actor synchronously
//   5. Map Apify fields → scrapes schema, calculate engagement_rate, convert timestamps
//   6. Filter by `days` param if provided
//   7. Insert mapped rows into scrapes table
//   8. Return inserted rows

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// ─── Types ───────────────────────────────────────────────────────────────────

interface RequestBody {
  query: string;
  days?: number;
}

// Raw shape returned by the Apify TikTok scraper actor dataset
interface ApifyTikTokItem {
  authorMeta?: {
    name?: string;
    nickName?: string;
  };
  videoUrl?: string;
  covers?: {
    default?: string;
  };
  text?: string;
  playCount?: number;
  diggCount?: number;
  commentCount?: number;
  shareCount?: number;
  createTime?: number; // unix timestamp (seconds)
}

// Shape we insert into the scrapes table
interface ScrapeInsert {
  hashtag_or_username: string;
  creator_name: string | null;
  creator_handle: string | null;
  video_url: string | null;
  thumbnail_url: string | null;
  caption_text: string | null;
  view_count: number | null;
  like_count: number | null;
  comment_count: number | null;
  share_count: number | null;
  engagement_rate: number | null;
  posted_at: string | null; // ISO timestamptz
}

// ─── CORS headers — required for browser clients ─────────────────────────────

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Round a float to 2 decimal places, returning null if the value is NaN or not finite. */
function safeEngagementRate(
  likes: number,
  comments: number,
  shares: number,
  views: number,
): number | null {
  if (!views || views === 0) return null;
  const rate = ((likes + comments + shares) / views) * 100;
  if (!isFinite(rate)) return null;
  return Math.round(rate * 100) / 100;
}

/** Convert a unix timestamp (seconds) to an ISO timestamptz string. */
function unixToIso(unix: number | undefined): string | null {
  if (!unix) return null;
  return new Date(unix * 1000).toISOString();
}

/** Map a single Apify result item to the scrapes insert shape. */
function mapApifyItem(item: ApifyTikTokItem, query: string): ScrapeInsert {
  const likes = item.diggCount ?? 0;
  const comments = item.commentCount ?? 0;
  const shares = item.shareCount ?? 0;
  const views = item.playCount ?? 0;

  return {
    hashtag_or_username: query,
    creator_name: item.authorMeta?.name ?? null,
    creator_handle: item.authorMeta?.nickName ?? null,
    video_url: item.videoUrl ?? null,
    thumbnail_url: item.covers?.default ?? null,
    caption_text: item.text ?? null,
    view_count: views || null,
    like_count: likes || null,
    comment_count: comments || null,
    share_count: shares || null,
    engagement_rate: safeEngagementRate(likes, comments, shares, views),
    posted_at: unixToIso(item.createTime),
  };
}

/**
 * Build the Apify actor run input body.
 * Actor: GdWCkxBtKWOsKjdch (clockworks/tiktok-scraper or equivalent)
 */
function buildApifyInput(query: string): Record<string, unknown> {
  const isUsername = query.startsWith("@");

  if (isUsername) {
    // Strip leading @ — Apify expects the bare handle
    return {
      profiles: [query.replace(/^@/, "")],
      resultsPerPage: 30,
    };
  }

  // Hashtag — strip leading # if present
  return {
    hashtags: [query.replace(/^#/, "")],
    resultsPerPage: 30,
  };
}

/**
 * Poll the Apify run status until it finishes (SUCCEEDED or FAILED).
 * Returns the dataset items on success.
 * Throws with a descriptive message on failure or timeout.
 */
async function pollApifyRun(
  runId: string,
  token: string,
  maxWaitMs = 120_000,
  intervalMs = 3_000,
): Promise<ApifyTikTokItem[]> {
  const deadline = Date.now() + maxWaitMs;

  while (Date.now() < deadline) {
    const statusRes = await fetch(
      `https://api.apify.com/v2/acts/GdWCkxBtKWOsKjdch/runs/${runId}?token=${token}`,
    );

    if (!statusRes.ok) {
      throw new Error(`Apify status check failed: ${statusRes.status}`);
    }

    const statusBody = await statusRes.json();
    const status: string = statusBody?.data?.status ?? "";

    if (status === "SUCCEEDED") {
      const datasetId: string = statusBody?.data?.defaultDatasetId;
      if (!datasetId) throw new Error("Apify run succeeded but returned no dataset ID");

      const dataRes = await fetch(
        `https://api.apify.com/v2/datasets/${datasetId}/items?token=${token}&format=json&clean=true`,
      );
      if (!dataRes.ok) {
        throw new Error(`Apify dataset fetch failed: ${dataRes.status}`);
      }
      return (await dataRes.json()) as ApifyTikTokItem[];
    }

    if (status === "FAILED" || status === "ABORTED" || status === "TIMED-OUT") {
      throw new Error(`Apify run ended with status: ${status}`);
    }

    // Still RUNNING or READY — wait before polling again
    await new Promise((r) => setTimeout(r, intervalMs));
  }

  throw new Error("Apify run timed out after waiting 2 minutes");
}

// ─── Main handler ─────────────────────────────────────────────────────────────

serve(async (req: Request): Promise<Response> => {
  // Handle CORS preflight
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (req.method !== "POST") {
    return new Response(
      JSON.stringify({ success: false, error: { code: "METHOD_NOT_ALLOWED", message: "Use POST" } }),
      { status: 405, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
    );
  }

  // ── Env validation ──────────────────────────────────────────────────────────
  const APIFY_TOKEN = Deno.env.get("APIFY_TOKEN");
  const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
  const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  if (!APIFY_TOKEN || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    console.error("[tiktok-scraper] Missing required environment variables");
    return new Response(
      JSON.stringify({ success: false, error: { code: "CONFIGURATION_ERROR", message: "Server misconfiguration" } }),
      { status: 500, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
    );
  }

  // ── Parse and validate input ────────────────────────────────────────────────
  let body: RequestBody;
  try {
    body = await req.json();
  } catch {
    return new Response(
      JSON.stringify({ success: false, error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }),
      { status: 400, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
    );
  }

  const { query, days } = body;

  if (!query || typeof query !== "string" || query.trim() === "") {
    return new Response(
      JSON.stringify({ success: false, error: { code: "VALIDATION_ERROR", message: "query is required and must be a non-empty string" } }),
      { status: 422, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
    );
  }

  if (days !== undefined && (typeof days !== "number" || days < 1 || days > 365)) {
    return new Response(
      JSON.stringify({ success: false, error: { code: "VALIDATION_ERROR", message: "days must be a number between 1 and 365" } }),
      { status: 422, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
    );
  }

  const normalizedQuery = query.trim().toLowerCase();

  // ── Supabase client (service role — bypasses RLS) ───────────────────────────
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

  try {
    // ── 1. Cache check: rows for this query scraped within the last 48 hours ──
    const cutoff = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();

    const { data: cached, error: cacheError } = await supabase
      .from("scrapes")
      .select("*")
      .eq("hashtag_or_username", normalizedQuery)
      .gte("scraped_at", cutoff);

    if (cacheError) {
      console.error("[tiktok-scraper] Cache lookup failed:", cacheError);
      // Non-fatal — fall through to a fresh fetch
    }

    if (cached && cached.length > 0) {
      console.log(`[tiktok-scraper] Cache hit for "${normalizedQuery}" (${cached.length} rows)`);

      // Apply optional days filter on posted_at
      let rows = cached;
      if (days) {
        const postCutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
        rows = cached.filter(
          (r) => r.posted_at && r.posted_at >= postCutoff,
        );
      }

      return new Response(
        JSON.stringify({ success: true, data: rows, source: "cache" }),
        { status: 200, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
      );
    }

    // ── 2. Cache miss — call Apify ────────────────────────────────────────────
    console.log(`[tiktok-scraper] Cache miss for "${normalizedQuery}" — calling Apify`);

    const apifyInput = buildApifyInput(normalizedQuery);

    const runRes = await fetch(
      `https://api.apify.com/v2/acts/GdWCkxBtKWOsKjdch/runs?token=${APIFY_TOKEN}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(apifyInput),
      },
    );

    if (!runRes.ok) {
      const errText = await runRes.text();
      console.error(`[tiktok-scraper] Apify run start failed: ${runRes.status}`, errText);
      return new Response(
        JSON.stringify({ success: false, error: { code: "APIFY_ERROR", message: `Apify returned ${runRes.status}` } }),
        { status: 502, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
      );
    }

    const runBody = await runRes.json();
    const runId: string = runBody?.data?.id;

    if (!runId) {
      console.error("[tiktok-scraper] Apify response missing run ID", runBody);
      return new Response(
        JSON.stringify({ success: false, error: { code: "APIFY_ERROR", message: "Apify did not return a run ID" } }),
        { status: 502, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
      );
    }

    // ── 3. Poll until the run finishes and fetch dataset ─────────────────────
    let apifyItems: ApifyTikTokItem[];
    try {
      apifyItems = await pollApifyRun(runId, APIFY_TOKEN);
    } catch (pollErr) {
      const msg = pollErr instanceof Error ? pollErr.message : String(pollErr);
      console.error("[tiktok-scraper] Apify polling error:", msg);
      return new Response(
        JSON.stringify({ success: false, error: { code: "APIFY_TIMEOUT", message: msg } }),
        { status: 502, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
      );
    }

    if (!apifyItems || apifyItems.length === 0) {
      return new Response(
        JSON.stringify({ success: true, data: [], source: "apify", message: "No results found for this query" }),
        { status: 200, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
      );
    }

    // ── 4. Map Apify items → scrapes schema ───────────────────────────────────
    let mapped: ScrapeInsert[] = apifyItems.map((item) => mapApifyItem(item, normalizedQuery));

    // ── 5. Apply optional days filter before insert ───────────────────────────
    if (days) {
      const postCutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
      mapped = mapped.filter((r) => r.posted_at && r.posted_at >= postCutoff);
    }

    if (mapped.length === 0) {
      return new Response(
        JSON.stringify({ success: true, data: [], source: "apify", message: "No results within the requested date range" }),
        { status: 200, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
      );
    }

    // ── 6. Insert into scrapes table ──────────────────────────────────────────
    const { data: inserted, error: insertError } = await supabase
      .from("scrapes")
      .insert(mapped)
      .select();

    if (insertError) {
      console.error("[tiktok-scraper] Insert failed:", insertError);
      return new Response(
        JSON.stringify({ success: false, error: { code: "DB_INSERT_ERROR", message: "Failed to save scrape results" } }),
        { status: 500, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
      );
    }

    console.log(`[tiktok-scraper] Inserted ${inserted?.length ?? 0} rows for "${normalizedQuery}"`);

    return new Response(
      JSON.stringify({ success: true, data: inserted, source: "apify" }),
      { status: 201, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[tiktok-scraper] Unhandled error:", msg);
    return new Response(
      JSON.stringify({ success: false, error: { code: "INTERNAL_ERROR", message: "An unexpected error occurred" } }),
      { status: 500, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
    );
  }
});
