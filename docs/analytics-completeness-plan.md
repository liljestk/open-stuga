# Analytics and adaptive monitoring delivery ledger

Approved scope: all analytics gaps discussed on 12 November 2026, delivered in
staged milestones alongside [adaptive Home monitoring](adaptive-monitoring-plan.md).
Baseline: `origin/main` at `d7c9c9f1` (0.62.2). No appliance change is authorized.

## Milestone 1 — deterministic foundations

Implemented in the 0.63.0 candidate:

- Shared adaptive evidence/replay contracts and engineering materiality floors.
- A pure readiness audit requiring adequate coverage in each of four fixed
  chronological weeks, respecting epoch, source, quality and archive readiness.
  This audits supplied evidence only; it is not an audit of the appliance.
- Bounded fixed-baseline replay with availability-aware predictions/calibration,
  missing-hour abstention, context guards, sustained departures, recovery,
  frozen calibration and seven-day expiry. Outputs are retrospective and
  explicitly ineligible for advisory promotion.
- `npm run evaluate:adaptive` produces reproducible synthetic results for
  persistence and same-hour-yesterday. `-- --output PATH` writes a new receipt;
  store receipts outside Git. The fixed cases include daily rhythm, sustained
  changes in temperature, humidity and CO₂, an isolated spike, an outage,
  delayed recovery, partial archive evidence, a known opening and sensor
  relocation. Receipts include counts by abstention reason. Adaptive milestone B
  still requires the remaining scenario and evidence matrix.
- Optional `include: ["distribution"]` on the existing analytics query returns
  equal-width histograms and quartiles per series. Raw observations and display
  buckets are labelled separately; missing/nonfinite values are excluded and
  counted. Bin counts describe equally weighted values, not elapsed time or
  independent physical measurements. Existing summaries remain unchanged.

Persistence missed all three synthetic steps. Same-hour-yesterday detected all
three and opened an unmatched episode after each. It also opened an unmatched
episode after the guarded opening, when the prior day's cooling became the
baseline. Learned models, production jobs, adaptive endpoints, UI and the
live pilot remain in later milestones.

## Milestone 2 — saved views, range selection and distributions UI

Implemented in the 0.63.0 draft:

- Private saved definitions scoped to the signed-in account, Home and data mode.
  List and write operations recheck visibility, revision conflicts prevent stale
  changes, and removal of workspace membership deletes that account's views.
- Pointer drag and labelled UTC fields select a half-open interval. The URL,
  analytics query and evidence exports preserve its bounds.
- Distribution charts and bin tables label raw readings and bucket values
  separately. The web client validates distributions before rendering them.
- English, Finnish and Swedish labels and recovery messages are included.

Review and verification evidence is tracked in the draft pull request.

## Milestone 3 — data isolation and invalidation

Daily findings now check the active data mode when persisting both a result
and an error. Work that started in demo mode cannot recreate a snapshot or
failure record after the live-mode latch purges that data.

Daily findings also track the current and peer windows for each Home in SQLite.
Overlapping measurement inserts, weather changes at the selected location,
and opening observations that affect those windows invalidate the snapshot.
The worker reconciles pending archive writes before calculation and discards
results if the tracked evidence changes during its reads. Existing snapshots
receive a fresh evaluation on the next worker run after upgrade.

Stugu logical archive backups omit the archive generation row. On startup
after a restore, the archive creates a fresh generation. SQLite discards daily
findings and derived Analytics results tied to the old generation, fences
in-progress calculations, and advances the telemetry history revision.
Restarting with the same archive preserves existing results.

Scheduled CSV runs bind the data mode at the start of the query. A transition
before handoff requires a fresh run. NAS requests carry the mode and the
worker routes them to the same separate demo and live folders used by cloud
delivery. A job already handed off may finish in its assigned folder.
Legacy queued NAS requests require a fresh run because their mode is unknown.
Physical or third-party Timescale restores can preserve the archive generation
and require an explicit guarded rotation on the isolated restore target before
the API restarts. The appliance restore drill remains open.

SQLite now records immutable mode for new local measurements, legacy
readings, and outdoor temperatures. The additive migration leaves older rows
unclassified and preserves existing row IDs. The archive copies verified mode
through measurement queue writes, checkpoint replay, and corrections. Archive
retries without verified mode can write unclassified rows. A correction to a
verified archive row requires the same verified mode, and database guards
reject new source/mode contradictions and reassignment of existing verified
lineage. Workspaces still use the
irreversible mode latch for production reads until the query and aggregate
migration is ready.

