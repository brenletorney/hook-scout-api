// Hook Scout — analyze-video Edge Function
// Deno / Supabase Edge Runtime
//
// Logic flow:
//   1. Validate input fields
//   2. Check video_comments table for cached comments for this scrape_id
//   3. On miss: call Apify comment scraper → insert top 50 comments
//   4. Calculate virality_score = view_count / days_since_posted
//   5. Build structured Gemini prompt (top 10 comments inline)
//   6. POST to Lovable AI gateway (Gemini model)
//   7. Handle 429 (rate limit) and 402 (credits exhausted) explicitly
//   8. Parse JSON from Gemini response
//   9. Upsert into analyses table
//  10. Return analysis JSON

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// ─── Types ────────────────────────────────────────────────────────────────────

interface RequestBody {
  scrape_id: string;
  creator_name: string;
  view_count: number;
  engagement_rate: number;
  caption_text: string;
  video_url: string;
  posted_at: string; // ISO timestamptz
  creator_handle: string;
  niche?: string;
  content_style?: string;
}

interface ApifyComment {
  uniqueId?: string;  // username
  text?: string;      // comment body
  diggCount?: number; // likes on comment
}

interface CommentInsert {
  scrape_id: string;
  username: string | null;
  comment_text: string | null;
  likes: number;
}

interface GeminiAnalysis {
  hook_analysis: { score: number; text: string };
  retention_tactics: string[];
  reward_loops: string[];
  virality_reason: string;
  pain_points: string[];
  audience_questions: string[];
  creative_brief: {
    concept: string;
    hook_script: string;
    body_script: string;
    cta_script: string;
    filming_notes: string;
  };
}

// ─── CORS ─────────────────────────────────────────────────────────────────────

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Days elapsed since a given ISO timestamp. Returns null if timestamp is invalid. */
function daysSince(isoDate: string): number | null {
  const ts = Date.parse(isoDate);
  if (isNaN(ts)) return null;
  return Math.max(1, Math.floor((Date.now() - ts) / (1000 * 60 * 60 * 24)));
}

/** Extract a JSON object from a Gemini response string that may contain prose around it. */
function extractJson(raw: string): GeminiAnalysis {
  // Gemini often wraps JSON in markdown code fences — strip them
  const fenceMatch = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const jsonStr = fenceMatch ? fenceMatch[1] : raw;

  // Find the first complete JSON object in the string
  const start = jsonStr.indexOf("{");
  const end = jsonStr.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error("No JSON object found in Gemini response");
  }

  return JSON.parse(jsonStr.slice(start, end + 1)) as GeminiAnalysis;
}

/**
 * Fetch comments from Apify for a given video URL.
 * Uses the TikTok comment scraper actor (same actor supports comment mode via input).
 * Returns up to 50 comments sorted by likes descending.
 */
async function fetchApifyComments(
  videoUrl: string,
  apifyToken: string,
): Promise<ApifyComment[]> {
  // Start a synchronous Apify run for comments
  const runRes = await fetch(
    `https://api.apify.com/v2/acts/GdWCkxBtKWOsKjdch/runs?token=${apifyToken}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        postURLs: [videoUrl],
        commentsMode: true,
        maxComments: 50,
      }),
    },
  );

  if (!runRes.ok) {
    throw new Error(`Apify comment run start failed: ${runRes.status}`);
  }

  const runBody = await runRes.json();
  const runId: string = runBody?.data?.id;
  if (!runId) throw new Error("Apify comment run returned no ID");

  // Poll until done
  const deadline = Date.now() + 90_000; // 90 second timeout for comments
  while (Date.now() < deadline) {
    const statusRes = await fetch(
      `https://api.apify.com/v2/acts/GdWCkxBtKWOsKjdch/runs/${runId}?token=${apifyToken}`,
    );
    if (!statusRes.ok) throw new Error(`Apify comment status check failed: ${statusRes.status}`);

    const statusBody = await statusRes.json();
    const status: string = statusBody?.data?.status ?? "";

    if (status === "SUCCEEDED") {
      const datasetId: string = statusBody?.data?.defaultDatasetId;
      const dataRes = await fetch(
        `https://api.apify.com/v2/datasets/${datasetId}/items?token=${apifyToken}&format=json&clean=true`,
      );
      if (!dataRes.ok) throw new Error(`Apify comment dataset fetch failed: ${dataRes.status}`);
      const items = (await dataRes.json()) as ApifyComment[];
      // Sort by likes descending, return top 50
      return items
        .sort((a, b) => (b.diggCount ?? 0) - (a.diggCount ?? 0))
        .slice(0, 50);
    }

    if (status === "FAILED" || status === "ABORTED" || status === "TIMED-OUT") {
      throw new Error(`Apify comment run ended with: ${status}`);
    }

    await new Promise((r) => setTimeout(r, 3_000));
  }

  throw new Error("Apify comment run timed out");
}

