// Hook Scout — generate-weekly-plan Edge Function
// Deno / Supabase Edge Runtime
//
// Logic flow:
//   1.  Validate input: { week_start: ISO date string }
//   2.  Load user_settings (first row — single tenant)
//   3.  For each inspiration_account, check scrapes cache (30-day window)
//       → On miss: call Apify to scrape the account
//   4.  Delete any existing content_plan for this week_start
//   5.  Insert new content_plan with status "generating"
//   6.  Build Gemini prompt with scraped summaries and user preferences
//   7.  Call Gemini via Lovable AI gateway
//   8.  Validate inspiration_creator fields against allowed handles
//   9.  Insert content_items rows
//  10.  Update plan status to "ready"
//  11.  Return the full plan with items

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

// ─── Types ────────────────────────────────────────────────────────────────────

interface RequestBody {
  week_start: string; // ISO date, e.g. "2026-02-23"
}

interface UserSettings {
  id: string;
  tiktok_handle: string | null;
  niche: string | null;
  tone: string | null;
  inspiration_accounts: string[] | null;
  trending_hashtags: string[] | null;
  content_pillars: string[] | null;
  posts_per_week: number;
}

// Raw scrape row returned from Supabase
interface ScrapeRow {
  id: string;
  hashtag_or_username: string;
  creator_name: string | null;
  creator_handle: string | null;
  caption_text: string | null;
  view_count: number | null;
  like_count: number | null;
  engagement_rate: number | null;
  posted_at: string | null;
}

// Raw shape from Apify TikTok scraper
interface ApifyTikTokItem {
  authorMeta?: { name?: string; nickName?: string };
  videoUrl?: string;
  covers?: { default?: string };
  text?: string;
  playCount?: number;
  diggCount?: number;
  commentCount?: number;
  shareCount?: number;
  createTime?: number;
}

// Content item as returned by Gemini
interface GeminiContentItem {
  day_of_week: number;
  title: string;
  format: string;
  hook_script: string;
  body_script: string;
  cta_script: string;
  caption: string;
  hashtags: string[];
  filming_notes: string;
  inspiration_creator: string;
}

// Shape inserted into content_items table
interface ContentItemInsert extends GeminiContentItem {
  plan_id: string;
  status: "idea";
}

// ─── CORS ─────────────────────────────────────────────────────────────────────

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Validate that a string is an ISO date (YYYY-MM-DD). */
function isValidIsoDate(str: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(str) && !isNaN(Date.parse(str));
}

/** Safely compute engagement rate: ((likes + comments + shares) / views) * 100 */
function engagementRate(
  likes: number,
  comments: number,
  shares: number,
  views: number,
): number | null {
  if (!views) return null;
  const rate = ((likes + comments + shares) / views) * 100;
  return isFinite(rate) ? Math.round(rate * 100) / 100 : null;
}

/** Convert unix timestamp (seconds) to ISO string. */
function unixToIso(unix: number | undefined): string | null {
  if (!unix) return null;
  return new Date(unix * 1000).toISOString();
}

/** Extract a JSON array from a Gemini response string that may contain prose or fences. */
function extractJsonArray(raw: string): GeminiContentItem[] {
  const fenceMatch = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const jsonStr = fenceMatch ? fenceMatch[1] : raw;

  const start = jsonStr.indexOf("[");
  const end = jsonStr.lastIndexOf("]");
  if (start === -1 || end === -1) {
    throw new Error("No JSON array found in Gemini response");
  }

  return JSON.parse(jsonStr.slice(start, end + 1)) as GeminiContentItem[];
}

/**
 * Fetch fresh TikTok videos for a given handle from Apify.
 * Returns mapped ScrapeRow-shaped objects (without DB ids) ready for insert.
 */
