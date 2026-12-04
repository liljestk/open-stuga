import type {
  AdaptiveEvidencePurpose, AdaptiveFindingDetail, AdaptiveFindingRevision, AdaptiveFindingsPage, AdaptiveFindingState,
  AdaptiveMetric, AdaptiveSettingsScope, AdaptiveShadowFinding,
} from "@climate-twin/contracts";
import type { ClimateDatabase } from "../../db.js";
import { HttpError } from "../../http-error.js";
import { latestAdaptiveReview } from "./finding-reviews.js";
import { adaptiveFindingEvidence } from "./finding-evidence-reader.js";
import { adaptiveEpisodeIdParts } from "./episode-revisions.js";

interface EpisodeRow {
  epoch_id: string;
  purpose: AdaptiveEvidencePurpose;
  property_id: string;
  sensor_id: string;
  metric: AdaptiveMetric;
  direction: "higher" | "lower";
  revision: number;
  state: AdaptiveFindingState;
  target_hour: number;
  recorded_at: number;
}

const revisionsFrom = `WITH revisions AS (
  SELECT e.id AS epoch_id, e.purpose, e.property_id, e.sensor_id, e.metric, r.direction, r.revision, r.state, r.target_hour, r.recorded_at
  FROM adaptive_evidence_epochs e JOIN adaptive_climate_episode_revisions r ON r.epoch_id = e.id
  WHERE e.house_id = ? AND e.data_mode = ?
  UNION ALL
  SELECT e.id, e.purpose, e.property_id, e.sensor_id, e.metric, r.direction, r.revision, r.state, r.target_hour, r.recorded_at
  FROM adaptive_evidence_epochs e JOIN adaptive_reference_episode_revisions r ON r.epoch_id = e.id
  WHERE e.house_id = ? AND e.data_mode = ?
)`;

export function adaptiveFindingHistoryStamp(database: ClimateDatabase, scope: AdaptiveSettingsScope): string {
  const row = database.db.prepare(`${revisionsFrom}
    SELECT count(*) AS revisions, max(recorded_at) AS latest FROM revisions`)
    .get(scope.houseId, scope.dataMode, scope.houseId, scope.dataMode);
  return JSON.stringify(row);
}

interface PageOptions {
  actor: string;
  limit: number;
  cursor?: string;
  state?: AdaptiveFindingState;
  metric?: AdaptiveMetric;
  visible: (id: string) => boolean;
}

function invalidCursor(): HttpError {
  return new HttpError(400, "INVALID_ADAPTIVE_CURSOR", "Invalid Adaptive Home findings cursor");
}

function decodeCursor(raw: string | undefined, signature: string): string {
  if (!raw) return "";
  try {
    const value: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!Array.isArray(value) || value.length !== 2 || value[0] !== signature
      || typeof value[1] !== "string" || !adaptiveEpisodeIdParts(value[1])) throw invalidCursor();
    return value[1];
  } catch {
    throw invalidCursor();
  }
}

function revision(row: EpisodeRow): AdaptiveFindingRevision {
  return {
    revision: row.revision, state: row.state,
    evidenceAt: new Date(row.target_hour).toISOString(), recordedAt: new Date(row.recorded_at).toISOString(),
  };
}

function episodeStream(row: EpisodeRow) {
  return { sensorId: row.sensor_id, metric: row.metric, purpose: row.purpose };
}

function finding(scope: AdaptiveSettingsScope, row: EpisodeRow, currentEpochId?: string): AdaptiveShadowFinding {
  return {
    ...revision(row), id: `${row.epoch_id}.${row.direction}`, epochId: row.epoch_id, epochCurrent: currentEpochId === row.epoch_id,
    houseId: scope.houseId, propertyId: row.property_id, sensorId: row.sensor_id, kind: row.purpose, metric: row.metric,
    direction: row.direction, severity: "notice",
  };
}

