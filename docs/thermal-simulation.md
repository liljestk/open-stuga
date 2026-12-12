# Effective room thermal simulation and isolation comparison

Stugu 0.2.0 adds an experimental, sensor-scoped first-order thermal
model. Its purpose is to compare measured indoor temperature with a transparent
weather-response baseline and make the unexplained residual visible. It is not
CFD, an EnergyPlus replacement, or a method for deriving physical wall values.

## Model

The engine uses the exact discrete form of:

```text
dTin/dt = (Tout + L - Tin) / tau
```

- `tau` is an **effective thermal time constant**.
- `L` is an **effective equilibrium lift** combining average HVAC, occupants,
  appliances, and solar gains that were not measured independently.
- `residual = observed - simulated`.

Both fitted values describe the dataset and model assumptions. They are not a
wall U-value, air-change rate, material heat capacity, leakage measurement, or
HVAC efficiency.

## Data and readiness

Fresh FMI or Open-Meteo outdoor temperatures for a house are stored in a
separate `outdoor_temperature_samples` boundary table. They are keyed by the
house location using an opaque digest so moving the house cannot mix
observations from two places. Changing or clearing the location deletes the
old boundary rows, and normal telemetry retention applies to them.
Forecasts and stale cache fallbacks are not stored as observations. Outdoor
boundaries never enter the indoor measurement registry.

Calibration requires at least 48 usable indoor/outdoor transitions and 24
hours of overlap. Seven days is the minimum window for a result to graduate
from provisional solely on duration. The engine:

- uses canonical temperature samples, excluding stale and replay data;
- quality-weights and aggregates dense input into five-minute UTC buckets in
  SQLite before fitting, bounding synchronous work and chart output;
- linearly aligns timestamped outdoor observations only across gaps of at most
  two hours;
- fits every heat-pump-off stretch of at least two hours, so a cycling heat
  pump still leaves enough evidence; each stretch is simulated from its own
  first reading and the 24-hour gate counts their total length;
- accepts irregular canonical intervals from five minutes to two hours;
- uses chronological training/tuning/untouched-validation partitions and
  robust (iteratively reweighted) fitting;
- searches the time constant continuously on a log scale from 2 to 1,000
  hours and warns with `TIME_CONSTANT_AT_SEARCH_LIMIT` when the best fit is at
  either end;
- adds a daily (24-hour) cycle term for sun and occupancy when it lowers the
  selection error by at least 2%, so the constant lift no longer absorbs it;
- reports a 90% moving-block bootstrap interval (6-hour blocks, 200 resamples,
  seeded by the data so it is reproducible) for the time constant, and the
  lift refitted at its ends;
- compares validation error with a persistence baseline;
- reports weak parameter identification (an interval wider than 4×) and
  out-of-range scenarios.

The moisture-response model uses the same fitting framework (response time from
0.5 to 1,000 hours, outdoor coupling and offset, optional daily cycle) and
reports its response-time interval in `quality.responseTimeLowHours` and
`quality.responseTimeHighHours`.

Heat-pump evidence is read in time order and collapsed into runs of identical
states, so a long window costs memory per state change rather than per poll.
The read is bounded by the fastest plausible poll rate instead of a fixed row
count.

Until the gates are met, the endpoint returns an `insufficient-data` result
with counts and reason codes. It never substitutes the current outdoor value
for missing historical weather. The bundled demo includes a separately marked
`mock` outdoor series so the workflow can be evaluated without waiting.

## API and UI

```http
GET /api/v1/houses/{houseId}/thermal-simulation
    ?sensorId={sensorId}
    &from={ISO timestamp}
    &to={ISO timestamp}
    &horizonHours=12
    &scenarioOutdoorTemperatureC=-10
```

The API defaults to seven days and caps one synchronous calibration request at
14 days. Five-minute database aggregation and a 5,000-bucket fit/output budget
keep dense local telemetry from turning one request into unbounded CPU or JSON.

The optional scenario changes only the future outdoor boundary. Without
measured HVAC state, the model must not claim to simulate heating-off, setpoint,
window, or ventilation interventions.

