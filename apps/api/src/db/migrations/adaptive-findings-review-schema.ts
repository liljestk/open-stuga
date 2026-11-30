import type { DatabaseSync } from "node:sqlite";

const adaptiveFindingsReviewSchema = `
  CREATE TABLE IF NOT EXISTS adaptive_finding_reviews (
    id TEXT PRIMARY KEY,
    epoch_id TEXT NOT NULL REFERENCES adaptive_evidence_epochs(id) ON DELETE CASCADE,
    direction TEXT NOT NULL CHECK (direction IN ('higher', 'lower')),
    finding_revision INTEGER NOT NULL CHECK (finding_revision > 0),
    actor_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    disposition TEXT NOT NULL CHECK (disposition IN ('useful', 'not-useful', 'expected-change', 'uncertain')),
    note TEXT,
    reported_recovery INTEGER NOT NULL CHECK (reported_recovery IN (0, 1)),
    supersedes_review_id TEXT,
    recorded_at TEXT NOT NULL,
    UNIQUE (epoch_id, direction, actor_id, idempotency_key)
  );
  CREATE TRIGGER IF NOT EXISTS adaptive_finding_reviews_immutable BEFORE UPDATE ON adaptive_finding_reviews
    BEGIN SELECT RAISE(ABORT, 'Adaptive Home reviews are immutable'); END;
  CREATE TABLE IF NOT EXISTS adaptive_review_evidence_summaries (
    review_id TEXT PRIMARY KEY REFERENCES adaptive_finding_reviews(id) ON DELETE CASCADE,
    captured_at TEXT NOT NULL,
    summary_json TEXT NOT NULL CHECK (json_valid(summary_json))
  );
  CREATE TRIGGER IF NOT EXISTS adaptive_review_evidence_immutable BEFORE UPDATE ON adaptive_review_evidence_summaries
    BEGIN SELECT RAISE(ABORT, 'Adaptive Home review evidence summaries are immutable'); END;
  CREATE TABLE IF NOT EXISTS adaptive_review_evidence_pending (
    review_id TEXT PRIMARY KEY REFERENCES adaptive_finding_reviews(id) ON DELETE CASCADE
  );
  CREATE TRIGGER IF NOT EXISTS adaptive_review_evidence_enqueue AFTER INSERT ON adaptive_finding_reviews
    BEGIN INSERT INTO adaptive_review_evidence_pending (review_id) VALUES (NEW.id); END;
  CREATE TRIGGER IF NOT EXISTS adaptive_review_evidence_dequeue AFTER INSERT ON adaptive_review_evidence_summaries
    BEGIN DELETE FROM adaptive_review_evidence_pending WHERE review_id = NEW.review_id; END;
`;

export function migrateAdaptiveFindingsReview(database: DatabaseSync): void {
  database.exec(adaptiveFindingsReviewSchema);
  if (database.prepare("SELECT 1 FROM metadata WHERE key = 'adaptive_review_evidence_backfill_v1'").get()) return;
  database.exec(`
    INSERT OR IGNORE INTO adaptive_review_evidence_pending (review_id)
      SELECT review.id FROM adaptive_finding_reviews review
      WHERE NOT EXISTS (SELECT 1 FROM adaptive_review_evidence_summaries evidence WHERE evidence.review_id = review.id);
    INSERT INTO metadata (key, value) VALUES ('adaptive_review_evidence_backfill_v1', 'initialized');
  `);
}
