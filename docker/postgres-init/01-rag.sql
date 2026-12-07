-- Runs once, on the first start of an empty Postgres volume.
CREATE DATABASE rag;
\connect rag
CREATE EXTENSION IF NOT EXISTS vector;
