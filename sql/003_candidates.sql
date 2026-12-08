-- Learning loop: answers written by people (operators in Chatwoot, staff in the questionnaire)
-- wait here until someone reviews them and adds them to the knowledge base.
CREATE TABLE IF NOT EXISTS kb_candidates (
  id               BIGSERIAL PRIMARY KEY,
  origin           TEXT NOT NULL,            -- 'operator' | 'questionnaire'
  question         TEXT NOT NULL,            -- what the customer asked / the questionnaire question
  alt_question     TEXT NOT NULL DEFAULT '', -- e.g. the Russian version of the question
  answer           TEXT NOT NULL,            -- the person's answer, in their own words
  author           TEXT NOT NULL DEFAULT '',
  topic            TEXT NOT NULL DEFAULT '',
  ref              TEXT,                     -- Chatwoot conversation id or questionnaire question id
  status           TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'approved' | 'rejected'
  kb_id            TEXT,                     -- id given to the approved knowledge-base entry
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS kb_candidates_status ON kb_candidates(status);
-- One operator answer per handed-off conversation question.
CREATE UNIQUE INDEX IF NOT EXISTS kb_candidates_operator_ref ON kb_candidates(ref) WHERE origin = 'operator';
