import type { MeasurementBoundaryQuery } from "../../timeseries/types.js";
import { registerDatabaseMethods } from "../core.js";
import type { MeasurementSampleRow } from "../support/row-types.js";
import { measurementSampleFromRow } from "../support/row-mappers.js";
import type { MeasurementSample } from "@climate-twin/contracts";
import { sqliteMeasurementReadSource } from "../measurement-read-source.js";

declare module "../core.js" {
  interface DatabaseInternals {
    measurementBoundarySamples(query: MeasurementBoundaryQuery): MeasurementSample[];
  }

  interface ClimateDatabaseCore {
    measurementBoundarySamples(query: MeasurementBoundaryQuery): MeasurementSample[];
  }
}

registerDatabaseMethods({
  measurementBoundarySamples(query: MeasurementBoundaryQuery) {
    const measurements = sqliteMeasurementReadSource(this.db, query.dataMode);
    const modeFilter = query.dataMode === undefined ? "" : " AND data_mode = ?";
    const filter = `quality IN (SELECT value FROM json_each(?)) AND (? = 0 OR source NOT IN ('mock', 'replay'))${modeFilter}`;
    const qualities = JSON.stringify(query.qualities);
    const synthetic = query.excludeSynthetic ? 1 : 0;
    const parameters = query.dataMode === undefined ? [qualities, synthetic] : [qualities, synthetic, query.dataMode];
    // Indexed predecessor and exact-end seeks. Keep every simultaneous source
    // at the predecessor timestamp so raw conflicts remain explicit.
    const rows = this.db.prepare(`WITH predecessor AS (
        SELECT timestamp FROM ${measurements}
        WHERE sensor_id = ? AND metric = ? AND timestamp < ? AND ${filter}
        ORDER BY timestamp DESC LIMIT 1
      )
      SELECT sensor_id,metric,value,canonical_unit,timestamp,source,quality
      FROM ${measurements}
      WHERE sensor_id = ? AND metric = ? AND timestamp = (SELECT timestamp FROM predecessor) AND ${filter}
      UNION ALL
      SELECT sensor_id,metric,value,canonical_unit,timestamp,source,quality
      FROM ${measurements}
      WHERE sensor_id = ? AND metric = 'energy' AND metric = ? AND timestamp = ? AND ${filter}`)
      .all(query.sensorId, query.metric, query.from, ...parameters,
        query.sensorId, query.metric, ...parameters,
        query.sensorId, query.metric, query.to, ...parameters) as unknown as MeasurementSampleRow[];
    return rows.map(measurementSampleFromRow);
  },
});