/** Build the structured Gemini analysis prompt. */
function buildGeminiPrompt(
  params: RequestBody,
  viralityScore: number,
  topComments: Array<{ comment_text: string | null; username: string | null }>,
): string {
  const commentLines = topComments
    .slice(0, 10)
    .map((c, i) => `  ${i + 1}. @${c.username ?? "unknown"}: ${c.comment_text ?? ""}`)
    .join("\n");

  return `Analyze this TikTok video and return a structured JSON response only — no prose before or after the JSON.

Video Details:
  Creator: ${params.creator_name} (@${params.creator_handle})
  Views: ${params.view_count?.toLocaleString()}, Engagement: ${params.engagement_rate}%
  Niche: ${params.niche ?? "unknown"}
  Content Style: ${params.content_style ?? "unknown"}
  Caption: ${params.caption_text}
  Virality Score (views/day): ${viralityScore.toFixed(0)}

Top Comments:
${commentLines || "  (no comments available)"}

Return ONLY valid JSON with this exact structure:
{
  "hook_analysis": {
    "score": <integer 1-10>,
    "text": "<explanation of the hook's effectiveness>"
  },
  "retention_tactics": ["<tactic 1>", "<tactic 2>", "..."],
  "reward_loops": ["<loop 1>", "<loop 2>", "..."],
  "virality_reason": "<single paragraph explaining why this video is performing well>",
  "pain_points": ["<pain point 1>", "<pain point 2>", "..."],
  "audience_questions": ["<question 1>", "<question 2>", "..."],
  "creative_brief": {
    "concept": "<the core idea to replicate>",
    "hook_script": "<opening 1-3 seconds script>",
    "body_script": "<mid-video content script>",
    "cta_script": "<call-to-action script>",
    "filming_notes": "<practical notes for filming this style>"
  }
}`;
}

