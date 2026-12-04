import { stat } from "node:fs/promises";
import path from "node:path";
import type { TimelineEvent } from "./jsonl.ts";
import { decodeProjectDirApprox } from "./paths.ts";
import { repoKeysFor } from "./fsScan.ts";
import { resolveProjectPath } from "./projectNames.ts";
import { peekSearchable, putSearchable, type SearchableEvent } from "./transcriptCache.ts";
import { ttlMemo } from "./memo.ts";
import { excludePatterns, isExcluded, isExcludedDir, readFileChecked, readdirChecked } from "./exclude.ts";

export interface SearchMatch {
  file: string;
  sessionId: string;
  dirName: string;
  approxPath: string;
  mtime: string;
  kind: TimelineEvent["kind"];
  tool?: string;
  /** Context window around the first match, whitespace-collapsed for display. */
  snippet: string;
  /** How many events in this session matched the query. */
  matchCount: number;
}

export interface SearchResults {
  query: string;
  sessionsSearched: number;
  matchedSessions: number;
  /** True when more sessions matched than the returned result cap. */
  truncated: boolean;
  results: SearchMatch[];
}

/** Ignore queries shorter than this — a naive full-corpus grep on 1 char is noise. */
const MIN_QUERY = 2;
/** Cap returned rows so a broad query can't build a multi-thousand-item DOM. */
const RESULT_CAP = 100;
/** Characters of context to keep on each side of the first match in a snippet. */
const SNIPPET_RADIUS = 90;
/**
 * How many transcripts the cold read+prefilter pass has in flight at once.
 * 8-way keeps an SSD's queue busy without turning a query into an I/O storm on
 * a machine that is also compiling and running the dev server.
 */
const READ_CONCURRENCY = 8;

/** One transcript, with just the metadata a search row needs. */
export interface SearchSession {
  file: string;
  id: string;
  mtime: string;
  mtimeMs: number;
  size: number;
  dirName: string;
  approxPath: string;
}

/**
 * Enumerate every transcript under `logDir` using `readdir` + `stat` only.
 *
 * Search deliberately does NOT reuse {@link import("./fsScan.ts").scanLogProjects}:
 * that function READS every transcript in full just to count its lines, which
 * costs seconds on a real corpus and produces a `messageCount` search never
 * looks at. Enumerating without reading measures at ~40ms against ~2.7s for
 * the line-counting scan. Other callers still want the counts, so that
 * function is left alone.
 */
