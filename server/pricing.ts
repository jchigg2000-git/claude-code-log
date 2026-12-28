import { readFileChecked } from "./exclude.ts";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Model pricing used to turn transcript token counts into an estimated spend.
 * Anthropic doesn't expose rates via an API, so {@link MODEL_PRICING} (per
 * model) and {@link DEFAULT_PRICING} (per-family fallback) below are a
 * point-in-time snapshot of public list pricing — bump
 * {@link PRICING_EFFECTIVE} whenever either table is edited.
 *
 * Rates are OVERRIDABLE without touching source, two ways (checked in order):
 *   1. `CLAUDE_CODE_LOG_PRICING` env var — path to an override JSON file.
 *   2. `pricing.json` at the repo root.
 * Either file may set `effective` and/or `rates`; every field is optional.
 * `rates` keys are either a model-id prefix (`"claude-opus-5-5"`), which beats
 * the built-in rate for that model, or a family (`"opus"`), which applies only
 * to model ids with no per-model rate (see {@link ratesFor}); an invalid entry
 * is dropped and the built-in rate kept. Missing or malformed files degrade silently to the built-in
 * table — this app never throws on a filesystem read, and pricing is no
 * exception.
 */

export type ModelFamily = "fable" | "opus" | "opus-legacy" | "sonnet" | "haiku";
/** USD per 1M tokens: [input, output, cacheWrite, cacheRead]. */
export type RateTuple = [number, number, number, number];
export type PricingTable = Record<ModelFamily, RateTuple>;

export const PRICING_FAMILIES = ["fable", "opus", "opus-legacy", "sonnet", "haiku"] as const;

/**
 * Built-in FAMILY fallback, USD per 1M tokens: [input, output, cacheWrite, cacheRead].
 * Used only for a model id that {@link MODEL_PRICING} doesn't list (an older
 * or newer point release), and as the shape an override file sets.
 *
 * Cache-write is the 5-minute-TTL rate (1.25× input); cache-read is 0.1× input.
 * `opus-legacy` keeps the pre-4.5 rate ($15/$75 — Opus 4.0/4.1, Claude 3
 * Opus) so old transcripts still price at what those models actually cost.
 */
export const DEFAULT_PRICING: PricingTable = {
  fable: [10, 50, 12.5, 1],
  opus: [5, 25, 6.25, 0.5],
  "opus-legacy": [15, 75, 18.75, 1.5],
  sonnet: [3, 15, 3.75, 0.3],
  haiku: [1, 5, 1.25, 0.1],
};

/** USD per 1M tokens for one model, every billed bucket at its own rate. */
export interface ModelRates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

/** Cache writes are 1.25× input (5-minute TTL) and 2× input (1-hour TTL) on every current model. */
const rates = (input: number, output: number, cacheRead: number): ModelRates => ({
  input,
  output,
  cacheRead,
  cacheWrite5m: input * 1.25,
  cacheWrite1h: input * 2,
});
const fromTuple = ([input, output, cacheWrite, cacheRead]: RateTuple): ModelRates => ({
  input,
  output,
  cacheRead,
  cacheWrite5m: cacheWrite,
  cacheWrite1h: input * 2,
});

/**
 * Per-model list prices (Anthropic first-party API), keyed by model-id prefix;
 * the longest matching prefix wins, so `claude-fable-5-2` beats `claude-fable-5`.
 * Verified against the claude-api reference's model table (cached 2026-11-03);
 * Opus 5.6 and Sonnet 5.6 against the public pricing page (2026-12-28).
 *
 * The family table above is too coarse for these: within one family the
 * point releases are priced differently (Opus 5.5 and 5.6 $4/$20 vs Opus 5 $5/$25,
 * Sonnet 5.x $2/$10 vs Sonnet 4.6 $3/$15, Haiku 5.5 $0.10/$0.50 vs Haiku 4.5
 * $1/$5), and cache reads are not always 0.1× input (0.025× on Fable /
 * Mythos 5.1 and 5.2, 0.05× on Opus 5.5/5.6 and Sonnet 5.5/5.6).
 *
 * Not modelled: Haiku 5.5's long-prompt tier ($0.50/$2.50 above 100K prompt
 * tokens) — every Haiku 5.5 call is priced at the base tier, as the owner's
 * own cost meter does. Fast mode and batch discounts aren't visible in the
 * transcript and aren't modelled either.
 */
