require('dotenv').config();
const pool = require('../src/db');

const SQL = `
  CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS matches (
    id TEXT PRIMARY KEY,
    team_a TEXT NOT NULL,
    team_b TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'live',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS balls (
    id SERIAL PRIMARY KEY,
    match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    innings INTEGER NOT NULL,
    over INTEGER NOT NULL,
    ball_in_over INTEGER NOT NULL,
    batter TEXT NOT NULL,
    bowler TEXT NOT NULL,
    runs INTEGER NOT NULL,
    extra_type TEXT NULL CHECK (extra_type IN ('wide', 'noball', 'bye', 'legbye')),
    extra_runs INTEGER NOT NULL DEFAULT 0,
    is_wicket BOOLEAN NOT NULL DEFAULT FALSE,
    is_legal BOOLEAN NOT NULL DEFAULT TRUE,
    commentary TEXT NULL,
    cycle INTEGER NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (match_id, seq)
  );

  -- Upgrade existing balls tables created in Phase 1 without losing data.
  ALTER TABLE balls ADD COLUMN IF NOT EXISTS cycle INTEGER NOT NULL DEFAULT 1;

  -- Speeds up ordered ball-by-ball reads for a match.
  CREATE INDEX IF NOT EXISTS idx_balls_match_seq ON balls (match_id, seq);

  CREATE TABLE IF NOT EXISTS predictions (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
    cycle INTEGER NOT NULL DEFAULT 1,
    innings INTEGER NOT NULL,
    over INTEGER NOT NULL,
    bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
    points INTEGER NULL,
    scored BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, match_id, cycle, innings, over)
  );

  -- Upgrade existing predictions tables from Phase 1 to scope uniqueness per cycle.
  ALTER TABLE predictions ADD COLUMN IF NOT EXISTS cycle INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE predictions DROP CONSTRAINT IF EXISTS predictions_user_id_match_id_innings_over_key;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_predictions_user_match_cycle_innings_over
    ON predictions (user_id, match_id, cycle, innings, over);
  CREATE INDEX IF NOT EXISTS idx_predictions_match_scored
    ON predictions (match_id, scored);

  CREATE TABLE IF NOT EXISTS chat_messages (
    id SERIAL PRIMARY KEY,
    match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE INDEX IF NOT EXISTS idx_chat_messages_match_id
    ON chat_messages (match_id, id);

  CREATE TABLE IF NOT EXISTS ai_daily_quota (
    provider TEXT NOT NULL DEFAULT 'gemini',
    quota_date TEXT NOT NULL,
    commentary_count INTEGER NOT NULL DEFAULT 0,
    moderation_count INTEGER NOT NULL DEFAULT 0,
    ask_count INTEGER NOT NULL DEFAULT 0,
    units_used DOUBLE PRECISION NOT NULL DEFAULT 0,
    commentary_units DOUBLE PRECISION NOT NULL DEFAULT 0,
    moderation_units DOUBLE PRECISION NOT NULL DEFAULT 0,
    ask_units DOUBLE PRECISION NOT NULL DEFAULT 0,
    provider_exhausted BOOLEAN NOT NULL DEFAULT FALSE,
    retry_until TIMESTAMPTZ NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (provider, quota_date)
  );

  -- Non-destructive upgrade for existing single-provider Gemini quota tables on production.
  ALTER TABLE ai_daily_quota ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'gemini';
  ALTER TABLE ai_daily_quota ADD COLUMN IF NOT EXISTS units_used DOUBLE PRECISION NOT NULL DEFAULT 0;
  ALTER TABLE ai_daily_quota ADD COLUMN IF NOT EXISTS commentary_units DOUBLE PRECISION NOT NULL DEFAULT 0;
  ALTER TABLE ai_daily_quota ADD COLUMN IF NOT EXISTS moderation_units DOUBLE PRECISION NOT NULL DEFAULT 0;
  ALTER TABLE ai_daily_quota ADD COLUMN IF NOT EXISTS ask_units DOUBLE PRECISION NOT NULL DEFAULT 0;

  DO $$
  BEGIN
    IF EXISTS (
      SELECT 1 FROM information_schema.table_constraints
      WHERE table_schema = 'public'
        AND table_name = 'ai_daily_quota'
        AND constraint_type = 'PRIMARY KEY'
        AND constraint_name = 'ai_daily_quota_pkey'
    ) AND (
      SELECT count(*) FROM information_schema.key_column_usage
      WHERE table_schema = 'public'
        AND table_name = 'ai_daily_quota'
        AND constraint_name = 'ai_daily_quota_pkey'
    ) = 1 THEN
      ALTER TABLE ai_daily_quota DROP CONSTRAINT ai_daily_quota_pkey;
      ALTER TABLE ai_daily_quota ADD CONSTRAINT ai_daily_quota_pkey PRIMARY KEY (provider, quota_date);
    END IF;
  END $$;

  CREATE TABLE IF NOT EXISTS ai_commentary_cache (
    id SERIAL PRIMARY KEY,
    cache_key TEXT NOT NULL,
    variation_index INTEGER NOT NULL DEFAULT 0,
    commentary TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'gemini',
    model TEXT NOT NULL,
    prompt_version TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (cache_key, variation_index)
  );

  ALTER TABLE ai_commentary_cache ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'gemini';

  CREATE INDEX IF NOT EXISTS idx_ai_commentary_cache_last_used
    ON ai_commentary_cache (last_used_at ASC);

  CREATE TABLE IF NOT EXISTS innings_summaries (
    id SERIAL PRIMARY KEY,
    match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
    cycle INTEGER NOT NULL,
    innings INTEGER NOT NULL CHECK (innings IN (1, 2)),
    batting_team TEXT NOT NULL,
    bowling_team TEXT NOT NULL,
    runs INTEGER NOT NULL,
    wickets INTEGER NOT NULL,
    legal_balls INTEGER NOT NULL,
    overs TEXT NOT NULL,
    run_rate DOUBLE PRECISION NOT NULL,
    target INTEGER NULL,
    result_text TEXT NULL,
    highlights JSONB NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('ai', 'fallback')),
    provider TEXT NULL,
    model TEXT NULL,
    status TEXT NOT NULL DEFAULT 'completed',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (match_id, cycle, innings)
  );

  CREATE INDEX IF NOT EXISTS idx_innings_summaries_match_cycle_innings
    ON innings_summaries (match_id, cycle DESC, innings DESC);

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, match_id, endpoint)
  );

  CREATE INDEX IF NOT EXISTS idx_push_subscriptions_match
    ON push_subscriptions (match_id);
`;

async function runMigration(targetPool = pool) {
  await targetPool.query(SQL);
}

async function migrate() {
  try {
    await runMigration(pool);
    console.log('Migration complete: all tables verified/created.');
  } catch (err) {
    console.error('Migration failed:', err.message);
    process.exitCode = 1;
  } finally {
    // Close the pool so the CLI script exits instead of hanging on open sockets.
    await pool.end();
  }
}

if (require.main === module) {
  void migrate();
}

module.exports = { SQL, runMigration };