export async function enumerateSessions(logDir: string): Promise<SearchSession[]> {
  let dirNames: string[];
  // CLAUDE_CODE_LOG_EXCLUDE: never opened (Search and Words read only what this returns).
  const excludes = excludePatterns();
  try {
    dirNames = (await readdirChecked(logDir, { withFileTypes: true }))
      .filter((e) => e.isDirectory() && !isExcludedDir(e.name, excludes))
      .map((e) => e.name);
  } catch {
    return [];
  }

  const out: SearchSession[] = [];
  for (const dirName of dirNames) {
    const projDir = path.join(logDir, dirName);
    if (await isExcluded(projDir, excludes)) continue;
    let files: string[];
    try {
      files = (await readdirChecked(projDir)).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    const approxPath = decodeProjectDirApprox(dirName);
    for (const f of files) {
      const full = path.join(projDir, f);
      if (await isExcluded(full, excludes)) continue; // a symlink into an excluded project
      try {
        const st = await stat(full);
        out.push({
          file: full,
          id: f.replace(/\.jsonl$/, ""),
          mtime: st.mtime.toISOString(),
          mtimeMs: st.mtimeMs,
          size: st.size,
          dirName,
          approxPath,
        });
      } catch {
        continue;
      }
    }
  }
  return out;
}

/**
 * Short-TTL memo of the enumeration. The UI debounces at 300ms but still fires
 * a request per keystroke burst. A 10s TTL is short enough that a new session
 * is picked up almost immediately, long enough to absorb a whole burst of
 * keystrokes as one scan.
 */
const sessionsMemo = ttlMemo<SearchSession[]>(10_000);

function getSessionsCached(logDir: string): Promise<SearchSession[]> {
  return sessionsMemo.get(logDir, async () => {
    const data = await enumerateSessions(logDir);
    // An empty result means an unreadable/missing logDir — never memoize that,
    // or a transient FS error papers over the corpus for the full TTL.
    return { value: data, healthy: data.length > 0 };
  });
}

/** Drop the enumeration memo. Exposed for tooling/tests. */
export function clearSearchCaches(): void {
  sessionsMemo.clear();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whether `query` can be safely pre-filtered against the RAW JSONL text before
 * paying for `JSON.parse`.
 *
 * A transcript's parsed event text comes out of JSON string literals, so any
 * character JSON escapes (`"`, `\`, control characters) appears differently in
 * the raw bytes than in the parsed text — a needle containing one could match
 * the parsed form while being absent from the raw form, i.e. a false negative.
 * `→` is excluded for the same reason: {@link import("./jsonl.ts").parseTranscriptText}
 * SYNTHESIZES `→ <toolName>` for tool_use blocks, so that arrow exists only
 * after parsing.
 *
 * Everything else is safe: for a needle free of those characters, any
 * occurrence in the parsed text is a verbatim contiguous run in the raw text
 * too (multi-block text is joined with `\n`, which such a needle cannot span).
 * Excluded queries simply skip the fast path and parse everything, as before.
 */
function canPrefilter(query: string): boolean {
  return !/["\\\u0000-\u001f\u2192]/.test(query);
}

/** Build a single-line snippet centered on the first occurrence of `needle`. */
function makeSnippet(text: string, needle: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const idx = flat.toLowerCase().indexOf(needle);
  if (idx < 0) return flat.slice(0, SNIPPET_RADIUS * 2);
  const start = Math.max(0, idx - SNIPPET_RADIUS);
  const end = Math.min(flat.length, idx + needle.length + SNIPPET_RADIUS);
  return (start > 0 ? "…" : "") + flat.slice(start, end) + (end < flat.length ? "…" : "");
}

/**
 * Full-text search across every Claude Code transcript under `logDir`.
 *
 * Three layers keep a debounced keystroke from costing a full corpus walk:
 *
 * 1. Enumeration is `readdir`+`stat` only (see {@link enumerateSessions}) and
 *    memoized for {@link SESSIONS_TTL_MS}.
 * 2. Each transcript is read once and pre-filtered with a case-insensitive
 *    regex over its RAW text. `JSON.parse` is the dominant cost by a wide
 *    margin (~6s vs ~1.4s to read the same bytes on a 2.3 GB corpus), and the
 *    overwhelming majority of transcripts don't contain the query at all, so
 *    skipping the parse for those is where the time goes. See
 *    {@link canPrefilter} for when this is provably safe; when it isn't, the
 *    query falls back to parsing everything and behaviour is unchanged.
 * 3. Transcripts that DO match are parsed and cached by mtime+size
 *    (`transcriptCache.ts`), so refining a query over the same term is nearly
 *    free.
 *
 * Sessions are scanned newest-first and the returned rows are capped, so a
 * broad query keeps the freshest work and can't blow up the payload.
 *
 * There is deliberately no on-disk index: this app's read-only filesystem
 * posture is load-bearing, and it never writes outside its own repo.
 */
export async function buildSearch(
  logDir: string,
  rawQuery: string,
  repoRoot?: string,
): Promise<SearchResults> {
  const query = rawQuery.trim();
  if (query.length < MIN_QUERY) {
    return { query, sessionsSearched: 0, matchedSessions: 0, truncated: false, results: [] };
  }
  const needle = query.toLowerCase();
  const probe = canPrefilter(query) ? new RegExp(escapeRegExp(query), "i") : null;

  // Newest-first, so the result cap keeps the most recent activity rather than
  // whatever happened to sort first.
  const items = await getSessionsCached(logDir);
  const ordered = [...items].sort((a, b) => b.mtime.localeCompare(a.mtime));

  // Resolved here rather than inside enumerateSessions so the expensive
  // enumeration memo stays keyed on logDir alone: changing the repo root must
  // not invalidate a scan of the transcripts, only the paths we print for them.
  const repoKeys = await repoKeysFor(repoRoot);

  const results: SearchMatch[] = [];
  let sessionsSearched = 0;
  let matchedSessions = 0;

  // Read + prefilter is I/O-bound and was strictly serial, so a cache-cold
  // query paid the whole corpus one file at a time. Sessions are processed in
  // fixed chunks of READ_CONCURRENCY: the chunk's reads run concurrently, but
  // outcomes are folded in chunk order, so the newest-first RESULT_CAP
  // semantics stay byte-for-byte deterministic.
  for (let i = 0; i < ordered.length; i += READ_CONCURRENCY) {
    const chunk = ordered.slice(i, i + READ_CONCURRENCY);
    const outcomes = await Promise.all(
      chunk.map(async (session): Promise<{ matchCount: number; first: SearchableEvent } | null> => {
        let events = peekSearchable(session.file, session.mtimeMs, session.size);
        if (!events) {
          let raw: string;
          try {
            raw = await readFileChecked(session.file, "utf8");
          } catch {
            return null; // deleted mid-scan / unreadable — skip, same as before
          }
          // Cheap reject before the expensive parse. A raw hit can still be a false
          // positive (it may live in a JSON key or a field we don't surface), which
          // the real match loop below then discards — that stays correct.
          if (probe && !probe.test(raw)) return null;
          events = putSearchable(session.file, session.mtimeMs, session.size, raw);
        }

        let matchCount = 0;
        let first: SearchableEvent | null = null;
        for (const ev of events) {
          if (ev.textLower.includes(needle)) {
            matchCount++;
            if (!first) first = ev;
          }
        }
        return first ? { matchCount, first } : null;
      }),
    );

    sessionsSearched += chunk.length;
    for (let j = 0; j < chunk.length; j++) {
      const out = outcomes[j];
      if (!out) continue;
      const session = chunk[j];
      matchedSessions++;
      if (results.length < RESULT_CAP) {
        results.push({
          file: session.file,
          sessionId: session.id,
          dirName: session.dirName,
          approxPath: repoKeys.length ? resolveProjectPath(session.dirName, repoKeys) : session.approxPath,
          mtime: session.mtime,
          kind: out.first.kind,
          tool: out.first.tool,
          snippet: makeSnippet(out.first.text, needle),
          matchCount: out.matchCount,
        });
      }
    }
  }

  return {
    query,
    sessionsSearched,
    matchedSessions,
    truncated: matchedSessions > results.length,
    results,
  };
}
