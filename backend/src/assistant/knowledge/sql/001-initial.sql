-- Explicit knowledge migration: not part of automatic application migrations.
-- Install vector's extension files in the PostgreSQL 15 image before applying.
CREATE EXTENSION IF NOT EXISTS vector;
CREATE SCHEMA IF NOT EXISTS assistant_knowledge;
CREATE TABLE IF NOT EXISTS assistant_knowledge.releases (
  id text PRIMARY KEY CHECK (id ~ '^[a-f0-9]{64}$'),
  corpus_hash text NOT NULL,
  profile jsonb NOT NULL,
  profile_hash text NOT NULL,
  chunk_count integer NOT NULL CHECK (chunk_count > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS assistant_knowledge.chunks (
  release_id text NOT NULL REFERENCES assistant_knowledge.releases(id) ON DELETE CASCADE,
  id text NOT NULL,
  article_id text NOT NULL,
  title text NOT NULL,
  heading text NOT NULL,
  body text NOT NULL,
  topics text[] NOT NULL,
  routes jsonb NOT NULL,
  audience text NOT NULL CHECK (audience = 'public'),
  content_hash text NOT NULL,
  embedding_dimensions integer NOT NULL CHECK (embedding_dimensions BETWEEN 8 AND 3072),
  embedding vector NOT NULL CHECK (vector_dims(embedding) = embedding_dimensions),
  search tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', title), 'A') ||
    setweight(to_tsvector('english', heading), 'B') ||
    setweight(to_tsvector('english', body), 'C')
  ) STORED,
  PRIMARY KEY (release_id, id)
);
CREATE INDEX IF NOT EXISTS knowledge_search_gin ON assistant_knowledge.chunks USING gin(search);
-- Exact cosine search is sufficient for the initial small corpus; no ANN index yet.
CREATE TABLE IF NOT EXISTS assistant_knowledge.active (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  release_id text NOT NULL REFERENCES assistant_knowledge.releases(id),
  activated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS assistant_knowledge.embedding_cache (
  profile_hash text NOT NULL,
  input_hash text NOT NULL,
  dimensions integer NOT NULL CHECK (dimensions BETWEEN 8 AND 3072),
  embedding vector NOT NULL CHECK (vector_dims(embedding) = dimensions),
  PRIMARY KEY (profile_hash, input_hash)
);
REVOKE ALL ON SCHEMA assistant_knowledge FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA assistant_knowledge FROM PUBLIC;
