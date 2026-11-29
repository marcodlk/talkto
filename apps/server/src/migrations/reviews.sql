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
-- The dashboard's list and list_review_docs: newest first, by status or all. Paged on when a
-- review was published, which never changes, so a page never skips or repeats one.
DROP INDEX IF EXISTS review_docs_updated;
DROP INDEX IF EXISTS review_docs_status;
CREATE INDEX IF NOT EXISTS review_docs_created ON review_docs(created_at, id);
CREATE INDEX IF NOT EXISTS review_docs_status_created ON review_docs(status, created_at, id);

-- Every version's whole body, kept as history: its Markdown, or for an HTML version the manifest of
-- its files (JSON: the entry page and each file's path, type, size and SHA-256). The files' bytes
-- live in the deployment's bucket under reviews/<server>/<sha256> (reviews/files.ts), never here.
-- bytes: the Markdown's or the files' total size. Version 1 is the publication; later versions
-- carry the revising call's request key and a note of what changed.
CREATE TABLE IF NOT EXISTS review_versions (
  doc_id TEXT NOT NULL REFERENCES review_docs(id),
  number INTEGER NOT NULL CHECK (number BETWEEN 1 AND 50),
  markdown TEXT CHECK (length(CAST(markdown AS BLOB)) BETWEEN 1 AND 262144),
  site TEXT CHECK (json_valid(site) AND length(CAST(site AS BLOB)) <= 131072),
  bytes INTEGER NOT NULL CHECK (bytes BETWEEN 1 AND 5242880),
  author_participant_id TEXT NOT NULL CHECK (length(author_participant_id) = 36),
  note TEXT CHECK (length(CAST(note AS BLOB)) BETWEEN 1 AND 280 AND instr(note, char(10)) = 0),
  created_by_grant_id TEXT CHECK (length(created_by_grant_id) = 36),
  request_key TEXT CHECK (length(CAST(request_key AS BLOB)) BETWEEN 1 AND 128),
  input_hash TEXT CHECK (length(input_hash) = 64),
  message_id TEXT NOT NULL CHECK (length(message_id) = 36),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  PRIMARY KEY (doc_id, number),
  CHECK ((markdown IS NULL) <> (site IS NULL)),
  CHECK ((number = 1) = (note IS NULL AND request_key IS NULL)),
  CHECK ((request_key IS NULL) = (created_by_grant_id IS NULL AND input_hash IS NULL))
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS review_versions_request
  ON review_versions(created_by_grant_id, request_key) WHERE request_key IS NOT NULL;

-- Submitted reviews: one reviewer's comments and replies, published at once, and what they decided
-- (kind comment decides nothing). The status reads the current version's decisions only.
-- message_id: the one message that told the author.
CREATE TABLE IF NOT EXISTS review_submissions (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  doc_id TEXT NOT NULL REFERENCES review_docs(id),
  version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 50),
  reviewer_participant_id TEXT NOT NULL CHECK (length(reviewer_participant_id) = 36),
  kind TEXT NOT NULL CHECK (kind IN ('comment', 'request_changes', 'approve')),
  summary TEXT CHECK (length(CAST(summary AS BLOB)) BETWEEN 1 AND 4096),
  comments INTEGER NOT NULL CHECK (comments >= 0),
  replies INTEGER NOT NULL CHECK (replies >= 0),
  message_id TEXT NOT NULL CHECK (length(message_id) = 36),
  created_by_grant_id TEXT NOT NULL CHECK (length(created_by_grant_id) = 36),
  request_key TEXT NOT NULL CHECK (length(CAST(request_key AS BLOB)) BETWEEN 1 AND 128),
  input_hash TEXT NOT NULL CHECK (length(input_hash) = 64),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  UNIQUE (created_by_grant_id, request_key)
) STRICT;
CREATE INDEX IF NOT EXISTS review_submissions_doc ON review_submissions(doc_id, version, created_at);

-- Published comment threads and their replies, each from one submission. A thread (parent_id
-- NULL) anchors to quoted text of one version, on an HTML version of one page: `version` is where
-- it sits now (where it was made, or the newest version a revision carried it to) and
-- created_version where it was made. html_anchor: the page viewer's own record of where it sits.
-- target (JSON, NULL on text): a comment on an element of a page or a box on a picture, with the
-- SHA-256 of the file it showed; exact then holds its label, prefix and suffix are empty.
-- A reply (parent_id set) has no anchor and no state of its own. Offsets are UTF-16 code units,
-- end exclusive; on a page both are 0 when the quote is not in the page's own text.
CREATE TABLE IF NOT EXISTS review_annotations (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  doc_id TEXT NOT NULL REFERENCES review_docs(id),
  parent_id TEXT REFERENCES review_annotations(id),
  submission_id TEXT NOT NULL REFERENCES review_submissions(id),
  version INTEGER CHECK (version BETWEEN 1 AND 50),
  created_version INTEGER CHECK (created_version BETWEEN 1 AND version),
  page TEXT CHECK (length(page) BETWEEN 1 AND 200),
  exact TEXT CHECK (length(CAST(exact AS BLOB)) BETWEEN 1 AND 16384),
  prefix TEXT CHECK (length(prefix) <= 64),
  suffix TEXT CHECK (length(suffix) <= 64),
  start_offset INTEGER CHECK (start_offset >= 0),
  end_offset INTEGER CHECK (end_offset >= start_offset),
  html_anchor TEXT CHECK (length(CAST(html_anchor AS BLOB)) BETWEEN 1 AND 16384),
  target TEXT CHECK (json_valid(target) AND length(CAST(target AS BLOB)) <= 8192),
  body TEXT NOT NULL CHECK (length(CAST(body AS BLOB)) BETWEEN 1 AND 16384),
  suggestion TEXT CHECK (length(CAST(suggestion AS BLOB)) BETWEEN 1 AND 16384),
  author_participant_id TEXT NOT NULL CHECK (length(author_participant_id) = 36),
  state TEXT CHECK (state IN ('open', 'resolved', 'outdated')),
  resolved_by_participant_id TEXT CHECK (length(resolved_by_participant_id) = 36),
  resolved_at INTEGER CHECK (resolved_at >= created_at),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  CHECK ((parent_id IS NULL) = (version IS NOT NULL AND created_version IS NOT NULL
    AND exact IS NOT NULL AND prefix IS NOT NULL AND suffix IS NOT NULL
    AND start_offset IS NOT NULL AND end_offset IS NOT NULL AND state IS NOT NULL)),
  CHECK (parent_id IS NULL OR (suggestion IS NULL AND page IS NULL AND html_anchor IS NULL
    AND target IS NULL)),
  CHECK ((state = 'resolved') = (resolved_at IS NOT NULL AND resolved_by_participant_id IS NOT NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS review_annotations_doc ON review_annotations(doc_id, created_at);
-- A revision's open threads on the version it replaces.
CREATE INDEX IF NOT EXISTS review_annotations_open
  ON review_annotations(doc_id, version) WHERE state = 'open';

-- A reviewer's unsubmitted drafts: comments shaped like a thread (anchored to the version they were
-- written on) or replies to a published thread (parent_id). Only their author reads them; a
-- submission moves them into review_annotations and deletes them, in one transaction. Their text
-- changes until then, so they count toward the history size only once published.
CREATE TABLE IF NOT EXISTS review_drafts (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  doc_id TEXT NOT NULL REFERENCES review_docs(id),
  author_participant_id TEXT NOT NULL CHECK (length(author_participant_id) = 36),
  parent_id TEXT REFERENCES review_annotations(id),
  version INTEGER CHECK (version BETWEEN 1 AND 50),
  page TEXT CHECK (length(page) BETWEEN 1 AND 200),
  exact TEXT CHECK (length(CAST(exact AS BLOB)) BETWEEN 1 AND 16384),
  prefix TEXT CHECK (length(prefix) <= 64),
  suffix TEXT CHECK (length(suffix) <= 64),
  start_offset INTEGER CHECK (start_offset >= 0),
  end_offset INTEGER CHECK (end_offset >= start_offset),
  html_anchor TEXT CHECK (length(CAST(html_anchor AS BLOB)) BETWEEN 1 AND 16384),
  target TEXT CHECK (json_valid(target) AND length(CAST(target AS BLOB)) <= 8192),
  body TEXT NOT NULL CHECK (length(CAST(body AS BLOB)) BETWEEN 1 AND 16384),
  suggestion TEXT CHECK (length(CAST(suggestion AS BLOB)) BETWEEN 1 AND 16384),
  created_by_grant_id TEXT NOT NULL CHECK (length(created_by_grant_id) = 36),
  request_key TEXT NOT NULL CHECK (length(CAST(request_key AS BLOB)) BETWEEN 1 AND 128),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  UNIQUE (created_by_grant_id, request_key),
  CHECK ((parent_id IS NULL) = (version IS NOT NULL AND exact IS NOT NULL AND prefix IS NOT NULL
    AND suffix IS NOT NULL AND start_offset IS NOT NULL AND end_offset IS NOT NULL)),
  CHECK (parent_id IS NULL OR (suggestion IS NULL AND page IS NULL AND html_anchor IS NULL
    AND target IS NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS review_drafts_author
  ON review_drafts(doc_id, author_participant_id, created_at);

-- The key that signs this server's file addresses (reviews/files.ts): 32 random bytes, base64url,
-- made on first use. Addresses carry their own expiry, so nothing else is stored per address.
CREATE TABLE IF NOT EXISTS review_keys (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  secret TEXT NOT NULL CHECK (length(secret) = 43)
) STRICT;

-- History size (history-size.sql): 128 bytes a version, thread or submission plus its text. An
-- HTML version counts its manifest; its files are in the bucket. Nothing here subtracts it again:
-- review rows are not pruned with message history, only deleted with their server, so a server's
-- reviews grow its history size for good. That matters only on hosted plans that cap history;
-- self-hosted servers have no cap. Known and left as it is (review notes, 2026-11-28).
CREATE TRIGGER IF NOT EXISTS review_versions_size_insert AFTER INSERT ON review_versions BEGIN
  UPDATE history_size SET bytes = bytes + 128
    + coalesce(length(CAST(NEW.markdown AS BLOB)), 0) + coalesce(length(CAST(NEW.site AS BLOB)), 0)
    WHERE singleton = 1;
END;
CREATE TRIGGER IF NOT EXISTS review_annotations_size_insert AFTER INSERT ON review_annotations BEGIN
  UPDATE history_size SET bytes = bytes + 128 + length(CAST(NEW.body AS BLOB))
    + coalesce(length(CAST(NEW.exact AS BLOB)), 0) + coalesce(length(CAST(NEW.suggestion AS BLOB)), 0)
    + coalesce(length(CAST(NEW.html_anchor AS BLOB)), 0) + coalesce(length(CAST(NEW.target AS BLOB)), 0)
    WHERE singleton = 1;
END;
CREATE TRIGGER IF NOT EXISTS review_submissions_size_insert AFTER INSERT ON review_submissions BEGIN
  UPDATE history_size SET bytes = bytes + 128 + coalesce(length(CAST(NEW.summary AS BLOB)), 0)
    WHERE singleton = 1;
END;
