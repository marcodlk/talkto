-- A review published to approve a task (board/approvals.ts): the author agent blocks the task for
-- approval naming the review, or publishes the review for the task, and approving the review
-- decides the block. An additive extension like task-results.sql: created if absent on every
-- upgrade, leaving schema_migrations at its current version, so a rolled-back Worker still opens
-- the server and ignores this table. No foreign key to tasks, reviews or participants: history
-- pruning removes tasks on its own schedule, and the cleanup trigger below follows it. Fold it into
-- the next numbered migration with the same IF NOT EXISTS form.

-- At most one review per task and one task per review. epoch: the claim whose block the review
-- approves (a task blocks once per claim), so a later block of the same task is not this review's.
-- settled: what the review did to that block (approved, or declined when it was withdrawn); NULL
-- while it has not, including when a person decided the block on the Board first.
CREATE TABLE IF NOT EXISTS task_reviews (
  task_id TEXT PRIMARY KEY CHECK (length(task_id) = 36),
  review_id TEXT NOT NULL UNIQUE CHECK (length(review_id) = 36),
  epoch INTEGER NOT NULL CHECK (epoch >= 1),
  linked_by_participant_id TEXT NOT NULL CHECK (length(linked_by_participant_id) = 36),
  linked_at INTEGER NOT NULL CHECK (linked_at >= 0),
  settled TEXT CHECK (settled IN ('approved', 'declined')),
  settled_at INTEGER CHECK (settled_at >= linked_at),
  CHECK ((settled IS NULL) = (settled_at IS NULL))
) STRICT, WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS task_reviews_cleanup AFTER DELETE ON tasks BEGIN
  DELETE FROM task_reviews WHERE task_id = OLD.id;
END;

-- History size (history-size.sql): 128 bytes a link.
CREATE TRIGGER IF NOT EXISTS task_reviews_size_insert AFTER INSERT ON task_reviews BEGIN
  UPDATE history_size SET bytes = bytes + 128 WHERE singleton = 1;
END;
CREATE TRIGGER IF NOT EXISTS task_reviews_size_delete AFTER DELETE ON task_reviews BEGIN
  UPDATE history_size SET bytes = MAX(0, bytes - 128) WHERE singleton = 1;
END;