Internal raw measurement and coverage reads can now request an explicit
verified mode. SQLite and Timescale filter before selecting limited results
or coverage boundaries. The hybrid reader discards an in-flight demo read if
the workspace activates live mode. Coverage shows the first and last verified
observations for each series. Gaps can still exist inside those bounds.
Existing Analytics queries retain their current behavior during the migration.

Verified mode supports query-time display and summary aggregates, including
counter deltas and time-weighted means. It scopes observations, rejected
quality counts, and consumption boundary samples to the requested mode.
Timescale can explicitly refresh a bounded range into separate verified
continuous aggregates. They group by mode and index each mode's series
independently. Compatibility reads and startup policies retain their existing
behavior. Verified reads still compute from raw observations while refresh
coverage is missing. Mergeable reads can use stored full UTC days after a
bounded refresh certifies them against the current archive generation.
Late inserts and corrections invalidate affected dates in the same write
transaction. Deletions and truncation invalidate the archive's certificates.
Archive maintenance prepares and refreshes at most one closed UTC day per
five-minute pass when the archive is caught up and the host admits background
work. It prioritizes the latest closed day and subsequently refreshes tracked
days changed by late observations. Persisted ordered states and appliance cost
still need work.

The bulk SQLite-to-Timescale importer now inventories and carries verified
demo/live tags and measurement recording times. It leaves unclassified history
unclassified. Older checkpoints replay affected tables and fill absent lineage
only when the destination payload and existing lineage agree.

The migration service can prepare and verify partial mode-scoped lookup
indexes for measurements, legacy readings and outdoor temperatures in both
stores. Existing keys and unclassified rows are preserved. Index work runs in
explicit maintenance so startup can avoid scanning historical data.

The migration service can stage a SQLite copy with mode-scoped measurement
identities. A verified live sample can coexist with an unclassified row
sharing the old key. The rebuild preserves row IDs, sequence high-water
marks, triggers, indexes and alert references. The bulk importer can rehearse
the same identities in a staging Timescale archive, retaining both payloads
and requiring exact matches by key and mode on resume and verification.
The archive writer detects the prepared key and keeps queued writes and
checkpoint replay scoped by mode. On prepared stores, compatibility history
and sensor detail reads prefer the verified row on a shared key and retain
unclassified rows that have no verified counterpart. Selection precedes
pagination, quality filters and query-time bucketing. Prepared archive history
charts use certified canonical aggregates for covered UTC days and canonical
source readings for gaps and partial days. Metadata-bearing history reads
still return the latest source record's metadata.
Prepared archive Analytics rollups also use canonical observations for display
and summaries. Ordered counters and time-weighted means reuse current
canonical states and read pending days, partial buckets and the open tail
from canonical observations. Ordered quality exclusion counts use certified
daily aggregates for complete UTC days and read source observations for gaps
and partial days. Compatibility counts use canonical observations and
verified counts stay scoped to the requested mode. Prepared mergeable Analytics reads use certified
continuous aggregates for complete UTC days and canonical rows for gaps and
partial days. Maintenance reconciles colliding keys for each day before
forcing its refresh. Inserts, corrections, deletion, and archive replacement
invalidate the corresponding certificates. The gated worker alternates
between canonical and verified aggregate maintenance and backfills retained
canonical history one day at a time. Thermal and moisture history apply the
same quality weighting to certified aggregate groups and canonical source
readings. Fixed-interval reads also use certified days while preserving the
whole final bucket and UTC day boundaries. Energy
and power costs on prepared stores select canonical observations before
quality filtering, predecessor selection and price allocation. Prepared
archive cost queries use rebuilt canonical ordered states once their algorithm
version and write generation are current. Pending or invalidated cost variants
fall back to canonical rows while the worker rebuilds them. Compatibility
aggregate migration and production cutover validation remain open. A rehearsal
on TimescaleDB 2.28.3 rejected direct continuous aggregates over the canonical
subquery, its view, and a self-join of the measurement hypertable.

The staging migration CLI prepares canonical aggregates one closed UTC day
at a time and skips already certified days. Read-only verification checks
the requested date range against current archive and deletion generations
and requires the four canonical continuous aggregates. A TimescaleDB
2.28.3 staging rehearsal certified two days, kept a verified and unclassified
key collision to one observation, and rebuilt the day invalidated by a late
correction. Full cutover and rollback evidence remains open.

Analytics checks the active mode when work is admitted, when source reads
finish, before a query enters the cache, and before HTTP and MCP responses
are returned. An in-flight demo query or coverage read is rejected if live
activation wins the race. The explorer clears demo results and their export
actions on this conflict. Reloading keeps the selected scope and requests
live data.

