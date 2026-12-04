import { stat } from "node:fs/promises";
import path from "node:path";
import { repoKeysFor } from "./fsScan.ts";
import { matchRepo, resolveProjectName } from "./projectNames.ts";
import { family, loadPricing, ratesFor, type ModelFamily, type ModelRates, type PricingSource } from "./pricing.ts";
import { ttlMemo } from "./memo.ts";
import { excludePatterns, isExcluded, isExcludedDir, readFileChecked, readdirChecked } from "./exclude.ts";

/**
 * Fleet spend: where the money actually goes once subagents are counted.
 *
 * The other analytics read only each project directory's top-level `*.jsonl`
 * — the main-thread transcripts. Claude Code writes every subagent run to its
 * own file under `<project>/<session-id>/subagents/agent-*.jsonl`, and every
 * workflow agent under `…/subagents/workflows/<run>/agent-*.jsonl`. On a
 * corpus that leans on agents those nested files are most of the bytes and
 * most of the billed calls, so this module walks each session directory
 * recursively and attributes every assistant message to a LANE:
 *
 *   - `main`     — a top-level session transcript (what the human typed into)
 *   - `subagent` — `…/subagents/agent-*.jsonl` (Agent/Task dispatches)
 *   - `workflow` — anything under a `workflows/` directory
 *   - `nested`   — any other nested transcript (future layouts; still counted)
 *
 * COUNTING RULES (each one is load-bearing for the figure being honest):
 *
 *   1. One message, one charge. Claude Code writes a streamed assistant
 *      message as several lines (one per content block) that repeat the same
 *      `message.id` and `usage`; only the last carries the full output count.
 *      Resumed sessions also replay earlier turns into a new file. So messages
 *      are deduped by `message.id` (else the line's `requestId`) across the
 *      WHOLE corpus, keeping the largest value seen for each token field in
 *      any copy, and charged to the first file that carries the id.
 *   2. Each message is priced at ITS OWN model's rates (Opus 5.5 is not
 *      Opus 5; Haiku 5.5 is not Haiku 4.5), and cache reads and cache writes
 *      are priced separately at their own rates, never the input rate. Cache
 *      writes are split by TTL: 5-minute writes at 1.25× input, 1-hour writes
 *      at 2× input. A usage block with no `cache_creation` split is priced as
 *      1-hour (Claude Code's default TTL).
 *   3. It is an ESTIMATE at list prices (server/pricing.ts), not an invoice.
 *
 * Read-only like every other route. Project directories whose name contains
 * any comma-separated substring in `CLAUDE_CODE_LOG_EXCLUDE` are never opened.
 */

export type SpendLane = "main" | "subagent" | "workflow" | "nested";
export type SpendTier = ModelFamily | "other";

export const SPEND_LANES: SpendLane[] = ["main", "subagent", "workflow", "nested"];
const TIER_ORDER: SpendTier[] = ["fable", "opus", "opus-legacy", "sonnet", "haiku", "other"];

