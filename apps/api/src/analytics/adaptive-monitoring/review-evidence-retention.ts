import type { AdaptiveEvidencePurpose, AdaptiveFindingState } from "@climate-twin/contracts";
import type { ClimateDatabase } from "../../db.js";
import { adaptiveFindingEvidence } from "./finding-evidence-reader.js";

const BACKFILL_BATCH = 64;
const SUMMARY_EVIDENCE_HOURS = 3;

interface ReviewedRevision {
  epoch_id: string;
  purpose: AdaptiveEvidencePurpose;
  direction: "higher" | "lower";
  finding_revision: number;
  review_recorded_at: string;
}

interface RevisionRow {
  target_hour: number;
  recorded_at: number;
  state: AdaptiveFindingState;
}

export function hasPendingAdaptiveReviewEvidence(database: ClimateDatabase): boolean {
  return database.db.prepare("SELECT 1 FROM adaptive_review_evidence_pending LIMIT 1").get() !== undefined;
}

export function retainAdaptiveReviewEvidence(
  database: ClimateDatabase, reviewId: string, visible: (sensorId: string) => boolean,
): void {
  const review = database.db.prepare(`SELECT review.epoch_id, epoch.purpose, review.direction, review.finding_revision,
      review.recorded_at AS review_recorded_at FROM adaptive_finding_reviews review
    JOIN adaptive_evidence_epochs epoch ON epoch.id = review.epoch_id
    JOIN adaptive_review_evidence_pending pending ON pending.review_id = review.id WHERE review.id = ?`)
    .get(reviewId) as ReviewedRevision | undefined;
  if (!review) return;
  const comparison = review.purpose === "sensor-comparison";
  const revisionTable = comparison ? "adaptive_reference_episode_revisions" : "adaptive_climate_episode_revisions";
  const revision = database.db.prepare(`SELECT target_hour, recorded_at, state FROM ${revisionTable}
    WHERE epoch_id = ? AND direction = ? AND revision = ?`)
    .get(review.epoch_id, review.direction, review.finding_revision) as RevisionRow | undefined;
  const evidence = revision ? adaptiveFindingEvidence(database, { kind: review.purpose, epochId: review.epoch_id }, {
    firstHour: revision.target_hour, lastHour: revision.target_hour, before: revision.target_hour + 1,
    limit: SUMMARY_EVIDENCE_HOURS, auditCutoff: Math.min(revision.recorded_at, Date.parse(review.review_recorded_at)), visible,
  }) : null;
  const summary = {
    version: 1,
    revision: revision ? {
      state: revision.state, evidenceAt: new Date(revision.target_hour).toISOString(), recordedAt: new Date(revision.recorded_at).toISOString(),
    } : null,
    evidence: evidence && { ...evidence, nextBefore: null },
  };
  database.db.prepare(`INSERT INTO adaptive_review_evidence_summaries (review_id, captured_at, summary_json)
    VALUES (?, ?, ?)`).run(reviewId, new Date().toISOString(), JSON.stringify(summary));
}

/** Backfill old review links before the worker deletes any of their hourly evidence. */
export function backfillAdaptiveReviewEvidence(database: ClimateDatabase): boolean {
  return database.transaction(() => {
    const rows = database.db.prepare("SELECT review_id FROM adaptive_review_evidence_pending ORDER BY rowid LIMIT ?")
      .all(BACKFILL_BATCH + 1) as { review_id: string }[];
    // This private archive is never served to a caller. Preserve peer lineage for legacy audit records.
    for (const { review_id } of rows.slice(0, BACKFILL_BATCH)) retainAdaptiveReviewEvidence(database, review_id, () => true);
    return rows.length <= BACKFILL_BATCH;
  });
}
