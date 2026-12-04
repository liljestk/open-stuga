import type { MeasurementBucket } from "./types.js";
import { buildArchiveModeProtectionSql } from "./archive-mode-schema.js";

export const TELEMETRY_TABLES = [
  "measurement_samples",
  "legacy_readings",
  "outdoor_temperature_samples",
  "electricity_price_samples",
  "opening_state_samples",
  "heat_pump_state_samples",
] as const;

export type TelemetryTableName = (typeof TELEMETRY_TABLES)[number];

/** Raw tables whose provenance can be removed at the one-way demo-to-real boundary. */
export const SOURCE_TAGGED_TELEMETRY_TABLES = [
  "measurement_samples",
  "legacy_readings",
  "outdoor_temperature_samples",
  "electricity_price_samples",
  "opening_state_samples",
] as const satisfies readonly TelemetryTableName[];

export interface HypertableDefinition {
  table: TelemetryTableName | "measurement_ordered_rollups";
  timeColumn: "observed_at" | "starts_at" | "bucket_start";
  chunkInterval: string;
  segmentBy: string;
  orderBy: string;
  coldAfter: string;
}

export const HYPERTABLE_DEFINITIONS: readonly HypertableDefinition[] = [
  {
    table: "measurement_samples",
    timeColumn: "observed_at",
    chunkInterval: "1 day",
    segmentBy: "sensor_id,metric",
    orderBy: "observed_at DESC",
    coldAfter: "7 days",
  },
  {
    table: "measurement_ordered_rollups",
    timeColumn: "bucket_start",
    chunkInterval: "7 days",
    segmentBy: "sensor_id,metric,bucket_seconds,quality_mask,source_scope",
    orderBy: "bucket_start DESC",
    coldAfter: "7 days",
  },
  {
    table: "legacy_readings",
    timeColumn: "observed_at",
    chunkInterval: "1 day",
    segmentBy: "sensor_id",
    orderBy: "observed_at DESC",
    coldAfter: "7 days",
  },
  {
    table: "outdoor_temperature_samples",
    timeColumn: "observed_at",
    chunkInterval: "30 days",
    segmentBy: "house_id,location_key",
    orderBy: "observed_at DESC",
    coldAfter: "90 days",
  },
  {
    table: "electricity_price_samples",
    timeColumn: "starts_at",
    chunkInterval: "90 days",
    segmentBy: "property_id",
    orderBy: "starts_at DESC",
    coldAfter: "180 days",
  },
  {
    table: "opening_state_samples",
    timeColumn: "observed_at",
    chunkInterval: "30 days",
    segmentBy: "house_id,element_id",
    orderBy: "observed_at DESC",
    coldAfter: "90 days",
  },
  {
    table: "heat_pump_state_samples",
    timeColumn: "observed_at",
    chunkInterval: "30 days",
    segmentBy: "connection_id",
    orderBy: "observed_at DESC",
    coldAfter: "90 days",
  },
] as const;

export const MEASUREMENT_BUCKETS: Readonly<Record<MeasurementBucket, { interval: string; suffix: string }>> = {
  "5m": { interval: "5 minutes", suffix: "5m" },
  "1h": { interval: "1 hour", suffix: "1h" },
  "1d": { interval: "1 day", suffix: "1d" },
};

export function validateSchemaName(schema: string): string {
  if (!/^[a-z_][a-z0-9_]*$/u.test(schema)) {
    throw new Error(`Invalid PostgreSQL schema name: ${schema}`);
  }
  return schema;
}

export function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export function qualifiedName(schema: string, relation: string): string {
  return `${quoteIdentifier(validateSchemaName(schema))}.${quoteIdentifier(relation)}`;
}

export function measurementAggregateName(bucket: MeasurementBucket): string {
  return `measurement_samples_${MEASUREMENT_BUCKETS[bucket].suffix}`;
}

export const MEASUREMENT_ANALYTICS_BUCKETS = {
  "1m": { interval: "1 minute", suffix: "1m" },
  "5m": { interval: "5 minutes", suffix: "5m" },
  "1h": { interval: "1 hour", suffix: "1h" },
  "1d": { interval: "1 day", suffix: "1d" },
} as const;

export type MeasurementAnalyticsBaseBucket = keyof typeof MEASUREMENT_ANALYTICS_BUCKETS;
export type MeasurementAnalyticsAggregateScope = "compatibility" | "verified" | "canonical";
export const CANONICAL_MEASUREMENT_COLLISIONS = "measurement_analytics_collisions";

export function measurementAnalyticsAggregateName(
  bucket: MeasurementAnalyticsBaseBucket,
  scope: MeasurementAnalyticsAggregateScope = "compatibility",
): string {
  const prefix = {
    compatibility: "measurement_analytics_v2",
    verified: "measurement_analytics_verified_v1",
    canonical: "measurement_analytics_canonical_v1",
  }[scope];
  return `${prefix}_${MEASUREMENT_ANALYTICS_BUCKETS[bucket].suffix}`;
}