async function fetchApifyForHandle(
  handle: string,
  apifyToken: string,
): Promise<Omit<ScrapeRow, "id">[]> {
  const cleanHandle = handle.replace(/^@/, "");

  const runRes = await fetch(
    `https://api.apify.com/v2/acts/GdWCkxBtKWOsKjdch/runs?token=${apifyToken}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        profiles: [cleanHandle],
        resultsPerPage: 20,
      }),
    },
  );

  if (!runRes.ok) {
    throw new Error(`Apify run start failed for @${cleanHandle}: ${runRes.status}`);
  }

  const runBody = await runRes.json();
  const runId: string = runBody?.data?.id;
  if (!runId) throw new Error(`Apify returned no run ID for @${cleanHandle}`);

  // Poll for completion
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const statusRes = await fetch(
      `https://api.apify.com/v2/acts/GdWCkxBtKWOsKjdch/runs/${runId}?token=${apifyToken}`,
    );
    if (!statusRes.ok) throw new Error(`Apify status check failed: ${statusRes.status}`);

    const statusBody = await statusRes.json();
    const status: string = statusBody?.data?.status ?? "";

    if (status === "SUCCEEDED") {
      const datasetId: string = statusBody?.data?.defaultDatasetId;
      const dataRes = await fetch(
        `https://api.apify.com/v2/datasets/${datasetId}/items?token=${apifyToken}&format=json&clean=true`,
      );
      if (!dataRes.ok) throw new Error(`Apify dataset fetch failed: ${dataRes.status}`);

      const items = (await dataRes.json()) as ApifyTikTokItem[];
      return items.map((item) => {
        const likes = item.diggCount ?? 0;
        const comments = item.commentCount ?? 0;
        const shares = item.shareCount ?? 0;
        const views = item.playCount ?? 0;
        return {
          hashtag_or_username: `@${cleanHandle}`,
          creator_name: item.authorMeta?.name ?? null,
          creator_handle: item.authorMeta?.nickName ?? null,
          caption_text: item.text ?? null,
          view_count: views || null,
          like_count: likes || null,
          engagement_rate: engagementRate(likes, comments, shares, views),
          posted_at: unixToIso(item.createTime),
        };
      });
    }

    if (status === "FAILED" || status === "ABORTED" || status === "TIMED-OUT") {
      throw new Error(`Apify run ended with: ${status} for @${cleanHandle}`);
    }

    await new Promise((r) => setTimeout(r, 3_000));
  }

  throw new Error(`Apify run timed out for @${cleanHandle}`);
}

/**
 * For a given inspiration account, return cached scrapes (30-day window) or
 * fetch fresh from Apify and insert into DB. Returns scrape rows.
 */
async function getScrapesForAccount(
  handle: string,
  supabase: SupabaseClient,
  apifyToken: string,
): Promise<ScrapeRow[]> {
  const normalizedHandle = handle.startsWith("@") ? handle.toLowerCase() : `@${handle.toLowerCase()}`;
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

  const { data: cached } = await supabase
    .from("scrapes")
    .select("id, hashtag_or_username, creator_name, creator_handle, caption_text, view_count, like_count, engagement_rate, posted_at")
    .eq("hashtag_or_username", normalizedHandle)
    .gte("scraped_at", cutoff);

  if (cached && cached.length > 0) {
    console.log(`[generate-weekly-plan] Cache hit for ${normalizedHandle} (${cached.length} rows)`);
    return cached as ScrapeRow[];
  }

  console.log(`[generate-weekly-plan] Cache miss for ${normalizedHandle} — fetching from Apify`);

  const fresh = await fetchApifyForHandle(normalizedHandle, apifyToken);

  if (fresh.length === 0) return [];

  const { data: inserted } = await supabase
    .from("scrapes")
    .insert(fresh.map((r) => ({ ...r, hashtag_or_username: normalizedHandle })))
    .select("id, hashtag_or_username, creator_name, creator_handle, caption_text, view_count, like_count, engagement_rate, posted_at");

  return (inserted ?? []) as ScrapeRow[];
}

/** Format scraped data into a compact summary string for the Gemini prompt. */
function buildScrapesSummary(scrapesByHandle: Map<string, ScrapeRow[]>): string {
  const lines: string[] = [];

  for (const [handle, rows] of scrapesByHandle.entries()) {
    if (rows.length === 0) continue;
    lines.push(`\n--- @${handle.replace(/^@/, "")} ---`);
    // Include top 5 videos sorted by view count
    const top = rows
      .filter((r) => r.view_count != null)
      .sort((a, b) => (b.view_count ?? 0) - (a.view_count ?? 0))
      .slice(0, 5);

    for (const row of top) {
      lines.push(
        `  Views: ${row.view_count?.toLocaleString() ?? "?"} | Engagement: ${row.engagement_rate ?? "?"}% | Caption: ${(row.caption_text ?? "").slice(0, 120)}`,
      );
    }
  }

  return lines.join("\n");
}