Verified Analytics execution now carries the same mode through coverage,
archive rollups, raw fallback and energy or power boundary reads. Both stores
filter lineage before selecting a predecessor or exact-end counter reading.
Mixed-lineage fixtures verify agreement between archive rollups and raw
fallback. Production Analytics still uses compatibility reads pending cutover.

The staging API can opt the Analytics query, coverage and calendar comparison routes and
the corresponding MCP tools into verified reads with
`ANALYTICS_MEASUREMENT_LINEAGE=verified`. A preflight checks the actual SQLite
keys and the configured archive's current key before any cached response or
query is used. Analytics hides data and export actions while that preflight
fails. Calendar comparison applies verified scope to both available periods and
their summaries. It preserves the period selection if storage preparation fails
and shows the storage error with a refresh action. Restoring the default
compatibility setting requires an API restart.
Manual exports inherit the Analytics query mode. Scheduled CSV exports apply
the same storage check and keep the mode captured at run start. A failed
verified archive read stops delivery instead of sending a partial file to
the NAS or cloud destination.

The thermal history reader can weight and bucket verified observations in
SQLite and Timescale. Certified archive days and raw reads use the same
mode and quality filters. MCP tools, HTTP thermal routes, and the durable
thermal isolation and moisture response worker use that scope for indoor
calibration in staging. Isolation and moisture comparison also scope the
history used to select sensors. Saved comparison results, pending jobs and
the last-good fallback are scoped by lineage so compatibility data stays
available for rollback. Home Performance uses the same durable separation
and verified reads for climate, recovery, energy meters and outdoor history
in its saved HTTP results and live MCP tool. Configured opening events and
operator maintenance records retain their existing evidence rules.

Staged sensor forecasts use verified hourly measurements, observed outdoor
history and a recent verified anchor in the active mode. The verified model
trains on closed hours and retains daily evaluations separately from
compatibility. Changes to closed-hour evidence invalidate forecast reuse.
HTTP and read-only MCP forecast entry points check storage readiness and reject
an in-flight mode change. Analytics diagnostics scope its forecast evidence
to the same mode. The future weather forecast remains provider input.

Staged Daily Findings uses verified indoor, meter and observed outdoor data
for the current and peer periods. Opening activity uses its existing source
rules. Verified runs and their evidence revisions are stored separately from
compatibility. Late verified evidence in a comparison period schedules a
rebuild, and a revision or mode change during a run discards its result.
HTTP and read-only MCP reject unprepared storage before showing saved findings.

Staged electricity cost and summaries filter the cumulative meter and power
samples before selecting boundary readings or calculating price overlaps.
Verified cost queries use the bounded raw archive path with the same tariff and
cost allocation as compatibility. Invoice comparisons use the same scoped
summary. Projections use verified meter and outdoor evidence and the optimizer
scopes its meter profiles to the same mode. Both check preparation before
reusing results. The staged raw cost path still needs target Pi measurements.

Still to implement:

- Finish the SQLite/Timescale inventory and coordinated migration of
  mode-scoped storage identities. Verify index preparation on an appliance.
  Existing database-wide demo-to-real isolation remains the production boundary
  until that migration and restore/rollback checks pass.
- Rebuild and validate affected aggregate identities and queries; prove demo
  observations cannot contribute to live summaries, model calibration, exports
  or recovery imports, including an in-flight mode transition. Preserve real
  history and immutable ownership. Unknown legacy lineage must fail closed.
- Audit additional late-data dependencies and third-party or physical restore
  paths. Generic query caches already use telemetry-history revisions. Verify
  logical archive recovery and late-data processing on a representative
  installation.
- Record migration size/runtime, archive preparation behavior, backup/restore,
  cancellation and ingestion/foreground impact on a representative Pi.

## Milestone 4 — adaptive persistence, execution and review

New local measurements record the originating SQLite write time. Both
checkpoint and queued archive copies preserve it independently of the
measurement and archive-ingest times. A correction with unknown lineage
cannot inherit the old value's recording time. Earlier rows remain unknown.
Recording time alone cannot establish when a transaction or complete hour
became visible to the prospective detector.

Owner and Admin accounts can read and change revisioned Home monitoring
settings through the v2 settings route. Shadow opt-in starts a new Home
baseline, resets retain their actor and reason, and duplicate retries return
the original revision. Owners and Admins can also set temperature reference
groups for a target, using two or more comparable peers or one designated
reference thermometer. Approval records the comparable placement. Settings
reject sensors outside the Home, disabled sensors and known source aliases.
Changing the groups renews the Home baseline in shadow mode. Live activation
purges demo settings, and a transition to shared authority revokes opt-in and
reference approvals. The detector still needs to qualify the references against
prospective evidence.