export const MODEL_PRICING: Record<string, ModelRates> = {
  "claude-fable-5-2": rates(8, 40, 0.2),
  "claude-mythos-5-2": rates(8, 40, 0.2),
  "claude-fable-5-1": rates(10, 50, 0.25),
  "claude-mythos-5-1": rates(10, 50, 0.25),
  "claude-fable-5": rates(10, 50, 1),
  "claude-mythos-5": rates(10, 50, 1),
  "claude-opus-5-6": rates(4, 20, 0.2),
  "claude-opus-5-5": rates(4, 20, 0.2),
  "claude-opus-5": rates(5, 25, 0.5),
  "claude-opus-4-8": rates(5, 25, 0.5),
  "claude-opus-4-7": rates(5, 25, 0.5),
  "claude-opus-4-6": rates(5, 25, 0.5),
  "claude-sonnet-5-6": rates(2, 10, 0.1),
  "claude-sonnet-5-5": rates(2, 10, 0.1),
  "claude-sonnet-5": rates(2, 10, 0.2),
  "claude-sonnet-4-6": rates(3, 15, 0.3),
  "claude-haiku-5-5": rates(0.1, 0.5, 0.01),
  "claude-haiku-4-5": rates(1, 5, 0.1),
};
const MODEL_KEYS = Object.keys(MODEL_PRICING).sort((a, b) => b.length - a.length);

/** The date the built-in tables reflect. MUST be bumped whenever either table is edited. */
export const PRICING_EFFECTIVE = "2026-12-28";

/** Model ids on the modern ($5/$25) opus rate: Opus 4.5–4.8 and Opus 5+. */
const MODERN_OPUS = /opus-(4-[5-9]|[5-9])/;

/** Classify a model id string into a pricing family, or null if unrecognized. */
export function family(model: unknown): ModelFamily | null {
  const m = typeof model === "string" ? model.toLowerCase() : "";
  if (m.includes("fable") || m.includes("mythos")) return "fable";
  if (m.includes("opus")) return MODERN_OPUS.test(m) ? "opus" : "opus-legacy";
  if (m.includes("sonnet")) return "sonnet";
  if (m.includes("haiku")) return "haiku";
  return null;
}

export type PricingSource = "built-in" | "pricing.json" | "env";

export interface LoadedPricing {
  rates: PricingTable;
  source: PricingSource;
  effective: string;
  /** Per-model rates an override file set (keys are `claude-…` id prefixes). */
  modelRates?: Record<string, RateTuple>;
}

/** {@link ModelRates} plus where they came from. */
export interface ResolvedRates extends ModelRates {
  /**
   * True when the id matched no per-model rate (built-in or override) and was
   * priced at its family's fallback rate — e.g. an unlisted point release like
   * `claude-opus-5-1` priced as Opus 5. The figure is an estimate of an estimate.
   */
  estimated: boolean;
}

/**
 * Longest `claude-…` key that prefixes the id at a version boundary. What
 * follows the key may be nothing, a date suffix (`-20251101`) or a non-version
 * tag (`[1m]`), but not another version number: `claude-opus-5-1` is a
 * different point release from `claude-opus-5`, not a dated snapshot of it.
 */
function longestPrefix(id: string, keys: Iterable<string>): string | null {
  let best: string | null = null;
  for (const k of keys) {
    if (!id.startsWith(k) || (best && k.length <= best.length)) continue;
    const rest = id.slice(k.length);
    if (/^[0-9]/.test(rest)) continue; // claude-opus-5 vs claude-opus-55
    const ver = /^-(\d+)/.exec(rest);
    if (ver && ver[1].length < 8) continue; // -1 is a point release; -20251101 is a date
    best = k;
  }
  return best;
}

/**
 * The rates one model id is billed at, or null for a non-Claude/unknown id.
 * Order: a per-model rate from an override file, then the built-in per-model
 * table, then the family rate (override file's, else built-in). A FAMILY
 * override therefore never beats a per-model rate — an old pricing.json that
 * sets every family can't silently re-price Haiku 5.5 at Haiku 4.5's rate;
 * override a specific model by its id instead. Date suffixes and provider
 * prefixes (`us.anthropic.`) are tolerated.
 */