export function archiveGenerationSchemaSql(schema: string): string[] {
  const generation = qualifiedName(schema, "stugu_archive_generation");
  return [
    `CREATE TABLE IF NOT EXISTS ${generation} (
      id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      generation UUID NOT NULL DEFAULT gen_random_uuid()
    )`,
    `INSERT INTO ${generation} DEFAULT VALUES ON CONFLICT (id) DO NOTHING`,
  ];
}

export function buildBaseSchemaSql(schemaName: string): string[] {
  const validatedSchema = validateSchemaName(schemaName);
  const schema = quoteIdentifier(validatedSchema);
  const relation = (name: string) => `${schema}.${quoteIdentifier(name)}`;

  return [
    `DO $stugu_schema$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = '${validatedSchema}'
      ) THEN
        BEGIN
          EXECUTE format('CREATE SCHEMA %I', '${validatedSchema}');
        EXCEPTION
          WHEN duplicate_schema THEN NULL;
        END;
      END IF;
    END
    $stugu_schema$`,
    `CREATE TABLE IF NOT EXISTS ${relation("schema_migrations")} (
      version INTEGER PRIMARY KEY,
      description TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
    )`,
    ...archiveGenerationSchemaSql(validatedSchema),
    `CREATE TABLE IF NOT EXISTS ${relation("archive_checkpoints")} (
      source_id TEXT NOT NULL CHECK (length(source_id) > 0),
      table_name TEXT NOT NULL CHECK (table_name IN (
        'measurement_samples', 'legacy_readings', 'outdoor_temperature_samples', 'electricity_price_samples',
        'opening_state_samples', 'heat_pump_state_samples'
      )),
      last_row_id BIGINT NOT NULL CHECK (last_row_id >= 0),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (source_id, table_name)
    )`,
    `ALTER TABLE ${relation("archive_checkpoints")}
      DROP CONSTRAINT IF EXISTS ${quoteIdentifier("archive_checkpoints_table_name_check")}`,
    `ALTER TABLE ${relation("archive_checkpoints")}
      DROP CONSTRAINT IF EXISTS ${quoteIdentifier("telemetry_archive_table_name_check")}`,
    `ALTER TABLE ${relation("archive_checkpoints")}
      ADD CONSTRAINT ${quoteIdentifier("telemetry_archive_table_name_check")}
      CHECK (table_name IN (
        'measurement_samples', 'legacy_readings', 'outdoor_temperature_samples', 'electricity_price_samples',
        'opening_state_samples', 'heat_pump_state_samples'
      ))`,
    `CREATE TABLE IF NOT EXISTS ${relation("archive_source_state")} (
      source_id TEXT PRIMARY KEY CHECK (length(source_id) > 0),
      real_data_activated_at TIMESTAMPTZ NOT NULL,
      enforced_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
    )`,
    `CREATE TABLE IF NOT EXISTS ${relation("measurement_samples")} (
      sensor_id TEXT NOT NULL CHECK (length(sensor_id) > 0),
      metric TEXT NOT NULL CHECK (length(metric) > 0),
      observed_at TIMESTAMPTZ NOT NULL CHECK (isfinite(observed_at)),
      source TEXT NOT NULL CHECK (length(source) > 0),
      value DOUBLE PRECISION NOT NULL CHECK (
        value > '-Infinity'::DOUBLE PRECISION AND value < 'Infinity'::DOUBLE PRECISION
      ),
      canonical_unit TEXT NOT NULL,
      quality TEXT NOT NULL CHECK (length(quality) > 0),
      metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
      ingested_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (sensor_id, metric, observed_at, source)
    )`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdentifier("measurement_samples_observed_at_brin")}
      ON ${relation("measurement_samples")} USING BRIN (observed_at)`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdentifier("measurement_samples_latest_idx")}
      ON ${relation("measurement_samples")} (sensor_id, metric, observed_at DESC)
      INCLUDE (value, canonical_unit, source, quality)`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdentifier("measurement_samples_good_gap_idx")}
      ON ${relation("measurement_samples")} (sensor_id, metric, source, observed_at)
      WHERE quality = 'good'`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdentifier("measurement_samples_synthetic_source_idx")}
      ON ${relation("measurement_samples")} (source)
      WHERE source IN ('mock', 'replay')`,
    `CREATE TABLE IF NOT EXISTS ${relation("measurement_ordered_rollup_generations")} (
      sensor_id TEXT NOT NULL CHECK (length(sensor_id) > 0),
      metric TEXT NOT NULL CHECK (length(metric) > 0),
      day_start TIMESTAMPTZ NOT NULL CHECK (day_start = date_bin(
        INTERVAL '1 day', day_start, TIMESTAMPTZ '1970-01-01 00:00:00+00'
      )),
      current_seq BIGINT NOT NULL DEFAULT 1 CHECK (current_seq > 0),
      synced_seq BIGINT NOT NULL DEFAULT 0 CHECK (synced_seq >= 0),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (sensor_id, metric, day_start)
    )`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdentifier("measurement_ordered_rollup_generations_pending_idx")}
      ON ${relation("measurement_ordered_rollup_generations")} (updated_at, day_start)
      WHERE current_seq <> synced_seq`,
    `CREATE TABLE IF NOT EXISTS ${relation("measurement_ordered_rollup_dirty")} (
      sensor_id TEXT NOT NULL CHECK (length(sensor_id) > 0),
      metric TEXT NOT NULL CHECK (length(metric) > 0),
      day_start TIMESTAMPTZ NOT NULL CHECK (day_start = date_bin(
        INTERVAL '1 day', day_start, TIMESTAMPTZ '1970-01-01 00:00:00+00'
      )),
      bucket_seconds INTEGER NOT NULL CHECK (bucket_seconds IN (60, 900, 3600, 86400)),
      quality_mask SMALLINT NOT NULL CHECK (quality_mask BETWEEN 1 AND 7),
      source_scope TEXT NOT NULL CHECK (source_scope IN ('all', 'real')),
      current_seq BIGINT NOT NULL DEFAULT 1 CHECK (current_seq > 0),
      clean_seq BIGINT NOT NULL DEFAULT 0 CHECK (clean_seq >= 0),
      lease_token TEXT,
      lease_until TIMESTAMPTZ,
      attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
      last_error TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (sensor_id, metric, day_start, bucket_seconds, quality_mask, source_scope)
    )`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdentifier("measurement_ordered_rollup_dirty_pending_idx")}
      ON ${relation("measurement_ordered_rollup_dirty")} (updated_at, day_start)
      WHERE current_seq <> clean_seq`,
    `ALTER TABLE ${relation("measurement_ordered_rollup_dirty")}
      ADD COLUMN IF NOT EXISTS built_algorithm_version INTEGER NOT NULL DEFAULT 2`,
    `INSERT INTO ${relation("measurement_ordered_rollup_generations")} AS generation
        (sensor_id, metric, day_start, current_seq, synced_seq, updated_at)
      SELECT sensor_id, metric, day_start, max(current_seq), max(current_seq), max(updated_at)
      FROM ${relation("measurement_ordered_rollup_dirty")}
      WHERE NOT EXISTS (
        SELECT 1 FROM ${relation("schema_migrations")} WHERE version = 6
      )
      GROUP BY sensor_id, metric, day_start
      ON CONFLICT (sensor_id, metric, day_start) DO UPDATE SET
        current_seq = GREATEST(generation.current_seq, EXCLUDED.current_seq),
        synced_seq = GREATEST(generation.synced_seq, EXCLUDED.synced_seq),
        updated_at = GREATEST(generation.updated_at, EXCLUDED.updated_at)`,
    `CREATE TABLE IF NOT EXISTS ${relation("measurement_ordered_rollups")} (
      algorithm_version INTEGER NOT NULL CHECK (algorithm_version > 0),
      sensor_id TEXT NOT NULL CHECK (length(sensor_id) > 0),
      metric TEXT NOT NULL CHECK (length(metric) > 0),
      day_start TIMESTAMPTZ NOT NULL CHECK (day_start = date_bin(
        INTERVAL '1 day', day_start, TIMESTAMPTZ '1970-01-01 00:00:00+00'
      )),
      bucket_start TIMESTAMPTZ NOT NULL CHECK (bucket_start = date_trunc('minute', bucket_start)),
      bucket_seconds INTEGER NOT NULL CHECK (bucket_seconds IN (60, 900, 3600, 86400)),
      quality_mask SMALLINT NOT NULL CHECK (quality_mask BETWEEN 1 AND 7),
      source_scope TEXT NOT NULL CHECK (source_scope IN ('all', 'real')),
      generation BIGINT NOT NULL CHECK (generation > 0),
      sample_count BIGINT NOT NULL CHECK (sample_count > 0),
      sum_value DOUBLE PRECISION NOT NULL,
      minimum DOUBLE PRECISION NOT NULL,
      maximum DOUBLE PRECISION NOT NULL,
      first_at TIMESTAMPTZ NOT NULL,
      first_source TEXT NOT NULL,
      first_value DOUBLE PRECISION NOT NULL,
      last_at TIMESTAMPTZ NOT NULL,
      last_source TEXT NOT NULL,
      last_value DOUBLE PRECISION NOT NULL,
      internal_positive_delta DOUBLE PRECISION NOT NULL DEFAULT 0,
      internal_counter_consumption DOUBLE PRECISION NOT NULL DEFAULT 0,
      counter_reset_count BIGINT NOT NULL DEFAULT 0 CHECK (counter_reset_count >= 0),
      weighted_value_seconds DOUBLE PRECISION NOT NULL DEFAULT 0,
      weighted_seconds DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (weighted_seconds >= 0),
      maximum_internal_interval_seconds DOUBLE PRECISION NOT NULL DEFAULT 0
        CHECK (maximum_internal_interval_seconds >= 0),
      estimated_sample_count BIGINT NOT NULL DEFAULT 0 CHECK (estimated_sample_count >= 0),
      stale_sample_count BIGINT NOT NULL DEFAULT 0 CHECK (stale_sample_count >= 0),
      canonical_unit_min TEXT NOT NULL,
      canonical_unit_max TEXT NOT NULL,
      PRIMARY KEY (
        algorithm_version, sensor_id, metric, bucket_start, bucket_seconds, quality_mask, source_scope
      )
    )`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdentifier("measurement_ordered_rollups_lookup_idx")}
      ON ${relation("measurement_ordered_rollups")}
      (sensor_id, metric, bucket_seconds, quality_mask, source_scope, bucket_start)`,
    `CREATE TABLE IF NOT EXISTS ${relation("legacy_readings")} (
      sensor_id TEXT NOT NULL CHECK (length(sensor_id) > 0),
      observed_at TIMESTAMPTZ NOT NULL CHECK (isfinite(observed_at)),
      source TEXT NOT NULL CHECK (length(source) > 0),
      temperature_c DOUBLE PRECISION NOT NULL CHECK (
        temperature_c > '-Infinity'::DOUBLE PRECISION AND temperature_c < 'Infinity'::DOUBLE PRECISION
      ),
      relative_humidity_pct DOUBLE PRECISION NOT NULL CHECK (
        relative_humidity_pct > '-Infinity'::DOUBLE PRECISION AND relative_humidity_pct < 'Infinity'::DOUBLE PRECISION
      ),
      battery_pct DOUBLE PRECISION CHECK (
        battery_pct IS NULL OR (battery_pct > '-Infinity'::DOUBLE PRECISION AND battery_pct < 'Infinity'::DOUBLE PRECISION)
      ),
      quality TEXT NOT NULL CHECK (length(quality) > 0),
      metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
      ingested_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (sensor_id, observed_at, source)
    )`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdentifier("legacy_readings_observed_at_brin")}
      ON ${relation("legacy_readings")} USING BRIN (observed_at)`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdentifier("legacy_readings_latest_idx")}
      ON ${relation("legacy_readings")} (sensor_id, observed_at DESC)
      INCLUDE (temperature_c, relative_humidity_pct, battery_pct, source, quality)`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdentifier("legacy_readings_synthetic_source_idx")}
      ON ${relation("legacy_readings")} (source)
      WHERE source IN ('mock', 'replay')`,
    `CREATE TABLE IF NOT EXISTS ${relation("outdoor_temperature_samples")} (
      house_id TEXT NOT NULL CHECK (length(house_id) > 0),
      location_key TEXT NOT NULL CHECK (length(location_key) > 0),
      observed_at TIMESTAMPTZ NOT NULL CHECK (isfinite(observed_at)),
      source TEXT NOT NULL CHECK (length(source) > 0),
      temperature_c DOUBLE PRECISION NOT NULL CHECK (
        temperature_c > '-Infinity'::DOUBLE PRECISION AND temperature_c < 'Infinity'::DOUBLE PRECISION
      ),
      fetched_at TIMESTAMPTZ NOT NULL CHECK (isfinite(fetched_at)),
      station_id TEXT,
      station_name TEXT,
      metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
      ingested_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (house_id, location_key, observed_at, source)
    )`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdentifier("outdoor_temperature_observed_at_brin")}
      ON ${relation("outdoor_temperature_samples")} USING BRIN (observed_at)`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdentifier("outdoor_temperature_latest_idx")}
      ON ${relation("outdoor_temperature_samples")} (house_id, location_key, observed_at DESC)
      INCLUDE (temperature_c, source, fetched_at, station_id, station_name)`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdentifier("outdoor_temperature_synthetic_source_idx")}
      ON ${relation("outdoor_temperature_samples")} (source)
      WHERE source IN ('mock', 'replay')`,
    `CREATE TABLE IF NOT EXISTS ${relation("electricity_price_samples")} (
      property_id TEXT NOT NULL CHECK (length(property_id) > 0),
      starts_at TIMESTAMPTZ NOT NULL CHECK (isfinite(starts_at)),
      source TEXT NOT NULL CHECK (length(source) > 0),
      ends_at TIMESTAMPTZ NOT NULL CHECK (isfinite(ends_at) AND ends_at > starts_at),
      raw_price_cents_per_kwh DOUBLE PRECISION NOT NULL CHECK (
        raw_price_cents_per_kwh > '-Infinity'::DOUBLE PRECISION
        AND raw_price_cents_per_kwh < 'Infinity'::DOUBLE PRECISION
      ),
      margin_cents_per_kwh DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (
        margin_cents_per_kwh > '-Infinity'::DOUBLE PRECISION
        AND margin_cents_per_kwh < 'Infinity'::DOUBLE PRECISION
      ),
      fetched_at TIMESTAMPTZ NOT NULL CHECK (isfinite(fetched_at)),
      metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
      ingested_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (property_id, starts_at, source)
    )`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdentifier("electricity_price_starts_at_brin")}
      ON ${relation("electricity_price_samples")} USING BRIN (starts_at)`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdentifier("electricity_price_latest_idx")}
      ON ${relation("electricity_price_samples")} (property_id, starts_at DESC)
      INCLUDE (ends_at, raw_price_cents_per_kwh, source, fetched_at)`,
    `CREATE TABLE IF NOT EXISTS ${relation("opening_state_samples")} (
      observation_id TEXT NOT NULL CHECK (length(observation_id) > 0),
      house_id TEXT NOT NULL CHECK (length(house_id) > 0),
      floor_id TEXT NOT NULL CHECK (length(floor_id) > 0),
      element_id TEXT NOT NULL CHECK (length(element_id) > 0),
      observed_at TIMESTAMPTZ NOT NULL CHECK (isfinite(observed_at)),
      source TEXT NOT NULL CHECK (length(source) > 0),
      state TEXT NOT NULL CHECK (state IN ('open', 'closed', 'unknown')),
      open_fraction DOUBLE PRECISION CHECK (
        open_fraction IS NULL OR (open_fraction >= 0 AND open_fraction <= 1)
      ),
      valid_until TIMESTAMPTZ CHECK (valid_until IS NULL OR valid_until > observed_at),
      external_id TEXT,
      connection_id TEXT,
      recorded_at TIMESTAMPTZ NOT NULL CHECK (isfinite(recorded_at)),
      metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
      ingested_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (observation_id, observed_at)
    )`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdentifier("opening_state_observed_at_brin")}
      ON ${relation("opening_state_samples")} USING BRIN (observed_at)`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdentifier("opening_state_history_idx")}
      ON ${relation("opening_state_samples")} (house_id, observed_at DESC)
      INCLUDE (floor_id, element_id, state, open_fraction, source)`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdentifier("opening_state_identity_idx")}
      ON ${relation("opening_state_samples")} (
        house_id, floor_id, element_id, source, external_id, connection_id, observed_at DESC
      )`,
    `CREATE TABLE IF NOT EXISTS ${relation("heat_pump_state_samples")} (
      connection_id TEXT NOT NULL CHECK (length(connection_id) > 0),
      house_id TEXT NOT NULL CHECK (length(house_id) > 0),
      equipment_id TEXT,
      device_id TEXT NOT NULL CHECK (length(device_id) > 0),
      name TEXT,
      brand TEXT,
      model TEXT,
      transport TEXT NOT NULL DEFAULT 'local' CHECK (transport IN ('local', 'ewpe-cloud')),
      floor_id TEXT,
      room_id TEXT,
      x DOUBLE PRECISION,
      y DOUBLE PRECISION,
      z DOUBLE PRECISION,
      observed_at TIMESTAMPTZ NOT NULL CHECK (isfinite(observed_at)),
      received_at TIMESTAMPTZ NOT NULL CHECK (isfinite(received_at)),
      available BOOLEAN NOT NULL,
      power BOOLEAN,
      selected_mode TEXT CHECK (
        selected_mode IS NULL OR selected_mode IN ('auto', 'cool', 'dry', 'fan', 'heat')
      ),
      target_temperature_c DOUBLE PRECISION CHECK (
        target_temperature_c IS NULL OR (
          target_temperature_c > '-Infinity'::DOUBLE PRECISION
          AND target_temperature_c < 'Infinity'::DOUBLE PRECISION
        )
      ),
      current_temperature_c DOUBLE PRECISION CHECK (
        current_temperature_c IS NULL OR (
          current_temperature_c > '-Infinity'::DOUBLE PRECISION
          AND current_temperature_c < 'Infinity'::DOUBLE PRECISION
        )
      ),
      current_temperature_source TEXT NOT NULL CHECK (
        current_temperature_source IN ('reported', 'unavailable')
      ),
      current_humidity_percent DOUBLE PRECISION CHECK (
        current_humidity_percent IS NULL OR (current_humidity_percent >= 0 AND current_humidity_percent <= 100)
      ),
      target_humidity_percent DOUBLE PRECISION CHECK (
        target_humidity_percent IS NULL OR (target_humidity_percent >= 0 AND target_humidity_percent <= 100)
      ),
      fan_speed TEXT,
      horizontal_swing TEXT,
      vertical_swing TEXT,
      fresh_air BOOLEAN,
      anion BOOLEAN,
      sleep BOOLEAN,
      light BOOLEAN,
      quiet BOOLEAN,
      turbo BOOLEAN,
      xfan BOOLEAN,
      steady_heat BOOLEAN,
      power_save BOOLEAN,
      clean_filter BOOLEAN,
      water_full BOOLEAN,
      dehumidifier_mode TEXT,
      compressor_frequency_hz DOUBLE PRECISION CHECK (
        compressor_frequency_hz IS NULL OR (compressor_frequency_hz >= 0 AND compressor_frequency_hz <= 300)
      ),
      diagnostics JSONB NOT NULL DEFAULT '{}'::JSONB,
      activity TEXT NOT NULL CHECK (activity IN ('off', 'unknown')),
      activity_evidence TEXT NOT NULL CHECK (activity_evidence IN ('protocol', 'unavailable')),
      ingested_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (connection_id, observed_at)
    )`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdentifier("heat_pump_state_observed_at_brin")}
      ON ${relation("heat_pump_state_samples")} USING BRIN (observed_at)`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdentifier("heat_pump_state_history_idx")}
      ON ${relation("heat_pump_state_samples")} (house_id, connection_id, observed_at DESC)
      INCLUDE (available, power, selected_mode, target_temperature_c, current_temperature_c)`,
    `INSERT INTO ${relation("schema_migrations")} (version, description)
      VALUES (1, 'Initial append-only telemetry schema')
      ON CONFLICT (version) DO NOTHING`,
    `INSERT INTO ${relation("schema_migrations")} (version, description)
      VALUES (2, 'Checkpointed SQLite archive reconciliation and real-data boundary state')
      ON CONFLICT (version) DO NOTHING`,
    `ALTER TABLE ${relation("electricity_price_samples")}
      ADD COLUMN IF NOT EXISTS margin_cents_per_kwh DOUBLE PRECISION NOT NULL DEFAULT 0`,
    `INSERT INTO ${relation("schema_migrations")} (version, description)
      VALUES (3, 'Snapshot contract margin with every electricity price interval')
      ON CONFLICT (version) DO NOTHING`,
    `INSERT INTO ${relation("schema_migrations")} (version, description)
      VALUES (4, 'Archive door, window, and vent state observations')
      ON CONFLICT (version) DO NOTHING`,
    `INSERT INTO ${relation("schema_migrations")} (version, description)
      VALUES (5, 'Archive every direct heat-pump state observation')
      ON CONFLICT (version) DO NOTHING`,
    `INSERT INTO ${relation("schema_migrations")} (version, description)
      VALUES (6, 'Race-safe demand-created ordered telemetry states')
      ON CONFLICT (version) DO NOTHING`,
    `ALTER TABLE ${relation("heat_pump_state_samples")}
      ADD COLUMN IF NOT EXISTS transport TEXT NOT NULL DEFAULT 'local'
      CHECK (transport IN ('local', 'ewpe-cloud'))`,
    `ALTER TABLE ${relation("heat_pump_state_samples")} ADD COLUMN IF NOT EXISTS floor_id TEXT`,
    `ALTER TABLE ${relation("heat_pump_state_samples")} ADD COLUMN IF NOT EXISTS room_id TEXT`,
    `ALTER TABLE ${relation("heat_pump_state_samples")} ADD COLUMN IF NOT EXISTS x DOUBLE PRECISION`,
    `ALTER TABLE ${relation("heat_pump_state_samples")} ADD COLUMN IF NOT EXISTS y DOUBLE PRECISION`,
    `ALTER TABLE ${relation("heat_pump_state_samples")} ADD COLUMN IF NOT EXISTS z DOUBLE PRECISION`,
    `ALTER TABLE ${relation("heat_pump_state_samples")}
      ADD COLUMN IF NOT EXISTS compressor_frequency_hz DOUBLE PRECISION
      CHECK (compressor_frequency_hz IS NULL OR (compressor_frequency_hz >= 0 AND compressor_frequency_hz <= 300))`,
    `ALTER TABLE ${relation("heat_pump_state_samples")}
      ADD COLUMN IF NOT EXISTS diagnostics JSONB NOT NULL DEFAULT '{}'::JSONB`,
    `INSERT INTO ${relation("schema_migrations")} (version, description)
      VALUES (7, 'EWPE heat-pump transport, placement, and diagnostics')
      ON CONFLICT (version) DO NOTHING`,
    `ALTER TABLE ${relation("heat_pump_state_samples")}
      ADD COLUMN IF NOT EXISTS current_humidity_percent DOUBLE PRECISION
      CHECK (current_humidity_percent IS NULL OR (current_humidity_percent >= 0 AND current_humidity_percent <= 100))`,
    `ALTER TABLE ${relation("heat_pump_state_samples")}
      ADD COLUMN IF NOT EXISTS target_humidity_percent DOUBLE PRECISION
      CHECK (target_humidity_percent IS NULL OR (target_humidity_percent >= 0 AND target_humidity_percent <= 100))`,
    `ALTER TABLE ${relation("heat_pump_state_samples")} ADD COLUMN IF NOT EXISTS fresh_air BOOLEAN`,
    `ALTER TABLE ${relation("heat_pump_state_samples")} ADD COLUMN IF NOT EXISTS anion BOOLEAN`,
    `ALTER TABLE ${relation("heat_pump_state_samples")} ADD COLUMN IF NOT EXISTS sleep BOOLEAN`,
    `ALTER TABLE ${relation("heat_pump_state_samples")} ADD COLUMN IF NOT EXISTS light BOOLEAN`,
    `ALTER TABLE ${relation("heat_pump_state_samples")} ADD COLUMN IF NOT EXISTS steady_heat BOOLEAN`,
    `ALTER TABLE ${relation("heat_pump_state_samples")} ADD COLUMN IF NOT EXISTS power_save BOOLEAN`,
    `ALTER TABLE ${relation("heat_pump_state_samples")} ADD COLUMN IF NOT EXISTS clean_filter BOOLEAN`,
    `ALTER TABLE ${relation("heat_pump_state_samples")} ADD COLUMN IF NOT EXISTS water_full BOOLEAN`,
    `ALTER TABLE ${relation("heat_pump_state_samples")} ADD COLUMN IF NOT EXISTS dehumidifier_mode TEXT`,
    `INSERT INTO ${relation("schema_migrations")} (version, description)
      VALUES (8, 'Complete Gree and Wilfa humidity and operating-state archive')
      ON CONFLICT (version) DO NOTHING`,
    // A sealed variant holds only the active day's buckets that end at or
    // before sealed_until; NULL means the whole day. Writes at or after a
    // day's generation seal extend the open tail without invalidating it.
    `ALTER TABLE ${relation("measurement_ordered_rollup_generations")}
      ADD COLUMN IF NOT EXISTS sealed_until TIMESTAMPTZ`,
    `ALTER TABLE ${relation("measurement_ordered_rollup_dirty")}
      ADD COLUMN IF NOT EXISTS sealed_until TIMESTAMPTZ`,
    `INSERT INTO ${relation("schema_migrations")} (version, description)
      VALUES (9, 'Sealed ordered telemetry states for the active day')
      ON CONFLICT (version) DO NOTHING`,
    ...(["measurement_samples", "legacy_readings", "outdoor_temperature_samples"] as const).map(
      (table) => `ALTER TABLE ${relation(table)} ADD COLUMN IF NOT EXISTS data_mode TEXT`,
    ),
    `INSERT INTO ${relation("schema_migrations")} (version, description)
      VALUES (10, 'Persist verified mode on archived sensor and outdoor telemetry')
      ON CONFLICT (version) DO NOTHING`,
    `ALTER TABLE ${relation("measurement_samples")} ADD COLUMN IF NOT EXISTS recorded_at TIMESTAMPTZ`,
    `CREATE OR REPLACE FUNCTION ${relation("clear_unproven_measurement_recording")}() RETURNS trigger LANGUAGE plpgsql AS $recording$
      BEGIN
        IF NEW.recorded_at IS NOT DISTINCT FROM OLD.recorded_at AND
          ROW(NEW.sensor_id, NEW.metric, NEW.observed_at, NEW.source, NEW.value, NEW.canonical_unit, NEW.quality)
          IS DISTINCT FROM
          ROW(OLD.sensor_id, OLD.metric, OLD.observed_at, OLD.source, OLD.value, OLD.canonical_unit, OLD.quality)
        THEN NEW.recorded_at := NULL;
        END IF;
        RETURN NEW;
      END;
      $recording$`,
    `DO $recording$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = '${relation("measurement_samples")}'::REGCLASS
        AND tgname = 'measurement_recording_payload_changes') THEN
        CREATE TRIGGER measurement_recording_payload_changes
          BEFORE UPDATE OF sensor_id, metric, observed_at, source, value, canonical_unit, quality
          ON ${relation("measurement_samples")} FOR EACH ROW
          EXECUTE FUNCTION ${relation("clear_unproven_measurement_recording")}();
      END IF;
      END $recording$`,
    `INSERT INTO ${relation("schema_migrations")} (version, description)
      VALUES (11, 'Preserve the originating SQLite recording time for measurement evidence')
      ON CONFLICT (version) DO NOTHING`,
    ...buildArchiveModeProtectionSql(relation),
    `INSERT INTO ${relation("schema_migrations")} (version, description)
      VALUES (12, 'Protect verified telemetry mode and source on archive writes')
      ON CONFLICT (version) DO NOTHING`,
  ];
}