Prospective stream epochs now persist the Property, Home, sensor, metric, data
mode, effective boundary and recording time. Configuration changes invalidate
the current epoch even if values change back before the detector reads them.
Moving or rebinding a comparison sensor requires fresh placement approval. An
older opt-in cannot backdate an epoch past the start of configuration tracking.
Closed-hour captures now record each eligible observation or evidence gap at
the SQLite snapshot time. The capture uses mode-verified readings with known
recording times, validates units and source quality, and measures coverage
against occupied reporting intervals. An epoch keeps a consistent observed
producer. SQLite retention marks pruned history so the collector can withhold
an incomplete hour. A late write cannot revise an already sealed hour.
A background pass now collects opted-in streams under the shared analytics
governor after startup grace. It rotates across Homes, limits catch-up to 48
hours, checkpoints each stream in SQLite, and pauses on host pressure.
The offline climate screen uses four chronological weeks to fit the existing
daily-profile and thermal candidates, compare them on matching selection
hours, calibrate residuals, and report skill and range coverage on a held-out
week. It requires a 5% MAE improvement against the stronger fixed baseline
and 95% empirical range coverage. Weather and indoor readings must have been
available at the forecast cutoff. Run `npm run evaluate:adaptive -- --climate-qualification`
for a synthetic receipt. The shadow worker now runs the indoor-only screen
in its governed fit worker after a complete four-week cohort has elapsed.
It stores immutable reports with an input digest, rejects publication if
the epoch or evidence changed, and uses fresh cohorts after insufficient
coverage or rejection. Technically qualified indoor profiles now write
immutable next-hour shadow predictions, with both fixed baselines and the
input digest, before the target hour starts. Sealed observations or gaps
produce separate immutable outcome rows. The ledger records expired captures
explicitly, rolls off after 90 days, and follows epoch and mode cleanup.
The shadow detector now calibrates against prior prospectively recorded
forecast errors, persists its decision cursor and episode revisions, and
freezes the profile and calibration on the first breach. Missing evidence
marks an active episode stale. Recovery requires three consecutive usable
hours and a seven-day freeze expires the model. The detector now records
two-hour guards for same-Home opening and heating-setting changes known
when the target was sealed. The guard interrupts the detection sequence
and excludes the error from calibration. Historical rows without recording
provenance and uncertain equipment reports do not create guards. The
shadow worker now seals current provider weather observations with their local
recording time, location, source, and station. Older rows with unknown lineage,
backfills, corrections after capture, and a different location or producer do
not enter the sealed evidence. Live temperature qualification considers the
thermal candidate when all four blocks have at least 80% available outdoor
hours. Qualified thermal models use weather known at issue time, including for
frozen episodes. Existing indoor-only qualifications stay active for their
current epochs. Prospective pilot evidence remains open.

The synthetic shadow replay now runs qualified models and paired fixed
baselines against a separate event week. It detected the temperature,
humidity and CO2 steps in two usable hours each. The learned detector also
opened unmatched episodes in several nuisance fixtures, including a known
opening, a weather front, late backfill and a late heating transition. Model
qualification and synthetic detection leave promotion pending independent
evidence and remediation of the false episodes.

The next forecast input policy kept known opening observations and backfill
outside the collection horizon out of future forecasts. On the original
synthetic regression fixtures, that removed two unmatched episodes and
preserved detection in two usable hours for all three sustained changes. The
known-opening case scored one fewer hour while a clean forecast origin was
unavailable. Late heating, temperature recovery and the weather front still
produced four unmatched episodes in total. Historical decisions are preserved.

The offline weather-driver experiment reduced the original weather-front
fixture from one unmatched episode to zero. On three new front fixtures it raised
unmatched episodes from three to six, and both policies missed the new
cold-room event during a warm front. Both detected the same event without the
front in two usable hours. The replay reports signed event matches
and the direction of any episode already active at event onset. The production
forecast policy remains at v2.

Approved temperature reference groups now build a same-Home shadow baseline
from independently sealed paired hours. Four chronological weeks qualify the
offset and peer agreement, with at least 120 calibration pairs. Shadow
decisions require day-level paired coverage, withhold comparisons during
opening or heating guards and peer disagreement, and retain candidate,
stale, and resolved episode revisions. The detector treats late captures as
missing for the original decision. Its comparisons describe a changed
relationship between sensors. Real-Home qualification remains open.