export interface TokenBuckets {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

export interface LaneSpend {
  lane: SpendLane;
  cost: number;
  messages: number;
  /** Transcript files that contributed at least one message in the window. */
  files: number;
  tokens: TokenBuckets;
}

export interface TierSpend {
  tier: SpendTier;
  cost: number;
  messages: number;
  byLane: Record<SpendLane, number>;
}

export interface AgentTypeSpend {
  /** `subagent_type` from the run's `agent-*.meta.json`; "main thread" for the main lane. */
  type: string;
  lane: SpendLane;
  cost: number;
  messages: number;
  runs: number;
  /** Cost by model tier — what this agent type actually ran on. */
  byTier: Partial<Record<SpendTier, number>>;
}

export interface ProjectSpend {
  name: string;
  repoPath: string | null;
  cost: number;
  /** Cost outside the main lane (subagents + workflows + nested). */
  delegated: number;
}

export interface DaySpend {
  date: string;
  byLane: Record<SpendLane, number>;
}

export interface SpendResult {
  window: { days: number | null; from: string | null; to: string | null };
  totals: {
    cost: number;
    messages: number;
    tokens: TokenBuckets;
    /** Assistant usage lines read, before message-id dedupe. */
    usageLines: number;
    /** Transcript files read (all lanes), and those skipped as too large. */
    files: number;
    nestedFiles: number;
    skippedLarge: number;
    excludedProjects: number;
  };
  lanes: LaneSpend[];
  tiers: TierSpend[];
  agentTypes: AgentTypeSpend[];
  projects: ProjectSpend[];
  byDay: DaySpend[];
  unpricedModels: string[];
  /**
   * Model ids with no per-model rate, priced at their family's fallback rate
   * (e.g. an unlisted point release). Their share of every figure is a rougher
   * estimate than the rest.
   */
  estimatedModels: string[];
  pricing: { source: PricingSource; effective: string };
}

/** Buffer reads beyond this are skipped (and counted) rather than risk the heap. */
const SIZE_CAP = 1024 * 1024 * 1024;
/** Nested session dirs are walked at most this deep below `<session-id>/`. */
const MAX_DEPTH = 5;

/** One deduped assistant message inside one file. */
interface MsgEntry {
  id: string;
  day: string;
  tier: SpendTier;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

interface FileSpend {
  entries: MsgEntry[];
  usageLines: number;
}

/** Day strings repeat millions of times; intern them so entries share one copy. */
const dayIntern = new Map<string, string>();
function intern(day: string): string {
  const hit = dayIntern.get(day);
  if (hit) return hit;
  dayIntern.set(day, day);
  return day;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

const USAGE = Buffer.from('"usage":');
let noIdSeq = 0;
const NL = 0x0a;

/**
 * Pull every assistant message's usage out of one transcript, deduped by
 * message id within the file. Only lines containing a raw `"usage":` key are
 * decoded and parsed — the multi-MB tool-result lines that dominate the bytes
 * are skipped as bytes. (An escaped `\"usage\":` inside a string can't match:
 * its quote is preceded by a backslash, not by `usage`.)
 */
export function scanSpendBuffer(buf: Buffer): FileSpend {
  const byId = new Map<string, MsgEntry>();
  let usageLines = 0;
  let from = 0;
  while (from < buf.length) {
    const hit = buf.indexOf(USAGE, from);
    if (hit < 0) break;
    const start = buf.lastIndexOf(NL, hit) + 1;
    let end = buf.indexOf(NL, hit);
    if (end < 0) end = buf.length;
    from = end + 1;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(buf.toString("utf8", start, end));
    } catch {
      continue; // malformed/partial line — skipped like everywhere else
    }
    if (!o || typeof o !== "object" || o.type !== "assistant") continue;
    const msg = o.message && typeof o.message === "object" ? (o.message as Record<string, unknown>) : null;
    const usage = msg?.usage && typeof msg.usage === "object" ? (msg.usage as Record<string, unknown>) : null;
    if (!msg || !usage) continue;
    usageLines++;
    // message.id first; without one, the API requestId, which every streamed
    // line of one response shares (a per-line uuid would charge each block).
    const id =
      typeof msg.id === "string" && msg.id
        ? msg.id
        : typeof o.requestId === "string" && o.requestId
          ? `req:${o.requestId}`
          : typeof o.uuid === "string" && o.uuid
            ? o.uuid
            : `noid:${++noIdSeq}`; // no id at all: unique corpus-wide, never merged
    const model = typeof msg.model === "string" ? msg.model : "";
    // Claude Code's synthetic placeholder rows carry no billed tokens.
    if (model === "<synthetic>") continue;
    const ts = typeof o.timestamp === "string" ? o.timestamp : "";
    const split = usage.cache_creation && typeof usage.cache_creation === "object"
      ? (usage.cache_creation as Record<string, unknown>)
      : null;
    const cw = num(usage.cache_creation_input_tokens);
    const cw5 = split ? num(split.ephemeral_5m_input_tokens) : 0;
    const cw1 = split ? num(split.ephemeral_1h_input_tokens) : cw;
    const next = {
      input: num(usage.input_tokens),
      output: num(usage.output_tokens),
      cacheRead: num(usage.cache_read_input_tokens),
      cacheWrite5m: cw5,
      cacheWrite1h: cw1,
    };
    const prev = byId.get(id);
    if (prev) {
      // Streamed blocks of one message: same request, the last has the full
      // output count. Max per field is order-independent.
      prev.input = Math.max(prev.input, next.input);
      prev.output = Math.max(prev.output, next.output);
      prev.cacheRead = Math.max(prev.cacheRead, next.cacheRead);
      prev.cacheWrite5m = Math.max(prev.cacheWrite5m, next.cacheWrite5m);
      prev.cacheWrite1h = Math.max(prev.cacheWrite1h, next.cacheWrite1h);
      if (!prev.day && ts.length >= 10) prev.day = intern(ts.slice(0, 10));
      continue;
    }
    byId.set(id, {
      id,
      day: ts.length >= 10 ? intern(ts.slice(0, 10)) : "",
      tier: family(model) ?? "other",
      model,
      ...next,
    });
  }
  return { entries: [...byId.values()], usageLines };
}

/** Per-file memo keyed by absolute path, validated by mtime+size (transcripts are append-only). */
const fileCache = new Map<string, { mtimeMs: number; size: number; spend: FileSpend }>();
/** agent-*.meta.json → agentType, same validation. */
const metaCache = new Map<string, { mtimeMs: number; type: string }>();

const memo = ttlMemo<SpendResult>(5 * 60 * 1000);

/** Drop the whole-corpus TTL memo (the `fresh=1` path). */
export function clearSpendCache(): void {
  memo.clear();
}

/** Drop the per-file memos too. Exposed for tests. */
export function clearSpendFileCache(): void {
  fileCache.clear();
  metaCache.clear();
}

/** Substrings from `CLAUDE_CODE_LOG_EXCLUDE` (server/exclude.ts, shared by every route). */
export { excludePatterns };

/**
 * Corpus-wide spend, deduped and lane-attributed. `days` limits every figure
 * to messages dated within the last N days (counted back from now, by UTC
 * date); null means the whole corpus. Memoized per (logDir, repoRoot, days).
 */
export function buildSpend(logDir: string, repoRoot?: string, days: number | null = null): Promise<SpendResult> {
  return memo.get(`${logDir}::${repoRoot ?? ""}::${days ?? "all"}`, () => computeSpend(logDir, repoRoot, days));
}

interface FileRef {
  full: string;
  lane: SpendLane;
  agentType: string;
}

function laneFor(rel: string): SpendLane {
  const parts = rel.split(path.sep);
  if (parts.includes("workflows")) return "workflow";
  if (parts.includes("subagents")) return "subagent";
  return "nested";
}

async function agentTypeFor(jsonl: string, lane: SpendLane): Promise<string> {
  const fallback = lane === "workflow" ? "workflow agent" : lane === "subagent" ? "unknown" : "nested";
  const meta = jsonl.replace(/\.jsonl$/, ".meta.json");
  // Checked on its own path: the meta file can be a symlink even when the
  // transcript beside it isn't. Checked before the stat, so a memoized type
  // from before the link was repointed is never served.
  if (await isExcluded(meta)) return fallback;
  try {
    const st = await stat(meta);
    const hit = metaCache.get(meta);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit.type;
    const parsed = JSON.parse(await readFileChecked(meta, "utf8")) as { agentType?: unknown };
    const type = typeof parsed.agentType === "string" && parsed.agentType ? parsed.agentType : fallback;
    metaCache.set(meta, { mtimeMs: st.mtimeMs, type });
    return type;
  } catch {
    return fallback;
  }
}

/** Every `*.jsonl` below a session directory, depth-capped, sorted for deterministic order. */
async function walkNested(dir: string, rel: string, depth: number, out: { full: string; rel: string }[]): Promise<void> {
  if (depth > MAX_DEPTH) return;
  let ents;
  try {
    ents = await readdirChecked(dir, { withFileTypes: true });
  } catch {
    return;
  }
  ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of ents) {
    const full = path.join(dir, e.name);
    const r = path.join(rel, e.name);
    if (e.isDirectory()) await walkNested(full, r, depth + 1, out);
    else if (e.isFile() && e.name.endsWith(".jsonl")) out.push({ full, rel: r });
  }
}

/**
 * USD for one message at its own model's rates (server/pricing.ts
 * `ratesFor`), every bucket at its own rate: cache reads and both cache-write
 * TTLs are never priced at the input rate.
 */
function priceOf(e: MsgEntry, r: ModelRates | null): number {
  if (!r) return 0;
  return (
    e.input * r.input +
    e.output * r.output +
    e.cacheRead * r.cacheRead +
    e.cacheWrite5m * r.cacheWrite5m +
    e.cacheWrite1h * r.cacheWrite1h
  ) / 1_000_000;
}

const zeroLanes = (): Record<SpendLane, number> => ({ main: 0, subagent: 0, workflow: 0, nested: 0 });
const zeroTokens = (): TokenBuckets => ({ input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 });
const round2 = (n: number): number => Math.round(n * 100) / 100;

async function computeSpend(
  logDir: string,
  repoRoot: string | undefined,
  days: number | null,
): Promise<{ value: SpendResult; healthy: boolean }> {
  const pricing = await loadPricing();
  const repoKeys = await repoKeysFor(repoRoot);
  const excludes = excludePatterns();

  let dirNames: string[];
  let scanned = true;
  try {
    dirNames = (await readdirChecked(logDir, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    dirNames = [];
    scanned = false;
  }

  // Window: UTC dates, inclusive, ending today.
  const cutoff = days ? new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10) : null;

  const loaded: { proj: ProjectSpend; ref: FileRef; spend: FileSpend }[] = [];
  const best = new Map<string, MsgEntry>();
  const owner = new Map<string, number>();
  const projList: ProjectSpend[] = [];
  const estimated = new Set<string>();
  const seenFiles = new Set<string>();
  const lanes = new Map<SpendLane, LaneSpend>();
  const tiers = new Map<SpendTier, TierSpend>();
  const agentTypes = new Map<string, AgentTypeSpend>();
  const projects: ProjectSpend[] = [];
  const byDay = new Map<string, Record<SpendLane, number>>();
  const unpriced = new Set<string>();
  const totals = {
    cost: 0,
    messages: 0,
    tokens: zeroTokens(),
    usageLines: 0,
    files: 0,
    nestedFiles: 0,
    skippedLarge: 0,
    excludedProjects: 0,
  };
  let first: string | null = null;
  let last: string | null = null;

  for (const dirName of dirNames) {
    const projDir = path.join(logDir, dirName);
    if (isExcludedDir(dirName, excludes) || (await isExcluded(projDir, excludes))) {
      totals.excludedProjects++;
      continue;
    }
    let ents;
    try {
      ents = await readdirChecked(projDir, { withFileTypes: true });
    } catch {
      continue;
    }
    ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const refs: FileRef[] = [];
    // Main transcripts first, so a message replayed into a nested file (never
    // observed, but cheap to order for) is attributed to the session it began in.
    for (const e of ents) {
      if (e.isFile() && e.name.endsWith(".jsonl")) refs.push({ full: path.join(projDir, e.name), lane: "main", agentType: "main thread" });
    }
    for (const e of ents) {
      if (!e.isDirectory() || e.name === "memory") continue;
      const nested: { full: string; rel: string }[] = [];
      await walkNested(path.join(projDir, e.name), "", 1, nested);
      for (const n of nested) {
        // A workflow's journal is bookkeeping, not an agent transcript.
        if (path.basename(n.full) === "journal.jsonl") continue;
        const lane = laneFor(n.rel);
        refs.push({ full: n.full, lane, agentType: await agentTypeFor(n.full, lane) });
      }
    }
    if (refs.length === 0) continue;

    const proj: ProjectSpend = {
      name: resolveProjectName(dirName, repoKeys, repoRoot),
      repoPath: matchRepo(dirName, repoKeys)?.repo.path ?? null,
      cost: 0,
      delegated: 0,
    };

    projList.push(proj);

    for (const ref of refs) {
      if (await isExcluded(ref.full, excludes)) continue; // a symlink into an excluded project
      let spend: FileSpend;
      try {
        const st = await stat(ref.full);
        if (st.size > SIZE_CAP) {
          totals.skippedLarge++;
          continue;
        }
        const hit = fileCache.get(ref.full);
        if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
          spend = hit.spend;
        } else {
          spend = scanSpendBuffer(await readFileChecked(ref.full));
          fileCache.set(ref.full, { mtimeMs: st.mtimeMs, size: st.size, spend });
        }
        seenFiles.add(ref.full);
      } catch {
        continue;
      }
      totals.files++;
      if (ref.lane !== "main") totals.nestedFiles++;
      totals.usageLines += spend.usageLines;
      const idx = loaded.length;
      loaded.push({ proj, ref, spend });
      // Pass 1: one merged entry per id across the corpus, taking the LARGEST
      // value of each bucket from any copy — a resumed file can hold the full
      // streamed message where the first file read holds a partial chunk. The
      // first file to carry the id owns it (lane, project, agent type).
      for (const e of spend.entries) {
        const prev = best.get(e.id);
        if (!prev) {
          best.set(e.id, { ...e }); // a copy: cached FileSpend entries are never mutated
          owner.set(e.id, idx);
          continue;
        }
        prev.input = Math.max(prev.input, e.input);
        prev.output = Math.max(prev.output, e.output);
        prev.cacheRead = Math.max(prev.cacheRead, e.cacheRead);
        prev.cacheWrite5m = Math.max(prev.cacheWrite5m, e.cacheWrite5m);
        prev.cacheWrite1h = Math.max(prev.cacheWrite1h, e.cacheWrite1h);
        if (!prev.day) prev.day = e.day;
        if (!prev.model && e.model) {
          prev.model = e.model;
          prev.tier = e.tier;
        }
      }
    }
  }

  // Pass 2: charge each merged message once, to the file that owns it.
  for (let idx = 0; idx < loaded.length; idx++) {
    const { proj, ref, spend } = loaded[idx];
    {
      let fileMsgs = 0;
      for (const fe of spend.entries) {
        if (owner.get(fe.id) !== idx) continue; // owned by an earlier file
        owner.delete(fe.id); // a duplicate id later in this same file can't charge twice
        const e = best.get(fe.id)!;
        if (cutoff && (!e.day || e.day < cutoff)) continue;
        const r = ratesFor(e.model, pricing);
        const cost = priceOf(e, r);
        if (e.tier === "other" && e.model) unpriced.add(e.model);
        if (r?.estimated) estimated.add(e.model);
        fileMsgs++;

        totals.cost += cost;
        totals.messages++;
        totals.tokens.input += e.input;
        totals.tokens.output += e.output;
        totals.tokens.cacheRead += e.cacheRead;
        totals.tokens.cacheWrite5m += e.cacheWrite5m;
        totals.tokens.cacheWrite1h += e.cacheWrite1h;
        if (e.day) {
          if (!first || e.day < first) first = e.day;
          if (!last || e.day > last) last = e.day;
          const d = byDay.get(e.day) ?? zeroLanes();
          d[ref.lane] += cost;
          byDay.set(e.day, d);
        }

        const lane = lanes.get(ref.lane) ?? { lane: ref.lane, cost: 0, messages: 0, files: 0, tokens: zeroTokens() };
        lane.cost += cost;
        lane.messages++;
        lane.tokens.input += e.input;
        lane.tokens.output += e.output;
        lane.tokens.cacheRead += e.cacheRead;
        lane.tokens.cacheWrite5m += e.cacheWrite5m;
        lane.tokens.cacheWrite1h += e.cacheWrite1h;
        lanes.set(ref.lane, lane);

        const tier = tiers.get(e.tier) ?? { tier: e.tier, cost: 0, messages: 0, byLane: zeroLanes() };
        tier.cost += cost;
        tier.messages++;
        tier.byLane[ref.lane] += cost;
        tiers.set(e.tier, tier);

        const akey = `${ref.lane}::${ref.agentType}`;
        const at = agentTypes.get(akey) ?? { type: ref.agentType, lane: ref.lane, cost: 0, messages: 0, runs: 0, byTier: {} };
        at.cost += cost;
        at.messages++;
        at.byTier[e.tier] = (at.byTier[e.tier] ?? 0) + cost;
        agentTypes.set(akey, at);

        proj.cost += cost;
        if (ref.lane !== "main") proj.delegated += cost;
      }
      if (fileMsgs > 0) {
        lanes.get(ref.lane)!.files++;
        agentTypes.get(`${ref.lane}::${ref.agentType}`)!.runs++;
      }
    }
  }
  for (const proj of projList) if (proj.cost > 0) projects.push(proj);

  // Prune memo entries for vanished files under this logDir (metrics.ts's idiom).
  if (scanned) {
    const prefix = path.join(logDir, path.sep);
    for (const key of fileCache.keys()) {
      if (key.startsWith(prefix) && !seenFiles.has(key)) fileCache.delete(key);
    }
  }

  const roundLanes = (r: Record<SpendLane, number>): Record<SpendLane, number> => ({
    main: round2(r.main),
    subagent: round2(r.subagent),
    workflow: round2(r.workflow),
    nested: round2(r.nested),
  });

  const value: SpendResult = {
    window: { days, from: first, to: last },
    totals: { ...totals, cost: round2(totals.cost) },
    lanes: SPEND_LANES.filter((l) => lanes.has(l)).map((l) => {
      const v = lanes.get(l)!;
      return { ...v, cost: round2(v.cost) };
    }),
    tiers: TIER_ORDER.filter((t) => tiers.has(t)).map((t) => {
      const v = tiers.get(t)!;
      return { ...v, cost: round2(v.cost), byLane: roundLanes(v.byLane) };
    }),
    agentTypes: [...agentTypes.values()]
      .sort((a, b) => b.cost - a.cost)
      .slice(0, 16)
      .map((a) => ({
        ...a,
        cost: round2(a.cost),
        byTier: Object.fromEntries(Object.entries(a.byTier).map(([k, v]) => [k, round2(v)])),
      })),
    projects: projects
      .sort((a, b) => b.cost - a.cost)
      .slice(0, 15)
      .map((p) => ({ ...p, cost: round2(p.cost), delegated: round2(p.delegated) })),
    byDay: [...byDay.keys()].sort().map((date) => ({ date, byLane: roundLanes(byDay.get(date)!) })),
    unpricedModels: [...unpriced].sort(),
    estimatedModels: [...estimated].sort(),
    pricing: { source: pricing.source, effective: pricing.effective },
  };
  return { value, healthy: scanned };
}