export function aggregateProjection(bucketExpression: string, measurementTable: string): string {
  return `SELECT
      sensor_id,
      metric,
      ${bucketExpression} AS bucket_start,
      count(*)::BIGINT AS sample_count,
      avg(value)::DOUBLE PRECISION AS average,
      min(value)::DOUBLE PRECISION AS minimum,
      max(value)::DOUBLE PRECISION AS maximum,
      min(canonical_unit) AS canonical_unit
    FROM ${measurementTable}
    GROUP BY sensor_id, metric, ${bucketExpression}`;
}

export function buildContinuousAggregateSql(schemaName: string, bucket: MeasurementBucket): string {
  const schema = validateSchemaName(schemaName);
  const interval = MEASUREMENT_BUCKETS[bucket].interval;
  const aggregate = qualifiedName(schema, measurementAggregateName(bucket));
  const measurements = qualifiedName(schema, "measurement_samples");
  const projection = aggregateProjection(`time_bucket(INTERVAL '${interval}', observed_at)`, measurements);
  return `CREATE MATERIALIZED VIEW ${aggregate}
    WITH (timescaledb.continuous, timescaledb.materialized_only = false)
    AS ${projection}
    WITH DATA`;
}

export function buildFallbackAggregateSql(schemaName: string, bucket: MeasurementBucket): string {
  const schema = validateSchemaName(schemaName);
  const interval = MEASUREMENT_BUCKETS[bucket].interval;
  const aggregate = qualifiedName(schema, measurementAggregateName(bucket));
  const measurements = qualifiedName(schema, "measurement_samples");
  const projection = aggregateProjection(
    `date_bin(INTERVAL '${interval}', observed_at, TIMESTAMPTZ '2000-01-01 00:00:00+00')`,
    measurements,
  );
  return `CREATE OR REPLACE VIEW ${aggregate} AS ${projection}`;
}

