#!/usr/bin/env node
import { execFile, execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { arch, cpus, platform, totalmem } from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

const HOUR_MS = 3_600_000;
const MIB = 1_048_576;
const FIXTURE = "adaptive-appliance-workload/v1";
const childCommand = promisify(execFile);
const entryPath = fileURLToPath(import.meta.url);
const root = fileURLToPath(new URL("..", import.meta.url));
const budgets = {
  jobDeadlineMs: 30_000, additionalPeakRssMiB: 128, snapshotP95Ms: 200,
  ingestionRegressionPercent: 10, foregroundP95RegressionPercent: 10,
};

function intArgument(raw, name, { from, to }) {
  const number = Number(raw);
  if (!Number.isSafeInteger(number) || number < from || number > to) {
    throw new Error(`--${name} must be an integer between ${from} and ${to}`);
  }
  return number;
}

async function describeHost() {
  const board = await readFile("/proc/device-tree/model", "utf8").then((value) => value.replace(/\0/g, "").trim(), () => null);
  return {
    platform: platform(), arch: arch(), board, raspberryPi4: platform() === "linux" && /^Raspberry Pi 4 Model B\b/u.test(board ?? ""),
    logicalCpus: cpus().length, memoryMiB: Math.round(totalmem() / MIB), node: process.version,
  };
}

function git(...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trim();
}

async function onePhase({ mode, seconds, anchor }) {
  const { stdout } = await childCommand(process.execPath,
    [entryPath, "--phase", mode, "--seconds", String(seconds), "--anchor", String(anchor)],
    { cwd: root, timeout: (seconds + 90) * 1_000, maxBuffer: 1_048_576, windowsHide: true });
  return JSON.parse(stdout);
}

function regression(baseline, candidate, better) {
  if (!(baseline > 0) || !(candidate > 0)) return null;
  return (better === "lower" ? candidate / baseline - 1 : 1 - candidate / baseline) * 100;
}

function comparePhases({ off, shadow }) {
  const additionalPeakRssMiB = Math.max(0, shadow.peakRss - off.peakRss) / MIB;
  const workerMaxMs = Math.max(...shadow.workerPasses.map(({ elapsedMs }) => elapsedMs));
  const ingestionRegressionPercent = regression(off.ingestion.samplesPerSecond, shadow.ingestion.samplesPerSecond, "higher");
  const foregroundP95RegressionPercent = regression(off.foregroundReads.p95Ms, shadow.foregroundReads.p95Ms, "lower");
  const snapshotP95Ms = shadow.adaptiveReads.overlappingP95Ms;
  const exercised = off.seededHours > 0 && off.seededHours === shadow.seededHours
    && off.qualifiedModels.climate + off.qualifiedModels.reference === 0
    && shadow.qualifiedModels.climate > 0 && shadow.qualifiedModels.reference > 0
    && shadow.ingestion.overlapSamples > 0 && shadow.foregroundReads.overlappingRequests > 0
    && snapshotP95Ms !== null && ingestionRegressionPercent !== null && foregroundP95RegressionPercent !== null;
  const checks = {
    exercised,
    workerDeadline: workerMaxMs <= budgets.jobDeadlineMs && shadow.workerPasses.every(({ state }) => state === "idle"),
    cancellation: shadow.cancellation?.observedRunning === true && shadow.cancellation.finalState === "stopped"
      && shadow.cancellation.elapsedMs <= budgets.jobDeadlineMs,
    peakMemory: additionalPeakRssMiB <= budgets.additionalPeakRssMiB,
    snapshot: snapshotP95Ms !== null && snapshotP95Ms < budgets.snapshotP95Ms,
    ingestion: ingestionRegressionPercent !== null && ingestionRegressionPercent <= budgets.ingestionRegressionPercent,
    foreground: foregroundP95RegressionPercent !== null && foregroundP95RegressionPercent <= budgets.foregroundP95RegressionPercent,
  };
  return { additionalPeakRssMiB, workerMaxMs, snapshotP95Ms, ingestionRegressionPercent, foregroundP95RegressionPercent, checks };
}

async function benchmark({ seconds, pairs }) {
  const anchor = Math.floor(Date.now() / HOUR_MS) * HOUR_MS - HOUR_MS;
  const startedAt = new Date().toISOString();
  const host = await describeHost();
  const input = { commit: git("rev-parse", "HEAD"), dirty: git("status", "--porcelain").length > 0, seconds, pairs, anchor };
  const trials = [];
  for (let index = 0; index < pairs; index++) {
    const order = index % 2 === 0 ? ["off", "shadow"] : ["shadow", "off"];
    const phases = {};
    for (const mode of order) phases[mode] = await onePhase({ mode, seconds, anchor });
    trials.push({ order, ...phases, comparison: comparePhases(phases) });
  }
  const workloadExercised = trials.every(({ comparison }) => comparison.checks.exercised);
  const budgetsPassed = trials.every(({ comparison }) => Object.values(comparison.checks).every(Boolean));
  const unchanged = input.commit === git("rev-parse", "HEAD") && !input.dirty && git("status", "--porcelain").length === 0;
  return {
    schema: "stugu-adaptive-resource-benchmark/v1", fixture: FIXTURE, startedAt, finishedAt: new Date().toISOString(),
    host, input, budgets, workloadExercised, budgetsPassed, piResourceEvidence: host.raspberryPi4 && unchanged && budgetsPassed,
    limitations: [
      "Synthetic SQLite fixture with accelerated background passes and the production compiled fitter.",
      "An isolated loopback API serves synthetic traffic. Connected integrations, archive performance and operational pilot evidence are separate.",
    ],
    trials,
  };
}

const { values } = parseArgs({
  options: {
    phase: { type: "string" }, anchor: { type: "string" }, seconds: { type: "string", default: "12" },
    pairs: { type: "string", default: "3" }, output: { type: "string" }, "require-pi": { type: "boolean" },
  },
});
const seconds = intArgument(values.seconds, "seconds", { from: 5, to: 60 });
if (values.phase) {
  const anchor = intArgument(values.anchor, "anchor", { from: 0, to: Number.MAX_SAFE_INTEGER });
  const { runAdaptiveBenchmarkPhase } = await import("./adaptive-benchmark/workload.mjs");
  process.stdout.write(JSON.stringify(await runAdaptiveBenchmarkPhase({ mode: values.phase, seconds, anchor })));
} else {
  if (values.anchor !== undefined) throw new Error("--anchor is reserved for the isolated benchmark process");
  const report = await benchmark({ seconds, pairs: intArgument(values.pairs, "pairs", { from: 1, to: 5 }) });
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (values.output) await writeFile(values.output, serialized, { flag: "wx" });
  process.stdout.write(serialized);
  if (!report.workloadExercised || (values["require-pi"] && !report.piResourceEvidence)) process.exitCode = 1;
}