The Twin renders four distinct concepts:

- observed temperature;
- simulated temperature;
- an empirical model band;
- a separate signed residual plot.

A whole-home comparison is also available on demand:

```http
GET /api/v1/houses/{houseId}/thermal-isolation
    ?from={ISO timestamp}
    &to={ISO timestamp}
```

The Data & analytics panel shows a saved result instead.
`GET /api/v2/analytics/thermal-isolation?houseId=…&dataMode=…&windowDays=7`
(1, 7 or 14 days) reads the latest saved analysis. **Recalculate** sends a
`POST` to the same path, which queues a background update, and the panel checks
for the new result every 5 seconds for up to two minutes.
`/api/v2/analytics/moisture-response` works the same way.

When a Home has a monitored heat pump, both comparisons use periods when its
reports verify that it was off. The fit requires about 24 hours of paired
indoor and outdoor readings in stretches of at least two hours. Active and
unknown periods, with the surrounding settling time, are excluded even when
they make up most of the selected window.

Each enabled temperature sensor is calibrated independently against the same
outdoor boundary. A usable fitted time constant `tau` is converted into a
0–100 **24-hour thermal-retention score**:

```text
score = 100 * exp(-24 / tau)
```

The score is the percentage of the fitted indoor state retained 24 hours after
an outdoor-temperature step under the model assumptions. Higher means slower
weather response. It is accompanied by the effective time constant, the 50%
response time (`tau * ln(2)`), the modeled 24-hour outdoor response, validation
skill relative to last-value persistence, synchronized sensor temperature
spread, confidence, and the score's 90% interval (from the time-constant
interval).

Sensor scores are combined with medians: sensor → room, room → floor, and floor
→ house. This prevents one densely instrumented room from dominating a floor or
the house. Rooms without a usable sensor remain visible as missing evidence;
they are never assigned an inferred score. The API ranks only scored peers at
the same scope level and reports partial coverage explicitly. Aggregate time
constants and 50% response times are derived from the aggregate retention score,
so the displayed metrics describe the same modeled response.

Despite the product label, this remains an empirical **thermal isolation
comparison**, not a physical insulation measurement. The response mixes the
envelope, thermal mass, HVAC, ventilation, solar and internal gains, occupancy,
and sensor placement. It must not be presented as a U-value, airtightness or
blower-door result, energy certificate, or building-code assessment.

Simulated points are computed on demand and are never written to measurement
history. The historical line is an in-sample fitted reconstruction, not a
holdout backtest; the reported validation metrics use the untouched final time
partition. A scenario beyond the calibrated outdoor envelope or longer than 48
hours is explicitly marked provisional. If the latest aligned observation is
more than two hours before the requested scenario start, the API reports a
stale-anchor warning and withholds future points.

## Moisture response comparison

The analytics page exposes a separate moisture model:

```http
GET /api/v1/houses/{houseId}/moisture-response
    ?from={ISO timestamp}
    &to={ISO timestamp}
```

It requires paired indoor temperature and relative humidity plus persisted
outdoor temperature and relative humidity. Both sides are converted to water-
vapor pressure with the Buck equation using the meteorological liquid-water
reference, including below freezing; raw relative-humidity percentages at
different temperatures are never compared directly. The model
reports response time, fitted outdoor coupling, indoor moisture excess,
chronological validation skill, coverage, and confidence.

This is intentionally not part of the thermal-isolation score and has no
good/bad rating. Ventilation, leakage, occupants, showers, cooking, laundry,
plants, HVAC, dehumidification, condensation, material sorption, and sensor
placement remain mixed into the response. It is not an airtightness, dampness,
mould, condensation-risk, or building-code assessment.

## Path to higher fidelity

The next useful inputs are durable HVAC state/energy, window and door state,
stable room identifiers, room volume, and typed envelope/opening topology. A
multizone airflow engine such as CONTAM or Modelica belongs behind a separate
adapter after those boundary conditions exist. CFD remains an offline expert
workflow until detailed geometry, diffuser flows, surface temperatures, and
validation measurements are available.
