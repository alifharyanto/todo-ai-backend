-- 001_movie_user_data.sql: Data tontonan per akun (watchlist, rating/like, progres durasi)

CREATE TABLE IF NOT EXISTS user_movie_watchlist (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv', 'anime')),
  media_id INTEGER NOT NULL,
  item_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, media_type, media_id)
);

CREATE INDEX IF NOT EXISTS idx_user_movie_watchlist_user_created
  ON user_movie_watchlist (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS user_movie_ratings (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv', 'anime')),
  media_id INTEGER NOT NULL,
  rating TEXT NOT NULL CHECK (rating IN ('dislike', 'like', 'love')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, media_type, media_id)
);

CREATE INDEX IF NOT EXISTS idx_user_movie_ratings_user
  ON user_movie_ratings (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS user_movie_progress (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  media_id TEXT NOT NULL,
  entry_json JSONB NOT NULL,
  last_updated BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, media_id)
);

CREATE INDEX IF NOT EXISTS idx_user_movie_progress_user_updated
  ON user_movie_progress (user_id, last_updated DESC);

CREATE TABLE IF NOT EXISTS user_movie_settings (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  language TEXT NOT NULL DEFAULT 'id' CHECK (language IN ('id', 'en')),
  theme TEXT NOT NULL DEFAULT 'dark' CHECK (theme IN ('dark', 'light')),
  hero_auto_rotate BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_movie_personalization (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'skipped')),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  selected_genres JSONB NOT NULL DEFAULT '[]'::jsonb,
  status_messages JSONB NOT NULL DEFAULT '[]'::jsonb,
  ai_shelves JSONB NOT NULL DEFAULT '[]'::jsonb,
  ai_provider TEXT,
  ai_model TEXT,
  ai_summary TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE user_movie_personalization
  ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT TRUE;
