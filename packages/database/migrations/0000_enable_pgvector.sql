-- Custom migration: enable pgvector for local semantic retrieval (PRD §§3.2 and 6.1).
-- Full-text search is built into PostgreSQL and needs no extension.
CREATE EXTENSION IF NOT EXISTS vector;