/**
 * Mergeable, quality/source-aware summaries used by interactive analytics.
 * `WITH NO DATA` keeps upgrades bounded. The background policy backfills raw
 * history, while analytics queries aggregate raw rows server-side until the
 * requested continuous-aggregate range is materialized.
 */
export function buildMeasurementAnalyticsAggregateSql(
  schemaName: string,
  bucket: MeasurementAnalyticsBaseBucket,
  scope: MeasurementAnalyticsAggregateScope = "compatibility",
): string {
  const schema = validateSchemaName(schemaName);
  const interval = MEASUREMENT_ANALYTICS_BUCKETS[bucket].interval;
  const aggregate = qualifiedName(schema, measurementAnalyticsAggregateName(bucket, scope));
  const measurements = qualifiedName(schema, "measurement_samples");
  const canonical = scope === "canonical";
  const prefix = canonical ? "sample." : "";
  const modeDimension = scope === "verified" ? "data_mode, " : "";
  const source = canonical ? `${measurements} sample
    LEFT JOIN ${qualifiedName(schema, CANONICAL_MEASUREMENT_COLLISIONS)} collision
      ON collision.observed_at = sample.observed_at AND collision.sensor_id = sample.sensor_id
      AND collision.metric = sample.metric AND collision.source = sample.source` : measurements;
  const filter = {
    compatibility: "",
    verified: "WHERE data_mode IN ('demo', 'live')",
    canonical: "WHERE sample.data_mode IS NOT NULL OR collision.sensor_id IS NULL",
  }[scope];
  return `CREATE MATERIALIZED VIEW ${scope === "compatibility" ? "" : "IF NOT EXISTS "}${aggregate}
    WITH (timescaledb.continuous, timescaledb.materialized_only = true)
    AS SELECT
      ${modeDimension}${prefix}sensor_id,
      ${prefix}metric,
      ${prefix}source,
      quality,
      canonical_unit,
      time_bucket(INTERVAL '${interval}', ${prefix}observed_at) AS bucket_start,
      count(*)::BIGINT AS sample_count,
      sum(value)::DOUBLE PRECISION AS sum_value,
      min(value)::DOUBLE PRECISION AS minimum,
      max(value)::DOUBLE PRECISION AS maximum,
      first(value, ${prefix}observed_at)::DOUBLE PRECISION AS first_value,
      min(${prefix}observed_at) AS first_at,
      last(value, ${prefix}observed_at)::DOUBLE PRECISION AS last_value,
      max(${prefix}observed_at) AS last_at
    FROM ${source}
    ${filter}
    GROUP BY ${modeDimension}${prefix}sensor_id, ${prefix}metric, ${prefix}source, quality, canonical_unit,
      time_bucket(INTERVAL '${interval}', ${prefix}observed_at)
    WITH NO DATA`;
}
