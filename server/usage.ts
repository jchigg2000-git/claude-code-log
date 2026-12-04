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
  /** 1-hour writes: the split's own 1-hour count plus whatever the split leaves unaccounted ({@link settle1h}). */
  cacheWrite1h: number;
  /** Raw `cache_creation_input_tokens` and the split's own 1-hour count, kept so merging copies re-derives `cacheWrite1h` instead of stacking remainders. */
  cacheWriteTotal: number;
  cacheWrite1hSplit: number;
}

/**
 * 1-hour cache writes for a row: the split's 1-hour count plus any part of the
 * total the split doesn't account for (no split, an empty `{}`, or one short
 * of the total), never dropped. A split larger than the total is taken as written.
 */
function settle1h(total: number, w5m: number, w1hSplit: number): number {
  return w1hSplit + Math.max(0, total - w5m - w1hSplit);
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
  return {
    id,
    day: ts.length >= 10 ? intern(ts.slice(0, 10)) : "",
    tier: family(model) ?? "other",
    model,
    input: num(usage.input_tokens),
    output: num(usage.output_tokens),
    cacheRead: num(usage.cache_read_input_tokens),
    cacheWrite5m: cw5,
    cacheWrite1h: settle1h(cw, cw5, cw1Split),
    cacheWriteTotal: cw,
    cacheWrite1hSplit: cw1Split,
  };
}

/**
 * Fold another copy of the same message into `into` (mutated): the largest
 * value of each bucket wins, which is order-independent — the last streamed
 * line carries the full output count, and a resumed file can hold the full
 * message where an earlier file holds a partial chunk. Cache writes merge
 * the raw total and split counts, then re-derive the 1-hour figure, so copies
 * that disagree on the split (one with none, one with a full 5-minute split)
 * never count the same tokens in both buckets. Day and model fill in only
 * where `into` has none.
 */
export function mergeUsage(into: UsageRow, from: UsageRow): void {
  into.input = Math.max(into.input, from.input);
  into.output = Math.max(into.output, from.output);
  into.cacheRead = Math.max(into.cacheRead, from.cacheRead);
  into.cacheWrite5m = Math.max(into.cacheWrite5m, from.cacheWrite5m);
  into.cacheWriteTotal = Math.max(into.cacheWriteTotal, from.cacheWriteTotal);
  into.cacheWrite1hSplit = Math.max(into.cacheWrite1hSplit, from.cacheWrite1hSplit);
  into.cacheWrite1h = settle1h(into.cacheWriteTotal, into.cacheWrite5m, into.cacheWrite1hSplit);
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