/** Build the Gemini prompt for weekly content plan generation. */
function buildPlanPrompt(
  settings: UserSettings,
  weekStart: string,
  scrapesSummary: string,
  allowedHandles: string[],
): string {
  const pillars = (settings.content_pillars ?? []).join(", ") || "not specified";
  const hashtags = (settings.trending_hashtags ?? []).join(" ") || "none";
  const allowedList = allowedHandles.join(", ");

  return `You are a TikTok content strategist. Create a weekly content plan.

Creator Profile:
  Handle: @${settings.tiktok_handle ?? "unknown"}
  Niche: ${settings.niche ?? "not specified"}
  Tone: ${settings.tone ?? "not specified"}
  Content Pillars: ${pillars}
  Trending Hashtags to Use: ${hashtags}
  Posts per week: ${settings.posts_per_week}

Trending content from inspiration accounts (use ONLY these as inspiration):
${scrapesSummary || "  (no data available)"}

IMPORTANT RULES:
1. Generate exactly ${settings.posts_per_week} content items.
2. The "inspiration_creator" field MUST be one of these exact handles (without @): ${allowedList}
3. Spread posts evenly across the week. day_of_week: 0=Monday, 6=Sunday.
4. Each item must feel native to TikTok and match the creator's niche and tone.
5. Return ONLY a valid JSON array — no prose, no markdown fences.

Generate ${settings.posts_per_week} content items for the week starting ${weekStart}.

Return ONLY this JSON array:
[
  {
    "day_of_week": <0-6>,
    "title": "<short descriptive title>",
    "format": "<Tutorial|Story|Trending|Duet|Review|POV|Transformation|Educational>",
    "hook_script": "<opening 1-3 seconds — the hook>",
    "body_script": "<mid-video content script>",
    "cta_script": "<call to action at the end>",
    "caption": "<full TikTok caption with emojis>",
    "hashtags": ["<hashtag1>", "<hashtag2>", "..."],
    "filming_notes": "<practical notes for filming>",
    "inspiration_creator": "<handle from the allowed list above — no @>"
  }
]`;
}

/** Call the Lovable AI gateway (Gemini). Returns parsed array or throws. */
async function callGemini(prompt: string, apiKey: string): Promise<GeminiContentItem[]> {
  const res = await fetch("https://ai.gateway.lovable.dev/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: "google/gemini-2.5-flash-preview",
      messages: [
        {
          role: "system",
          content:
            "You are an expert TikTok content strategist. Always respond with a valid JSON array only — no markdown, no prose.",
        },
        { role: "user", content: prompt },
      ],
      temperature: 0.7, // Slightly higher for creative content variation
      max_tokens: 4096,
    }),
  });

  if (res.status === 429) {
    throw Object.assign(
      new Error("Gemini rate limit reached. Please retry in a moment."),
      { code: "RATE_LIMITED", status: 429 },
    );
  }

  if (res.status === 402) {
    throw Object.assign(
      new Error("AI gateway credits exhausted. Please top up your account."),
      { code: "CREDITS_EXHAUSTED", status: 402 },
    );
  }

  if (!res.ok) {
    const errText = await res.text();
    console.error(`[generate-weekly-plan] Gemini error ${res.status}:`, errText);
    throw Object.assign(new Error(`Gemini returned ${res.status}`), { code: "GATEWAY_ERROR", status: 502 });
  }

  const body = await res.json();
  const rawContent: string = body?.choices?.[0]?.message?.content ?? "";

  if (!rawContent) {
    throw Object.assign(new Error("Gemini returned an empty response"), { code: "EMPTY_RESPONSE", status: 502 });
  }

  return extractJsonArray(rawContent);
}

// ─── Main handler ─────────────────────────────────────────────────────────────

