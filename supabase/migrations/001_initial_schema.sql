-- Hook Scout: Creator Radar — Initial Database Schema
-- Migration: 001_initial_schema.sql
-- All tables use gen_random_uuid() for PKs and include created_at timestamps.
-- Foreign keys use ON DELETE CASCADE so child records clean up with their parent.

-- Enable the pgcrypto extension for gen_random_uuid() if not already enabled.
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ============================================================
-- 1. scrapes
-- Raw TikTok video data fetched from Apify. This is the source
-- of truth for all downstream analysis and planning.
-- ============================================================
CREATE TABLE IF NOT EXISTS scrapes (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  hashtag_or_username  text        NOT NULL,
  creator_name         text,
  creator_handle       text,
  video_url            text,
  thumbnail_url        text,
  caption_text         text,
  view_count           bigint,
  like_count           bigint,
  comment_count        bigint,
  share_count          bigint,
  engagement_rate      numeric(5,2),
  posted_at            timestamptz,
  scraped_at           timestamptz NOT NULL DEFAULT now(),
  created_at           timestamptz NOT NULL DEFAULT now()
);

-- ============================================================
-- 2. analyses
-- Gemini-generated analysis for a single scraped video.
-- Stored as jsonb so the schema can evolve without migrations.
-- ============================================================
CREATE TABLE IF NOT EXISTS analyses (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  scrape_id   uuid        NOT NULL REFERENCES scrapes(id) ON DELETE CASCADE,
  analysis_json jsonb     NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ============================================================
-- 3. video_comments
-- Top comments fetched from Apify for a scraped video.
-- Used to feed context into the Gemini analysis prompt.
-- ============================================================
CREATE TABLE IF NOT EXISTS video_comments (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  scrape_id    uuid        NOT NULL REFERENCES scrapes(id) ON DELETE CASCADE,
  username     text,
  comment_text text,
  likes        int         NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- ============================================================
-- 4. content_plans
-- A weekly content plan container. One row per week.
-- Status transitions: generating → ready | error
-- ============================================================
CREATE TABLE IF NOT EXISTS content_plans (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  week_start     date        NOT NULL,
  status         text        NOT NULL DEFAULT 'generating'
                             CHECK (status IN ('generating', 'ready', 'error')),
  trend_summary  text,
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- ============================================================
-- 5. content_items
-- Individual post ideas that belong to a content plan.
-- day_of_week: 0 = Monday, 6 = Sunday (ISO weekday convention).
-- Status transitions: idea → scripted → filmed → posted
-- ============================================================
CREATE TABLE IF NOT EXISTS content_items (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id              uuid        NOT NULL REFERENCES content_plans(id) ON DELETE CASCADE,
  day_of_week          int         NOT NULL CHECK (day_of_week BETWEEN 0 AND 6),
  title                text        NOT NULL,
  format               text,
  hook_script          text,
  body_script          text,
  cta_script           text,
  caption              text,
  hashtags             text[],
  filming_notes        text,
  inspiration_creator  text,
  status               text        NOT NULL DEFAULT 'idea'
                                   CHECK (status IN ('idea', 'scripted', 'filmed', 'posted')),
  created_at           timestamptz NOT NULL DEFAULT now()
);

-- ============================================================
-- 6. user_settings
-- Single-tenant: one row per user/account. Stores the creator's
-- niche, tone, and content strategy configuration.
-- ============================================================
CREATE TABLE IF NOT EXISTS user_settings (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tiktok_handle        text,
  niche                text,
  tone                 text,
  inspiration_accounts text[],
  trending_hashtags    text[],
  content_pillars      text[],
  posts_per_week       int         NOT NULL DEFAULT 5,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

-- ============================================================
-- 7. shop_products
-- TikTok Shop product data scraped per niche.
-- Used to inform monetization recommendations.
-- ============================================================
CREATE TABLE IF NOT EXISTS shop_products (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  niche         text        NOT NULL,
  product_name  text,
  product_url   text,
  price         numeric(10,2),
  rating        numeric(3,2),
  review_count  int,
  scraped_at    timestamptz NOT NULL DEFAULT now()
);

-- ============================================================
-- INDEXES
-- Chosen for the specific query patterns in the edge functions:
--   - tiktok-scraper: WHERE hashtag_or_username = ? AND scraped_at > ?
--   - analyze-video: WHERE scrape_id = ?
--   - generate-weekly-plan: WHERE week_start = ?
-- ============================================================

-- tiktok-scraper cache lookup: exact match on query + recency filter
CREATE INDEX IF NOT EXISTS idx_scrapes_query_scraped
  ON scrapes (hashtag_or_username, scraped_at);

-- analyses lookup by parent scrape
CREATE INDEX IF NOT EXISTS idx_analyses_scrape_id
  ON analyses (scrape_id);

-- video_comments lookup by parent scrape
CREATE INDEX IF NOT EXISTS idx_video_comments_scrape_id
  ON video_comments (scrape_id);

-- content_items lookup by parent plan
CREATE INDEX IF NOT EXISTS idx_content_items_plan_id
  ON content_items (plan_id);

-- content_plans lookup by week — used to check for existing plans
CREATE INDEX IF NOT EXISTS idx_content_plans_week_start
  ON content_plans (week_start);

-- shop_products niche filter
CREATE INDEX IF NOT EXISTS idx_shop_products_niche
  ON shop_products (niche);

-- ============================================================
-- TRIGGER: auto-update updated_at on user_settings
-- ============================================================
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_user_settings_updated_at
  BEFORE UPDATE ON user_settings
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at_column();
