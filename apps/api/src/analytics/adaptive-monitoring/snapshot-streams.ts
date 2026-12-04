import type { AdaptiveEvidenceEpoch, AdaptiveEvidenceScope, AdaptiveMonitoringSettings, AdaptiveStreamStatus } from "@climate-twin/contracts";
import type { ClimateDatabase } from "../../db.js";
import { AdaptiveCollectionStore } from "./collection-store.js";
import { adaptiveEpochProgressLookup } from "./snapshot-progress.js";
import { adaptiveStreamArtifactLimitLookup } from "./storage-capacity.js";

export type WorkerAvailability = "paused" | "failed" | null;

interface Options {
  settings: AdaptiveMonitoringSettings;
  through: number;
  worker: WorkerAvailability;
  homeStorageLimited: boolean;
  visible: (sensorId: string) => boolean;
}

function streamIdentity({ sensorId, metric, purpose }: AdaptiveEvidenceScope) {
  return { sensorId, metric, purpose };
}

interface StatusOptions {
  progress: ReturnType<typeof adaptiveEpochProgressLookup>;
  atStorageLimit: (scope: AdaptiveEvidenceScope) => boolean;
  worker: WorkerAvailability;
}

function streamStatus(scope: AdaptiveEvidenceScope, epoch: AdaptiveEvidenceEpoch | null, options: StatusOptions): AdaptiveStreamStatus {
  const progress = options.progress(epoch);
  const evaluatedThrough = progress.through === null ? null : new Date(progress.through).toISOString();
  const detail = { ...streamIdentity(scope), epochId: epoch?.id ?? null, coverage: progress.coverage, evaluatedThrough };
  if (options.atStorageLimit(scope)) {
    return { ...detail, state: "paused", reason: "storage-limit" };
  }
  if (options.worker) return { ...detail, state: options.worker, reason: options.worker === "paused" ? "worker-paused" : "worker-failed" };
  return { ...detail, state: progress.state, reason: progress.reason };
}

export function adaptiveSnapshotStreams(database: ClimateDatabase, options: Options): AdaptiveStreamStatus[] {
  const { houseId, dataMode, referenceGroups } = options.settings;
  const scope = { houseId, dataMode };
  const inventory = new AdaptiveCollectionStore(database).houseStreams(scope);
  const comparisons = referenceGroups.map(({ targetSensorId }): AdaptiveEvidenceScope => ({
    ...scope, sensorId: targetSensorId, metric: "temperature", purpose: "sensor-comparison",
  }));
  const streams = [...inventory, ...comparisons].filter(({ sensorId }) => options.visible(sensorId));
  if (options.settings.mode === "off") {
    return streams.map((stream) => ({ ...streamIdentity(stream), epochId: null, coverage: null, evaluatedThrough: null,
      state: "disabled", reason: "monitoring-off" }));
  }
  if (streams.length === 0) return [];
  const epochs = database.readAdaptiveEvidenceEpochs(scope, streams);
  const status = {
    progress: adaptiveEpochProgressLookup(database, options.through),
    atStorageLimit: options.homeStorageLimited ? () => true : adaptiveStreamArtifactLimitLookup(database),
    worker: options.worker,
  };
  return streams.map((stream, index) => streamStatus(stream, epochs[index] ?? null, status));
}