serve(async (req: Request): Promise<Response> => {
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
  const LOVABLE_AI_KEY = Deno.env.get("LOVABLE_AI_KEY");
  const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
  const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  if (!APIFY_TOKEN || !LOVABLE_AI_KEY || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    console.error("[generate-weekly-plan] Missing required environment variables");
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

  if (!body.week_start || typeof body.week_start !== "string") {
    return new Response(
      JSON.stringify({ success: false, error: { code: "VALIDATION_ERROR", message: "week_start is required" } }),
      { status: 422, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
    );
  }

  if (!isValidIsoDate(body.week_start)) {
    return new Response(
      JSON.stringify({ success: false, error: { code: "VALIDATION_ERROR", message: "week_start must be a valid ISO date (YYYY-MM-DD)" } }),
      { status: 422, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
    );
  }

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

  // Keep a reference to the plan ID so we can update its status to "error" on failure
  let planId: string | null = null;

  try {
    // ── 1. Load user_settings (single-tenant: first row) ──────────────────────
    const { data: settingsRows, error: settingsError } = await supabase
      .from("user_settings")
      .select("*")
      .limit(1);

    if (settingsError) {
      console.error("[generate-weekly-plan] Failed to load user_settings:", settingsError);
      return new Response(
        JSON.stringify({ success: false, error: { code: "DB_ERROR", message: "Failed to load user settings" } }),
        { status: 500, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
      );
    }

    if (!settingsRows || settingsRows.length === 0) {
      return new Response(
        JSON.stringify({ success: false, error: { code: "NOT_FOUND", message: "No user settings found. Please complete onboarding." } }),
        { status: 404, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
      );
    }

    const settings = settingsRows[0] as UserSettings;
    const inspirationAccounts: string[] = settings.inspiration_accounts ?? [];

    if (inspirationAccounts.length === 0) {
      return new Response(
        JSON.stringify({ success: false, error: { code: "VALIDATION_ERROR", message: "No inspiration accounts configured. Please add at least one in your settings." } }),
        { status: 422, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
      );
    }

    // Build a normalized set of allowed handles (no @ prefix, lowercase) for validation
    const allowedHandles: string[] = inspirationAccounts.map((h) =>
      h.replace(/^@/, "").toLowerCase(),
    );

    // ── 2. Gather scrapes for each inspiration account ─────────────────────────
    const scrapesByHandle = new Map<string, ScrapeRow[]>();

    for (const account of inspirationAccounts) {
      try {
        const rows = await getScrapesForAccount(account, supabase, APIFY_TOKEN);
        const cleanHandle = account.replace(/^@/, "").toLowerCase();
        scrapesByHandle.set(cleanHandle, rows);
      } catch (scrapeErr) {
        const msg = scrapeErr instanceof Error ? scrapeErr.message : String(scrapeErr);
        // Non-fatal per account — log and continue with remaining accounts
        console.warn(`[generate-weekly-plan] Failed to get scrapes for ${account}:`, msg);
        scrapesByHandle.set(account.replace(/^@/, "").toLowerCase(), []);
      }
    }

    // ── 3. Delete any existing plan for this week (idempotent re-generation) ──
    const { error: deleteError } = await supabase
      .from("content_plans")
      .delete()
      .eq("week_start", body.week_start);

    if (deleteError) {
      console.error("[generate-weekly-plan] Failed to delete existing plan:", deleteError);
      // Non-fatal — attempt insert anyway; will create a duplicate if delete failed
    }

    // ── 4. Create new plan with status "generating" ────────────────────────────
    const { data: newPlan, error: planInsertError } = await supabase
      .from("content_plans")
      .insert({ week_start: body.week_start, status: "generating" })
      .select("id")
      .single();

    if (planInsertError || !newPlan) {
      console.error("[generate-weekly-plan] Failed to create content_plan:", planInsertError);
      return new Response(
        JSON.stringify({ success: false, error: { code: "DB_ERROR", message: "Failed to create content plan" } }),
        { status: 500, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
      );
    }

    planId = newPlan.id as string;
    console.log(`[generate-weekly-plan] Plan created (id: ${planId}) for week ${body.week_start}`);

    // ── 5. Build Gemini prompt ─────────────────────────────────────────────────
    const scrapesSummary = buildScrapesSummary(scrapesByHandle);
    const prompt = buildPlanPrompt(settings, body.week_start, scrapesSummary, allowedHandles);

    // ── 6. Call Gemini ─────────────────────────────────────────────────────────
    let rawItems: GeminiContentItem[];
    try {
      rawItems = await callGemini(prompt, LOVABLE_AI_KEY);
    } catch (geminiErr) {
      const err = geminiErr as { code?: string; status?: number; message?: string };
      console.error("[generate-weekly-plan] Gemini call failed:", err.message);

      // Mark plan as error before returning
      await supabase
        .from("content_plans")
        .update({ status: "error", trend_summary: `Generation failed: ${err.message}` })
        .eq("id", planId);

      if (err.code === "RATE_LIMITED") {
        return new Response(
          JSON.stringify({ success: false, error: { code: "RATE_LIMITED", message: err.message } }),
          { status: 429, headers: { ...CORS_HEADERS, "Content-Type": "application/json", "Retry-After": "30" } },
        );
      }
      if (err.code === "CREDITS_EXHAUSTED") {
        return new Response(
          JSON.stringify({ success: false, error: { code: "CREDITS_EXHAUSTED", message: err.message } }),
          { status: 402, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ success: false, error: { code: err.code ?? "GATEWAY_ERROR", message: err.message ?? "AI plan generation failed" } }),
        { status: err.status ?? 502, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
      );
    }

    // ── 7. Validate Gemini output ──────────────────────────────────────────────
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      await supabase
        .from("content_plans")
        .update({ status: "error", trend_summary: "Gemini returned no content items" })
        .eq("id", planId);
      return new Response(
        JSON.stringify({ success: false, error: { code: "INVALID_AI_RESPONSE", message: "AI returned no content items" } }),
        { status: 502, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
      );
    }

    // Security: reject any item whose inspiration_creator is not in the allowed list.
    // This prevents prompt injection from sneaking in unauthorized handles.
    const validItems = rawItems.filter((item) => {
      const handle = (item.inspiration_creator ?? "").replace(/^@/, "").toLowerCase();
      const isAllowed = allowedHandles.includes(handle);
      if (!isAllowed) {
        console.warn(
          `[generate-weekly-plan] Rejected item with unauthorized inspiration_creator: "${item.inspiration_creator}"`,
        );
      }
      return isAllowed;
    });

    if (validItems.length === 0) {
      await supabase
        .from("content_plans")
        .update({ status: "error", trend_summary: "All items failed validation (unauthorized inspiration_creator values)" })
        .eq("id", planId);
      return new Response(
        JSON.stringify({ success: false, error: { code: "VALIDATION_ERROR", message: "AI returned items with no valid inspiration_creator values" } }),
        { status: 422, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
      );
    }

    // Validate day_of_week is in range 0-6
    const sanitizedItems = validItems
      .filter((item) => {
        const dow = item.day_of_week;
        if (typeof dow !== "number" || dow < 0 || dow > 6) {
          console.warn(`[generate-weekly-plan] Skipping item with invalid day_of_week: ${dow}`);
          return false;
        }
        return true;
      })
      .map((item): ContentItemInsert => ({
        plan_id: planId as string,
        day_of_week: item.day_of_week,
        title: String(item.title ?? "Untitled"),
        format: String(item.format ?? ""),
        hook_script: String(item.hook_script ?? ""),
        body_script: String(item.body_script ?? ""),
        cta_script: String(item.cta_script ?? ""),
        caption: String(item.caption ?? ""),
        hashtags: Array.isArray(item.hashtags) ? item.hashtags.map(String) : [],
        filming_notes: String(item.filming_notes ?? ""),
        inspiration_creator: item.inspiration_creator.replace(/^@/, "").toLowerCase(),
        status: "idea",
      }));

    // ── 8. Insert content items ────────────────────────────────────────────────
    const { data: insertedItems, error: itemsError } = await supabase
      .from("content_items")
      .insert(sanitizedItems)
      .select();

    if (itemsError) {
      console.error("[generate-weekly-plan] content_items insert failed:", itemsError);
      await supabase
        .from("content_plans")
        .update({ status: "error", trend_summary: "Failed to save content items" })
        .eq("id", planId);
      return new Response(
        JSON.stringify({ success: false, error: { code: "DB_INSERT_ERROR", message: "Failed to save content items" } }),
        { status: 500, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
      );
    }

    // ── 9. Build trend summary for the plan row ────────────────────────────────
    const topAccountsUsed = [
      ...new Set(sanitizedItems.map((i) => `@${i.inspiration_creator}`)),
    ].join(", ");
    const trendSummary = `Generated ${sanitizedItems.length} posts for week of ${body.week_start}. Inspired by: ${topAccountsUsed}.`;

    // ── 10. Update plan status to "ready" ─────────────────────────────────────
    const { error: updateError } = await supabase
      .from("content_plans")
      .update({ status: "ready", trend_summary: trendSummary })
      .eq("id", planId);

    if (updateError) {
      console.error("[generate-weekly-plan] Failed to update plan status:", updateError);
      // Non-fatal — items were inserted, return success with a warning
    }

    console.log(`[generate-weekly-plan] Plan ${planId} is ready with ${insertedItems?.length ?? 0} items`);

    return new Response(
      JSON.stringify({
        success: true,
        data: {
          plan: {
            id: planId,
            week_start: body.week_start,
            status: "ready",
            trend_summary: trendSummary,
          },
          items: insertedItems ?? sanitizedItems,
        },
      }),
      { status: 201, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[generate-weekly-plan] Unhandled error:", msg);

    // Best-effort: mark plan as error if we have a planId
    if (planId) {
      await supabase
        .from("content_plans")
        .update({ status: "error", trend_summary: `Unexpected error: ${msg}` })
        .eq("id", planId)
        .catch(() => {/* ignore secondary error */});
    }

    return new Response(
      JSON.stringify({ success: false, error: { code: "INTERNAL_ERROR", message: "An unexpected error occurred" } }),
      { status: 500, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
    );
  }
});
