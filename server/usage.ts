import { family, type ModelFamily, type ModelRates } from "./pricing.ts";

/**
 * One assistant message's billed usage, the unit both money figures are built
 * from: `/api/spend` (server/spend.ts) and Data Viz (server/metrics.ts). Kept
 * in one place so the two tabs can never price the same transcript
 * differently.
 *
 * Claude Code writes a streamed message as several lines (one per content
 * block) that repeat the same `message.id` and `usage`, and a resumed session
 * replays earlier turns into a new file. Callers therefore key rows by `id`
 * and fold copies together with {@link mergeUsage} (largest value per bucket)
 * before pricing them with {@link priceUsage}.
 */
export interface UsageRow {
  id: string;
  /** UTC date (YYYY-MM-DD) of the first copy that carried a timestamp, or "". */
  day: string;
  tier: ModelFamily | "other";
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

/** Day strings repeat millions of times; intern them so rows share one copy. */
const dayIntern = new Map<string, string>();
function intern(day: string): string {
  const hit = dayIntern.get(day);
  if (hit) return hit;
  dayIntern.set(day, day);
  return day;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

let noIdSeq = 0;

/**
 * The id one assistant message's lines share: `message.id`; without one, the
 * API `requestId` (every streamed line of one response carries it; a per-line
 * uuid would split them); then the line's uuid; with no id at all, a
 * corpus-unique id that never merges with anything.
 */
export function messageId(o: Record<string, unknown>): string {
  const msg = o.message && typeof o.message === "object" ? (o.message as Record<string, unknown>) : null;
  return typeof msg?.id === "string" && msg.id
    ? msg.id
    : typeof o.requestId === "string" && o.requestId
      ? `req:${o.requestId}`
      : typeof o.uuid === "string" && o.uuid
        ? o.uuid
        : `noid:${++noIdSeq}`;
}

/**
 * The usage row for one parsed transcript line, or null when the line is not
 * an assistant message carrying a `usage` block.
 *
 * Keyed by {@link messageId}. Cache writes are split by TTL; any part of
 * `cache_creation_input_tokens` the `cache_creation` split doesn't account
 * for (including no split at all) is counted as 1-hour (Claude Code's default
 * TTL).
 */
export function usageRow(o: Record<string, unknown>): UsageRow | null {
  if (o.type !== "assistant") return null;
  const msg = o.message && typeof o.message === "object" ? (o.message as Record<string, unknown>) : null;
  const usage = msg?.usage && typeof msg.usage === "object" ? (msg.usage as Record<string, unknown>) : null;
  if (!msg || !usage) return null;
  const id = messageId(o);
  const model = typeof msg.model === "string" ? msg.model : "";
  const ts = typeof o.timestamp === "string" ? o.timestamp : "";
  const split = usage.cache_creation && typeof usage.cache_creation === "object"
    ? (usage.cache_creation as Record<string, unknown>)
    : null;
  const cw = num(usage.cache_creation_input_tokens);
  const cw5 = split ? num(split.ephemeral_5m_input_tokens) : 0;
  const cw1Split = split ? num(split.ephemeral_1h_input_tokens) : 0;
  // Whatever the split doesn't account for (no split, an empty `{}`, or a
  // split short of the total) is counted as 1-hour, never dropped.
  const cw1 = cw1Split + Math.max(0, cw - cw5 - cw1Split);
  return {
    id,
    day: ts.length >= 10 ? intern(ts.slice(0, 10)) : "",
    tier: family(model) ?? "other",
    model,
    input: num(usage.input_tokens),
    output: num(usage.output_tokens),
    cacheRead: num(usage.cache_read_input_tokens),
    cacheWrite5m: cw5,
    cacheWrite1h: cw1,
  };
}

/**
 * Fold another copy of the same message into `into` (mutated): the largest
 * value of each bucket wins, which is order-independent — the last streamed
 * line carries the full output count, and a resumed file can hold the full
 * message where an earlier file holds a partial chunk. Day and model fill in
 * only where `into` has none.
 */
export function mergeUsage(into: UsageRow, from: UsageRow): void {
  into.input = Math.max(into.input, from.input);
  into.output = Math.max(into.output, from.output);
  into.cacheRead = Math.max(into.cacheRead, from.cacheRead);
  into.cacheWrite5m = Math.max(into.cacheWrite5m, from.cacheWrite5m);
  into.cacheWrite1h = Math.max(into.cacheWrite1h, from.cacheWrite1h);
  if (!into.day && from.day) into.day = from.day;
  if (!into.model && from.model) {
    into.model = from.model;
    into.tier = from.tier;
  }
}

/**
 * USD for one message at its own model's rates (server/pricing.ts
 * `ratesFor`), every bucket at its own rate: cache reads and both cache-write
 * TTLs are never priced at the input rate. No rates (unknown model): 0.
 */
export function priceUsage(e: UsageRow, r: ModelRates | null): number {
  if (!r) return 0;
  return (
    e.input * r.input +
    e.output * r.output +
    e.cacheRead * r.cacheRead +
    e.cacheWrite5m * r.cacheWrite5m +
    e.cacheWrite1h * r.cacheWrite1h
  ) / 1_000_000;
}