/** Call the Lovable AI gateway (Gemini). Returns parsed analysis or throws. */
async function callGemini(
  prompt: string,
  apiKey: string,
): Promise<GeminiAnalysis> {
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
            "You are an expert TikTok content analyst. Always respond with valid JSON only — no markdown, no prose.",
        },
        { role: "user", content: prompt },
      ],
      temperature: 0.4,
      max_tokens: 2048,
    }),
  });

  if (res.status === 429) {
    throw Object.assign(new Error("Gemini rate limit reached. Please retry in a moment."), {
      code: "RATE_LIMITED",
      status: 429,
    });
  }

  if (res.status === 402) {
    throw Object.assign(new Error("AI gateway credits exhausted. Please top up your account."), {
      code: "CREDITS_EXHAUSTED",
      status: 402,
    });
  }

  if (!res.ok) {
    const errText = await res.text();
    console.error(`[analyze-video] Gemini error ${res.status}:`, errText);
    throw Object.assign(new Error(`Gemini returned ${res.status}`), {
      code: "GATEWAY_ERROR",
      status: 502,
    });
  }

  const body = await res.json();
  const rawContent: string = body?.choices?.[0]?.message?.content ?? "";

  if (!rawContent) {
    throw Object.assign(new Error("Gemini returned an empty response"), {
      code: "EMPTY_RESPONSE",
      status: 502,
    });
  }

  return extractJson(rawContent);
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
    console.error("[analyze-video] Missing required environment variables");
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

  const requiredFields: (keyof RequestBody)[] = [
    "scrape_id",
    "creator_name",
    "view_count",
    "engagement_rate",
    "caption_text",
    "video_url",
    "posted_at",
    "creator_handle",
  ];

  for (const field of requiredFields) {
    if (body[field] === undefined || body[field] === null || body[field] === "") {
      return new Response(
        JSON.stringify({ success: false, error: { code: "VALIDATION_ERROR", message: `Field "${field}" is required` } }),
        { status: 422, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
      );
    }
  }

  // Basic UUID check for scrape_id
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!UUID_RE.test(body.scrape_id)) {
    return new Response(
      JSON.stringify({ success: false, error: { code: "VALIDATION_ERROR", message: "scrape_id must be a valid UUID" } }),
      { status: 422, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
    );
  }

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

  try {
    // ── 1. Check if analysis already exists (avoid re-billing Gemini) ──────────
    const { data: existingAnalysis } = await supabase
      .from("analyses")
      .select("id, analysis_json")
      .eq("scrape_id", body.scrape_id)
      .maybeSingle();

    if (existingAnalysis) {
      console.log(`[analyze-video] Returning cached analysis for scrape ${body.scrape_id}`);
      return new Response(
        JSON.stringify({ success: true, data: existingAnalysis.analysis_json, source: "cache" }),
        { status: 200, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
      );
    }

    // ── 2. Check video_comments cache ─────────────────────────────────────────
    const { data: cachedComments, error: commentsError } = await supabase
      .from("video_comments")
      .select("username, comment_text, likes")
      .eq("scrape_id", body.scrape_id)
      .order("likes", { ascending: false });

    if (commentsError) {
      console.error("[analyze-video] Comment cache lookup failed:", commentsError);
      // Non-fatal — proceed with no comments
    }

    let comments: Array<{ username: string | null; comment_text: string | null; likes: number }> =
      cachedComments ?? [];

    // ── 3. Fetch comments from Apify on cache miss ────────────────────────────
    if (comments.length === 0) {
      console.log(`[analyze-video] Fetching comments for ${body.video_url}`);
      try {
        const apifyComments = await fetchApifyComments(body.video_url, APIFY_TOKEN);

        if (apifyComments.length > 0) {
          const commentInserts: CommentInsert[] = apifyComments.map((c) => ({
            scrape_id: body.scrape_id,
            username: c.uniqueId ?? null,
            comment_text: c.text ?? null,
            likes: c.diggCount ?? 0,
          }));

          const { error: commentInsertError } = await supabase
            .from("video_comments")
            .insert(commentInserts);

          if (commentInsertError) {
            // Non-fatal — log and continue with in-memory comments
            console.error("[analyze-video] Comment insert failed:", commentInsertError);
          }

          comments = commentInserts.map((c) => ({
            username: c.username,
            comment_text: c.comment_text,
            likes: c.likes,
          }));
        }
      } catch (commentErr) {
        const msg = commentErr instanceof Error ? commentErr.message : String(commentErr);
        // Non-fatal — log and proceed with analysis without comments
        console.warn("[analyze-video] Comment fetch failed (proceeding without):", msg);
      }
    } else {
      console.log(`[analyze-video] Using ${comments.length} cached comments`);
    }

    // ── 4. Calculate virality score ───────────────────────────────────────────
    const days = daysSince(body.posted_at) ?? 1;
    const viralityScore = (body.view_count ?? 0) / days;

    // ── 5. Build prompt and call Gemini ───────────────────────────────────────
    const prompt = buildGeminiPrompt(body, viralityScore, comments);

    let analysis: GeminiAnalysis;
    try {
      analysis = await callGemini(prompt, LOVABLE_AI_KEY);
    } catch (geminiErr) {
      const err = geminiErr as { code?: string; status?: number; message?: string };
      console.error("[analyze-video] Gemini call failed:", err.message);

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
        JSON.stringify({ success: false, error: { code: err.code ?? "GATEWAY_ERROR", message: err.message ?? "AI analysis failed" } }),
        { status: err.status ?? 502, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
      );
    }

    // ── 6. Save to analyses table ─────────────────────────────────────────────
    const { data: savedAnalysis, error: saveError } = await supabase
      .from("analyses")
      .insert({ scrape_id: body.scrape_id, analysis_json: analysis })
      .select("id")
      .single();

    if (saveError) {
      console.error("[analyze-video] Analysis save failed:", saveError);
      // Return the analysis even if we failed to persist — user should see results
      return new Response(
        JSON.stringify({
          success: true,
          data: analysis,
          source: "gemini",
          warning: "Analysis could not be saved to database",
        }),
        { status: 200, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
      );
    }

    console.log(`[analyze-video] Analysis saved (id: ${savedAnalysis?.id}) for scrape ${body.scrape_id}`);

    return new Response(
      JSON.stringify({ success: true, data: analysis, analysis_id: savedAnalysis?.id, source: "gemini" }),
      { status: 201, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[analyze-video] Unhandled error:", msg);
    return new Response(
      JSON.stringify({ success: false, error: { code: "INTERNAL_ERROR", message: "An unexpected error occurred" } }),
      { status: 500, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
    );
  }
});
