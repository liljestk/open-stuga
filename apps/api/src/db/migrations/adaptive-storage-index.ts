import type { DatabaseSync } from "node:sqlite";

const retainedEpisodesSchema = `
  CREATE TABLE IF NOT EXISTS adaptive_retained_episodes (
    epoch_id TEXT NOT NULL REFERENCES adaptive_evidence_epochs(id) ON DELETE CASCADE,
    direction TEXT NOT NULL CHECK (direction IN ('higher', 'lower')),
    house_id TEXT NOT NULL REFERENCES houses(id) ON DELETE CASCADE,
    data_mode TEXT NOT NULL CHECK (data_mode IN ('demo', 'live')),
    PRIMARY KEY (epoch_id, direction)
  );
  CREATE INDEX IF NOT EXISTS idx_adaptive_retained_episodes_home ON adaptive_retained_episodes(house_id, data_mode);
`;

const revisionTables = ["adaptive_climate_episode_revisions", "adaptive_reference_episode_revisions"] as const;

export function migrateAdaptiveStorageIndex(database: DatabaseSync): void {
  database.exec(retainedEpisodesSchema);
  if (database.prepare("SELECT 1 FROM metadata WHERE key = 'adaptive_storage_index_v1'").get()) return;
  for (const table of revisionTables) {
    database.exec(`
      INSERT OR IGNORE INTO adaptive_retained_episodes (epoch_id, direction, house_id, data_mode)
        SELECT revision.epoch_id, revision.direction, epoch.house_id, epoch.data_mode
        FROM ${table} revision JOIN adaptive_evidence_epochs epoch ON epoch.id = revision.epoch_id
        GROUP BY revision.epoch_id, revision.direction;
      CREATE TRIGGER IF NOT EXISTS ${table}_occupy AFTER INSERT ON ${table}
        BEGIN
          INSERT OR IGNORE INTO adaptive_retained_episodes (epoch_id, direction, house_id, data_mode)
            SELECT NEW.epoch_id, NEW.direction, house_id, data_mode FROM adaptive_evidence_epochs WHERE id = NEW.epoch_id;
        END;
      CREATE TRIGGER IF NOT EXISTS ${table}_release AFTER DELETE ON ${table}
        WHEN NOT EXISTS (SELECT 1 FROM ${table} WHERE epoch_id = OLD.epoch_id AND direction = OLD.direction)
        BEGIN DELETE FROM adaptive_retained_episodes WHERE epoch_id = OLD.epoch_id AND direction = OLD.direction; END;
    `);
  }
  database.exec("INSERT INTO metadata (key, value) VALUES ('adaptive_storage_index_v1', 'initialized')");
}
