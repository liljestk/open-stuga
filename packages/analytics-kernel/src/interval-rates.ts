interface RateWindow<K extends string> {
  start: number;
  end: number;
  rates: Record<K, number | null>;
}

interface RateAccumulator<K extends string> {
  weighted: Map<K, number>;
  duration: Map<K, number>;
}

function accumulateRates<K extends string>(
  target: RateAccumulator<K>, rates: Record<K, number | null>, duration: number,
): void {
  for (const key of Object.keys(rates) as K[]) {
    const rate = rates[key];
    if (rate === null || !Number.isFinite(rate)) continue;
    target.weighted.set(key, (target.weighted.get(key) ?? 0) + rate * duration);
    target.duration.set(key, (target.duration.get(key) ?? 0) + duration);
  }
}

/** Average interval rates by elapsed time on the same UTC grid as analytics. Gaps leave a rate blank. */
export function bucketIntervalRates<K extends string>(
  intervals: readonly RateWindow<K>[],
  { start, end, bucketMs }: { start: number; end: number; bucketMs: number },
): Map<number, Omit<RateWindow<K>, "rates"> & { rates: Partial<Record<K, number | null>> }> {
  const buckets = new Map<number, RateAccumulator<K>>();
  const ordered = [...intervals].sort((a, b) => a.start - b.start);
  for (const [index, interval] of ordered.entries()) {
    const from = Math.max(start, interval.start);
    const to = Math.min(end, interval.end, ordered[index + 1]?.start ?? end);
    for (let bucket = Math.floor(from / bucketMs) * bucketMs; bucket < to; bucket += bucketMs) {
      const duration = Math.min(to, bucket + bucketMs) - Math.max(from, bucket);
      if (duration <= 0) continue;
      const accumulator = buckets.get(bucket) ?? { weighted: new Map<K, number>(), duration: new Map<K, number>() };
      accumulateRates(accumulator, interval.rates, duration);
      buckets.set(bucket, accumulator);
    }
  }
  return new Map([...buckets].map(([bucket, { weighted, duration }]) => {
    const windowStart = Math.max(bucket, start);
    const windowEnd = Math.min(bucket + bucketMs, end);
    const width = windowEnd - windowStart;
    const rates = Object.fromEntries([...weighted].map(([key, sum]) =>
      [key, duration.get(key) === width ? sum / width : null],
    )) as Partial<Record<K, number | null>>;
    return [bucket, { start: windowStart, end: windowEnd, rates }];
  }));
}