export function adaptiveFindingsPage(database: ClimateDatabase, scope: AdaptiveSettingsScope, options: PageOptions): AdaptiveFindingsPage {
  return database.transaction(() => {
    const settings = database.adaptiveMonitoringSettings(scope);
    // Bind the cursor to the account, route scope, filters and current consent.
    const signature = JSON.stringify([options.actor, scope.houseId, scope.dataMode, settings.revision, options.state, options.metric]);
    const after = decodeCursor(options.cursor, signature);
    const rows = database.db.prepare(`${revisionsFrom}, latest AS (
        SELECT revisions.*, row_number() OVER (PARTITION BY epoch_id, direction ORDER BY revision DESC) AS sequence
        FROM revisions
      )
      SELECT * FROM latest WHERE sequence = 1 AND epoch_id || '.' || direction > ?
        AND (? IS NULL OR state = ?) AND (? IS NULL OR metric = ?)
      ORDER BY epoch_id, direction LIMIT ?`).all(
      scope.houseId, scope.dataMode, scope.houseId, scope.dataMode, after,
      options.state ?? null, options.state ?? null, options.metric ?? null, options.metric ?? null, options.limit + 1,
    ) as unknown as EpisodeRow[];
    const page = rows.slice(0, options.limit);
    const last = page.at(-1);
    const visible = page.filter((row) => options.visible(row.sensor_id));
    const epochs = database.readAdaptiveEvidenceEpochs(scope, visible.map(episodeStream));
    return {
      items: visible.map((row, index) => finding(scope, row, epochs[index]?.id)),
      nextCursor: rows.length > options.limit && last
        ? Buffer.from(JSON.stringify([signature, `${last.epoch_id}.${last.direction}`])).toString("base64url") : null,
    };
  });
}

interface EpisodeAccess {
  id: string;
  visible: (id: string) => boolean;
}

interface DetailOptions extends EpisodeAccess {
  before: number;
  limit: number;
  actor: string;
  beforeEvidence: number;
}

function visibleEpisode(database: ClimateDatabase, scope: AdaptiveSettingsScope, options: EpisodeAccess) {
  database.adaptiveMonitoringSettings(scope);
  const parts = adaptiveEpisodeIdParts(options.id);
  if (!parts) return null;
  const parameters = [scope.houseId, scope.dataMode, scope.houseId, scope.dataMode, ...parts];
  const prefix = `${revisionsFrom} SELECT * FROM revisions WHERE epoch_id = ? AND direction = ?`;
  const latest = database.db.prepare(`${prefix} ORDER BY revision DESC LIMIT 1`).get(...parameters) as unknown as EpisodeRow | undefined;
  if (!latest || !options.visible(latest.sensor_id)) return null;
  const epoch = database.readAdaptiveEvidenceEpoch({ ...scope, ...episodeStream(latest) });
  return { prefix, parameters, current: finding(scope, latest, epoch?.id), latestHour: latest.target_hour };
}

export function readVisibleAdaptiveFinding(database: ClimateDatabase, scope: AdaptiveSettingsScope, options: EpisodeAccess): AdaptiveShadowFinding | null {
  return visibleEpisode(database, scope, options)?.current ?? null;
}

export function adaptiveFindingDetail(database: ClimateDatabase, scope: AdaptiveSettingsScope, options: DetailOptions): AdaptiveFindingDetail | null {
  return database.transaction(() => {
    const episode = visibleEpisode(database, scope, options);
    if (!episode) return null;
    const { prefix, parameters, current, latestHour } = episode;
    const rows = database.db.prepare(`${prefix} AND revision < ? ORDER BY revision DESC LIMIT ?`)
      .all(...parameters, options.before, options.limit + 1) as unknown as EpisodeRow[];
    const items = rows.slice(0, options.limit).map(revision);
    const first = database.db.prepare(`${prefix} ORDER BY revision LIMIT 1`).get(...parameters) as { target_hour: number };
    return {
      finding: current,
      latestReview: latestAdaptiveReview(database, current, options.actor),
      revisions: { items, nextBeforeRevision: rows.length > options.limit ? items.at(-1)!.revision : null },
      evidence: adaptiveFindingEvidence(database, current, {
        firstHour: first.target_hour, lastHour: latestHour, before: options.beforeEvidence, limit: options.limit, visible: options.visible,
      }),
    };
  });
}
