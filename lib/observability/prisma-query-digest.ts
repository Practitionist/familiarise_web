/**
 * One grouped Prisma query log per instance per window, instead of one Sentry
 * log line per slow query.
 *
 * The per-query `[Prisma:SLOW_QUERY]` line was most of the Sentry Logs volume
 * (389,277 items in 30 days) and still missed the N+1 shape, because each
 * statement of an N+1 is fast on its own. This digest groups both:
 *
 * - Slow statements, by `VERB table`: how many crossed the threshold, and the
 *   slowest.
 * - N+1 suspects: the same SQL text repeated `n1Repeats` or more times inside
 *   one burst (statements separated by less than `burstGapMs`, and at most
 *   `burstMaxMs` long, so a continuously busy instance still closes bursts
 *   and does not merge many requests into one). A Netlify
 *   function instance serves one request at a time, so a burst is in practice
 *   one request. A loop of `findUnique` calls is one SQL text with different
 *   bind parameters, so it repeats.
 *
 * The window flushes lazily, on the first statement after it ends. A frozen or
 * recycled instance loses its last window, which is fine for a trend signal.
 * Nothing is emitted for a window with nothing to report. Only the verb and
 * table name of each statement are kept, never parameter values or literals.
 */

export type QueryDigestOptions = {
  slowMs: number;
  emit: (line: string, attributes: Record<string, string | number>) => void;
  windowMs?: number;
  burstGapMs?: number;
  burstMaxMs?: number;
  n1Repeats?: number;
  now?: () => number;
};

type Bucket = { count: number; maxMs: number };
type N1Bucket = { bursts: number; maxRepeats: number };

const TOP = 5;

export function summarizeSql(sql: string): string {
  const trimmed = sql.trim();
  const verb = /^([A-Za-z]+)/.exec(trimmed)?.[1].toUpperCase() ?? "QUERY";
  const table =
    /\b(?:FROM|INTO|UPDATE)\s+(?:"[^"]+"\.)?"?([A-Za-z0-9_]+)"?/i.exec(
      trimmed,
    )?.[1] ?? "unknown";
  return `${verb} ${table}`;
}

export function createQueryDigest(opts: QueryDigestOptions) {
  const windowMs = opts.windowMs ?? 5 * 60_000;
  const burstGapMs = opts.burstGapMs ?? 1_000;
  const burstMaxMs = opts.burstMaxMs ?? 5_000;
  const n1Repeats = opts.n1Repeats ?? 10;
  const now = opts.now ?? Date.now;

  let windowStart = now();
  let total = 0;
  let slow = new Map<string, Bucket>();
  let n1 = new Map<string, N1Bucket>();
  let burst = new Map<string, number>();
  let lastAt = -Infinity;
  let burstStart = -Infinity;

  function closeBurst(): void {
    for (const [sql, repeats] of burst) {
      if (repeats < n1Repeats) continue;
      const key = summarizeSql(sql);
      const b = n1.get(key) ?? { bursts: 0, maxRepeats: 0 };
      b.bursts += 1;
      b.maxRepeats = Math.max(b.maxRepeats, repeats);
      n1.set(key, b);
    }
    burst = new Map();
  }

  function flush(at: number): void {
    if (slow.size > 0 || n1.size > 0) {
      const slowTop = [...slow]
        .sort((a, b) => b[1].count - a[1].count || b[1].maxMs - a[1].maxMs)
        .slice(0, TOP)
        .map(([k, b]) => `${k} x${b.count} max ${Math.round(b.maxMs)}ms`);
      const n1Top = [...n1]
        .sort((a, b) => b[1].maxRepeats - a[1].maxRepeats)
        .slice(0, TOP)
        .map(([k, b]) => `${k} x${b.maxRepeats} in ${b.bursts} burst(s)`);
      const slowCount = [...slow.values()].reduce((s, b) => s + b.count, 0);
      opts.emit(
        `[Prisma:QUERY_DIGEST] ${Math.round((at - windowStart) / 1000)}s, ` +
          `${total} statements; slow (>${opts.slowMs}ms): ${slowCount}` +
          (slowTop.length ? ` [${slowTop.join("; ")}]` : "") +
          `; N+1 suspects: ${n1.size}` +
          (n1Top.length ? ` [${n1Top.join("; ")}]` : ""),
        {
          statements: total,
          slowCount,
          n1Suspects: n1.size,
          windowSeconds: Math.round((at - windowStart) / 1000),
        },
      );
    }
    windowStart = at;
    total = 0;
    slow = new Map();
    n1 = new Map();
  }

  return {
    record(e: { query?: string; duration: number }): void {
      const at = now();
      if (at - lastAt > burstGapMs || at - burstStart > burstMaxMs) {
        closeBurst();
        burstStart = at;
      }
      if (at - windowStart >= windowMs) flush(at);
      lastAt = at;
      total += 1;
      const sql = e.query ?? "";
      burst.set(sql, (burst.get(sql) ?? 0) + 1);
      if (e.duration > opts.slowMs) {
        const key = summarizeSql(sql);
        const b = slow.get(key) ?? { count: 0, maxMs: 0 };
        b.count += 1;
        b.maxMs = Math.max(b.maxMs, e.duration);
        slow.set(key, b);
      }
    },
  };
}