export function ratesFor(model: unknown, pricing: LoadedPricing): ResolvedRates | null {
  const fam = family(model);
  if (!fam) return null;
  const m = (model as string).toLowerCase();
  const at = m.indexOf("claude-");
  const id = at >= 0 ? m.slice(at) : m;
  if (pricing.modelRates) {
    const k = longestPrefix(id, Object.keys(pricing.modelRates));
    if (k) return { ...fromTuple(pricing.modelRates[k]), estimated: false };
  }
  const k = longestPrefix(id, MODEL_KEYS);
  if (k) return { ...MODEL_PRICING[k], estimated: false };
  return { ...fromTuple(pricing.rates[fam]), estimated: true };
}

// Resolved relative to this module, never the process cwd — the API can be
// invoked from any working directory.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_PRICING_FILE = path.join(REPO_ROOT, "pricing.json");

function isRateTuple(v: unknown): v is RateTuple {
  return (
    Array.isArray(v) &&
    v.length === 4 &&
    v.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)
  );
}

interface OverrideFile {
  effective?: string;
  rates: Partial<PricingTable>;
  modelRates: Record<string, RateTuple>;
}

/** Read + validate one override file. Returns null on any read/parse failure or if it has nothing usable. */
async function readOverrideFile(file: string): Promise<OverrideFile | null> {
  let raw: string;
  try {
    raw = await readFileChecked(file, "utf8");
  } catch {
    return null; // missing/unreadable — not an error, just "no override here"
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const rawRates = (parsed.rates ?? {}) as Record<string, unknown>;
    const rates: Partial<PricingTable> = {};
    for (const fam of PRICING_FAMILIES) {
      const v = rawRates[fam];
      if (isRateTuple(v)) rates[fam] = v; // invalid family arrays are dropped, not fatal
    }
    const modelRates: Record<string, RateTuple> = {};
    for (const [k, v] of Object.entries(rawRates)) {
      if (k.toLowerCase().startsWith("claude-") && isRateTuple(v)) modelRates[k.toLowerCase()] = v;
    }
    const effective =
      typeof parsed.effective === "string" && parsed.effective.trim() ? parsed.effective : undefined;
    if (!effective && Object.keys(rates).length === 0 && Object.keys(modelRates).length === 0) return null;
    return { effective, rates, modelRates };
  } catch {
    return null; // malformed JSON
  }
}

let cached: LoadedPricing | null = null;

/**
 * Resolve the active pricing table. Checked in order: `CLAUDE_CODE_LOG_PRICING`
 * env path, then repo-root `pricing.json`, then the built-in defaults — the
 * first candidate with a valid, non-empty override wins outright (no partial
 * merging across candidates).
 *
 * Memoized for the process lifetime: `buildMetrics` calls this on every scan,
 * and rates change on the order of months, not minutes. The tradeoff is that
 * editing an override file needs a server restart to take effect.
 */
export async function loadPricing(): Promise<LoadedPricing> {
  if (cached) return cached;

  const envPath = process.env.CLAUDE_CODE_LOG_PRICING?.trim();
  const candidates: { file: string; source: PricingSource }[] = [];
  if (envPath) candidates.push({ file: path.resolve(envPath), source: "env" });
  candidates.push({ file: REPO_PRICING_FILE, source: "pricing.json" });

  for (const { file, source } of candidates) {
    const override = await readOverrideFile(file);
    if (!override) continue;
    const shadowed = (Object.keys(override.rates) as ModelFamily[]).filter((fam) =>
      MODEL_KEYS.some((k) => family(k) === fam),
    );
    if (shadowed.length) {
      // Loud, once per process (this function is memoized): the old example
      // file set every family, and those rates no longer beat per-model ones.
      console.warn(
        `[claude-code-log] ${file}: family rate(s) for ${shadowed.join(", ")} apply only to model ids ` +
          `without a built-in per-model rate; to override a listed model, key it by id (e.g. "claude-opus-5-5").`,
      );
    }
    cached = {
      rates: { ...DEFAULT_PRICING, ...override.rates },
      source,
      effective: override.effective ?? PRICING_EFFECTIVE,
      modelRates: override.modelRates,
    };
    return cached;
  }

  cached = { rates: DEFAULT_PRICING, source: "built-in", effective: PRICING_EFFECTIVE };
  return cached;
}
