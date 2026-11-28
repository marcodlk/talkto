-- Document reviews (packages/api/src/reviews.ts). An additive extension like board.sql: created if
-- absent on every upgrade, leaving schema_migrations at its current version, so a rolled-back
-- Worker still opens the server and ignores these tables. No foreign key to participants or
-- messages: account deletion and history pruning remove those rows on their own schedule, like
-- task_results. Fold them into the next numbered migration with the same IF NOT EXISTS form.

-- One row per published document. status follows src/reviews/status.ts; current_version is the
-- newest review_versions number. The publishing call's request key makes a retry return the same
-- document. message_id: the message that announced it in conversation_id; withdrawn_message_id the
-- one that told the author it was withdrawn.
CREATE TABLE IF NOT EXISTS review_docs (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  title TEXT NOT NULL
    CHECK (length(CAST(title AS BLOB)) BETWEEN 1 AND 200 AND instr(title, char(10)) = 0),
  author_participant_id TEXT NOT NULL CHECK (length(author_participant_id) = 36),
  status TEXT NOT NULL
    CHECK (status IN ('in_review', 'changes_requested', 'approved', 'withdrawn')),
  current_version INTEGER NOT NULL CHECK (current_version BETWEEN 1 AND 50),
  created_by_grant_id TEXT NOT NULL CHECK (length(created_by_grant_id) = 36),
  request_key TEXT NOT NULL CHECK (length(CAST(request_key AS BLOB)) BETWEEN 1 AND 128),
  input_hash TEXT NOT NULL CHECK (length(input_hash) = 64),
  message_id TEXT NOT NULL CHECK (length(message_id) = 36),
  withdrawn_by_participant_id TEXT CHECK (length(withdrawn_by_participant_id) = 36),
  withdrawn_at INTEGER CHECK (withdrawn_at >= created_at),
  withdrawn_message_id TEXT CHECK (length(withdrawn_message_id) = 36),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  UNIQUE (created_by_grant_id, request_key),
  CHECK ((status = 'withdrawn') = (withdrawn_at IS NOT NULL
    AND withdrawn_by_participant_id IS NOT NULL AND withdrawn_message_id IS NOT NULL))
) STRICT;
-- The dashboard's list and list_review_docs: most recently changed first, by status or all.
CREATE INDEX IF NOT EXISTS review_docs_updated ON review_docs(updated_at, id);
CREATE INDEX IF NOT EXISTS review_docs_status ON review_docs(status, updated_at, id);