A separate synthetic reference replay detected both held-out 48-hour offset
changes in 12 usable hours with the learned and fixed comparators. Peer disagreement
made an existing episode stale until paired coverage recovered. Late backfill
and a common outage reduced coverage without opening episodes. The fixed
offset carried an unmatched candidate into the holdout for a fixture whose
initial offset settled before calibration. On the same admitted pairs, the
Home Performance offset check detected the changes after 19 and 17 usable
hours and flagged the reversal at recovery in each case. Its rolling
48-hour replay cadence is specific to the synthetic comparison.

Signed-in Owners and Admins can retrieve stored shadow episodes and their
revision history through the v2 findings routes. Requests are scoped to an
active local Home and explicit data mode. Historical epochs are marked on the
response, and findings remain private to the diagnostics routes. Owners and
Admins can save a private disposition, note, or reported recovery against the
current finding revision. Reviews are append-only, exact retries return the
original record, and finding detail returns the caller's latest review.
Each new review links to a private, immutable summary of up to three retained
evidence hours and the reviewed revision. A bounded worker pass backfills
legacy reviews before hourly detail is pruned, preserving missing evidence as
it was recorded. Exact retries keep the same summary. Live-mode activation
removes demo review summaries with their reviews.
The background worker also retires terminal finding revisions and
superseded artifacts after 365 days. It protects active and stale findings,
models in use, and artifacts linked from retained hourly evidence. Retired
findings leave the diagnostics list and old deep links can return to current
findings. Stable revision sequences and private review links survive
retirement. Storage caps now limit each Home to 10,000 retained episodes and
each stream to 128 model artifacts across versions and epochs in the active
data mode. At the limit, new fitting and detection pause for the affected
scope while existing findings can still resolve and be reviewed. Retirement
frees capacity for work to resume. The snapshot reports the affected streams
and preserves their last known evidence coverage.
The combined snapshot reports visible stream readiness and scope-wide counts,
with separate snapshot-bound cursors for streams and findings. Finding detail
pages the retained observations or reference offsets, their calibrated ranges,
and the recorded context and model references. Later observations do not
rewrite the evidence shown for an earlier decision.

Data & analytics now gives signed-in Owners and Admins a private Adaptive Home
panel for the active local Home and data mode. It shows readiness, retained
findings, recorded evidence and revision history. Finding links restore on
reload and browser Back. Reviewers can record a disposition, note and reported
recovery. Learning settings support enabling private evaluation, approved
temperature reference groups and starting a new baseline with a reason.

Continue milestones A–F in the adaptive plan: authorized evidence audit,
complete causal evaluation matrix and verify performance on the target Pi.
Use the private review UI to gather reviewed events from consenting Homes
under the pilot's evidence and resource gates.

The Adaptive Home benchmark provides a disposable, repeatable off/shadow
comparison for the target Pi. It exercises the compiled worker during
authenticated HTTP measurement ingestion and foreground reads. It reports
actual overlap, qualified model counts, a cancellation probe and the measured
resource gates. A local rehearsal verifies the harness and does not certify
target Pi performance or the archive under real ingestion.

Snapshot streams and findings pages resolve evidence epochs in one read
transaction per batch. They reuse Home settings, enabled metric lookups and
prepared statements while checking stream eligibility and comparison approval
against the current configuration.
Visibility checks read sensor ownership directly, and stream progress reads
reuse prepared queries for closed-hour coverage, decisions and artifact limits.
The worker seals up to two closed hours and their progress checkpoint in a
single transaction, rechecks the epoch on every batch, and yields between
batches so foreground requests and cancellation can run.

Reuse the existing forecasters and reliability rules. Their six-hour forecast
display gate is not a qualification gate for one-hour anomaly detection. Freeze
selection policies before final holdout; test sensor reference comparisons
separately. Requests read persisted results and never start numerical fitting.

## Milestone 5 — evidence-gated advisory pilot

Requires consenting Homes, trustworthy lineage, at least eight Home-weeks over
three Homes, the spec's independently reviewed events and Pi resource results.
These are external evidence requirements, not software tests. Inadequate data
keeps a capability in shadow. Publication and appliance installation require
separate authorization. Heating planning, ventilation learning and predictive
maintenance retain their later, separately specified evidence gates.

## Acceptance record

This ledger must distinguish source implementation, automated verification,
visual acceptance, prospective model evidence and deployed verification. Record
the exact verification receipt in the handoff; no UI acceptance or appliance
pass can be inferred from backend tests. Milestones 3–5 remain incomplete.