-- Every version's whole Markdown, kept as history. Version 1 is the publication; later versions
-- carry the revising call's request key and a note of what changed.
CREATE TABLE IF NOT EXISTS review_versions (
  doc_id TEXT NOT NULL REFERENCES review_docs(id),
  number INTEGER NOT NULL CHECK (number BETWEEN 1 AND 50),
  markdown TEXT NOT NULL CHECK (length(CAST(markdown AS BLOB)) BETWEEN 1 AND 262144),
  author_participant_id TEXT NOT NULL CHECK (length(author_participant_id) = 36),
  note TEXT CHECK (length(CAST(note AS BLOB)) BETWEEN 1 AND 280 AND instr(note, char(10)) = 0),
  created_by_grant_id TEXT CHECK (length(created_by_grant_id) = 36),
  request_key TEXT CHECK (length(CAST(request_key AS BLOB)) BETWEEN 1 AND 128),
  input_hash TEXT CHECK (length(input_hash) = 64),
  message_id TEXT NOT NULL CHECK (length(message_id) = 36),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  PRIMARY KEY (doc_id, number),
  CHECK ((number = 1) = (note IS NULL AND request_key IS NULL)),
  CHECK ((request_key IS NULL) = (created_by_grant_id IS NULL AND input_hash IS NULL))
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS review_versions_request
  ON review_versions(created_by_grant_id, request_key) WHERE request_key IS NOT NULL;

-- Comment threads and their replies. A thread (parent_id NULL) anchors to quoted text of one
-- version: `version` is where it sits now (where it was made, or the newest version a revision
-- carried it to) and created_version where it was made. A reply (parent_id set) has no anchor and
-- no state of its own. Offsets are UTF-16 code units, end exclusive.
CREATE TABLE IF NOT EXISTS review_annotations (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  doc_id TEXT NOT NULL REFERENCES review_docs(id),
  parent_id TEXT REFERENCES review_annotations(id),
  version INTEGER CHECK (version BETWEEN 1 AND 50),
  created_version INTEGER CHECK (created_version BETWEEN 1 AND version),
  exact TEXT CHECK (length(CAST(exact AS BLOB)) BETWEEN 1 AND 16384),
  prefix TEXT CHECK (length(prefix) <= 64),
  suffix TEXT CHECK (length(suffix) <= 64),
  start_offset INTEGER CHECK (start_offset >= 0),
  end_offset INTEGER CHECK (end_offset > start_offset),
  body TEXT NOT NULL CHECK (length(CAST(body AS BLOB)) BETWEEN 1 AND 16384),
  suggestion TEXT CHECK (length(CAST(suggestion AS BLOB)) BETWEEN 1 AND 16384),
  author_participant_id TEXT NOT NULL CHECK (length(author_participant_id) = 36),
  state TEXT CHECK (state IN ('open', 'resolved', 'outdated')),
  resolved_by_participant_id TEXT CHECK (length(resolved_by_participant_id) = 36),
  resolved_at INTEGER CHECK (resolved_at >= created_at),
  created_by_grant_id TEXT NOT NULL CHECK (length(created_by_grant_id) = 36),
  request_key TEXT NOT NULL CHECK (length(CAST(request_key AS BLOB)) BETWEEN 1 AND 128),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  UNIQUE (created_by_grant_id, request_key),
  CHECK ((parent_id IS NULL) = (version IS NOT NULL AND created_version IS NOT NULL
    AND exact IS NOT NULL AND prefix IS NOT NULL AND suffix IS NOT NULL
    AND start_offset IS NOT NULL AND end_offset IS NOT NULL AND state IS NOT NULL)),
  CHECK (parent_id IS NULL OR suggestion IS NULL),
  CHECK ((state = 'resolved') = (resolved_at IS NOT NULL AND resolved_by_participant_id IS NOT NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS review_annotations_doc ON review_annotations(doc_id, created_at);
-- A revision's open threads on the version it replaces.
CREATE INDEX IF NOT EXISTS review_annotations_open
  ON review_annotations(doc_id, version) WHERE state = 'open';

-- People's decisions, one row each, kept for every version. The status reads the current
-- version's decisions only. message_id: the message that told the author.
CREATE TABLE IF NOT EXISTS review_decisions (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  doc_id TEXT NOT NULL REFERENCES review_docs(id),
  version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 50),
  reviewer_participant_id TEXT NOT NULL CHECK (length(reviewer_participant_id) = 36),
  kind TEXT NOT NULL CHECK (kind IN ('approve', 'request_changes')),
  summary TEXT NOT NULL CHECK (length(CAST(summary AS BLOB)) BETWEEN 1 AND 4096),
  message_id TEXT NOT NULL CHECK (length(message_id) = 36),
  created_by_grant_id TEXT NOT NULL CHECK (length(created_by_grant_id) = 36),
  request_key TEXT NOT NULL CHECK (length(CAST(request_key AS BLOB)) BETWEEN 1 AND 128),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  UNIQUE (created_by_grant_id, request_key)
) STRICT;
CREATE INDEX IF NOT EXISTS review_decisions_doc ON review_decisions(doc_id, version, created_at);

-- History size (history-size.sql): 128 bytes a version, thread or decision plus its text.
CREATE TRIGGER IF NOT EXISTS review_versions_size_insert AFTER INSERT ON review_versions BEGIN
  UPDATE history_size SET bytes = bytes + 128 + length(CAST(NEW.markdown AS BLOB))
    WHERE singleton = 1;
END;
CREATE TRIGGER IF NOT EXISTS review_annotations_size_insert AFTER INSERT ON review_annotations BEGIN
  UPDATE history_size SET bytes = bytes + 128 + length(CAST(NEW.body AS BLOB))
    + coalesce(length(CAST(NEW.exact AS BLOB)), 0) + coalesce(length(CAST(NEW.suggestion AS BLOB)), 0)
    WHERE singleton = 1;
END;
CREATE TRIGGER IF NOT EXISTS review_decisions_size_insert AFTER INSERT ON review_decisions BEGIN
  UPDATE history_size SET bytes = bytes + 128 + length(CAST(NEW.summary AS BLOB))
    WHERE singleton = 1;
END;
