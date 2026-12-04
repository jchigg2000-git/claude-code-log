import type { IncomingMessage, ServerResponse } from "node:http";
import { buildOverview, buildRepoDetail } from "./fsScan.ts";
import { buildMetrics, clearMetricsCache } from "./metrics.ts";
import { buildJourney, clearJourneyCache } from "./journey.ts";
import { buildSearch } from "./search.ts";
import { buildWords, clearWordsCache } from "./words.ts";
import { buildSpend, clearSpendCache } from "./spend.ts";
import { readTranscriptCapped, TRANSCRIPT_EVENT_CAP } from "./jsonl.ts";
import { resolveRoot, safeResolveReal } from "./paths.ts";
import { isExcluded } from "./exclude.ts";

function send(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  // Bodies carry attacker-influenced text (transcript content, repo README
  // bytes); nosniff stops a legacy sniffer reinterpreting a directly-navigated
  // /api URL as HTML.
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  res.end(json);
}

/**
 * Resolve a caller-supplied root query param, answering 400 if it escapes the
 * allowed roots. Returns null once the error response has been sent, so callers
 * read as `const dir = root(...); if (dir === null) return true;`.
 *
 * Every route takes its roots from the client, so this is the containment for
 * the whole surface — not just the two routes that take a file path.
 */
async function root(
  res: ServerResponse,
  url: URL,
  param: "logDir" | "repoRoot",
): Promise<string | null> {
  const raw = url.searchParams.get(param) ?? "";
  const resolved = await resolveRoot(raw);
  if (!resolved) {
    send(res, 400, {
      error: `${param} must be a directory inside your home directory (or a path listed in CLAUDE_CODE_LOG_ROOTS)`,
    });
    return null;
  }
  // A root that IS (or sits inside) an excluded project would hand every file
  // in it to the scanners; refuse it outright. The scanners also check each file.
  if ((await isExcluded(raw)) || (await isExcluded(resolved))) {
    send(res, 404, { error: `${param} is excluded by CLAUDE_CODE_LOG_EXCLUDE` });
    return null;
  }
  return resolved;
}

/**
 * Same containment as {@link root}, for a param a route can work without.
 *
 * Returns `undefined` when the caller omitted it — that is not an error, it
 * just costs precision (see {@link resolveProjectName}'s lower rungs). Returns
 * `null`, having already sent a 400, when the caller supplied one that fails
 * containment: a bad root is still a bad root, and silently ignoring it would
 * be a worse surprise than rejecting it.
 *
 * Callers read as `const r = optionalRoot(...); if (r === null) return true;`.
 */
async function optionalRoot(
  res: ServerResponse,
  url: URL,
  param: "logDir" | "repoRoot",
): Promise<string | undefined | null> {
  const raw = url.searchParams.get(param);
  if (raw === null || !raw.trim()) return undefined;
  return root(res, url, param);
}

/**
 * Loopback-host gate for `/api/*`. The connect middleware in vite.config.ts is
 * installed inside `configureServer`/`configurePreviewServer`, which Vite runs
 * BEFORE its own DNS-rebinding host check — so that check never covers these
 * routes. Without this gate, a malicious page can rebind its own DNS name to
 * 127.0.0.1:5189 and read the whole transcript corpus as "same-origin".
 * Legitimate traffic always arrives as 127.0.0.1:5189 (host + strictPort are
 * pinned in vite.config.ts), so the allowlist stays this small.
 */
function hostAllowed(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  let hostname: string;
  try {
    ({ hostname } = new URL(`http://${hostHeader}`));
  } catch {
    return false;
  }
  return (
    hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]" || hostname === "::1"
  );
}

/**
 * Dispatch `/api/*` routes. Returns true if the request was handled (so the
 * caller can fall through to the static/dev server otherwise).
 *
 * All filesystem access is read-only. Containment is two-layered: the
 * caller-supplied `logDir`/`repoRoot` must land inside an allowed root (see
 * {@link resolveRoot}), and the two routes that additionally take a file path
 * must land inside the root they were given (see {@link safeResolveReal}).
 * The server binds to loopback only — it has no auth and never should be
 * reachable off the machine.
 */
export async function handleApi(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (!url.pathname.startsWith("/api/")) return false;

  if (!hostAllowed(req.headers.host)) {
    send(res, 403, { error: "/api is loopback-only; cross-host requests are rejected" });
    return true;
  }

  // Every route is a read; the GET-only posture is a stated invariant, so
  // enforce it rather than leaving other verbs to fall through to the same
  // handlers.
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Allow", "GET, HEAD");
    send(res, 405, { error: "the API is read-only; only GET and HEAD are allowed" });
    return true;
  }

  // `fresh=1` is the client's periodic refresh asking for a re-scan rather than
  // the 5-minute whole-corpus memo (metrics / journey / words). The refresh
  // interval equals the memo TTL, so without this the refetch lands just inside
  // the window and gets the previous scan back. Only the TTL memo is dropped;
  // per-file memos are keyed on mtime+size, so the re-scan itself stays cheap.
  const fresh = url.searchParams.get("fresh") === "1";

  try {
    if (url.pathname === "/api/health") {
      send(res, 200, { ok: true });
      return true;
    }

    if (url.pathname === "/api/overview") {
      const logDir = await root(res, url, "logDir");
      if (logDir === null) return true;
      const repoRoot = await root(res, url, "repoRoot");
      if (repoRoot === null) return true;
      send(res, 200, await buildOverview(logDir, repoRoot));
      return true;
    }

    if (url.pathname === "/api/repo") {
      const logDir = await root(res, url, "logDir");
      if (logDir === null) return true;
      const repoRoot = await root(res, url, "repoRoot");
      if (repoRoot === null) return true;
      const rawPath = url.searchParams.get("path") ?? "";
      const name = url.searchParams.get("name") ?? rawPath;
      const repoPath = await safeResolveReal(repoRoot, rawPath);
      if (!repoPath) {
        send(res, 400, { error: "repo path is outside the configured base root" });
        return true;
      }
      if ((await isExcluded(rawPath)) || (await isExcluded(repoPath))) {
        send(res, 404, { error: "excluded by CLAUDE_CODE_LOG_EXCLUDE" });
        return true;
      }
      send(res, 200, await buildRepoDetail(repoPath, name, logDir));
      return true;
    }

    if (url.pathname === "/api/metrics") {
      const logDir = await root(res, url, "logDir");
      if (logDir === null) return true;
      const repoRoot = await optionalRoot(res, url, "repoRoot");
      if (repoRoot === null) return true;
      if (fresh) clearMetricsCache();
      send(res, 200, await buildMetrics(logDir, repoRoot));
      return true;
    }

    if (url.pathname === "/api/journey") {
      const logDir = await root(res, url, "logDir");
      if (logDir === null) return true;
      const daysRaw = Number(url.searchParams.get("days"));
      const days = Number.isFinite(daysRaw) && daysRaw > 0 ? Math.min(365, daysRaw) : 50;
      if (fresh) clearJourneyCache();
      send(res, 200, await buildJourney(logDir, days));
      return true;
    }

    if (url.pathname === "/api/search") {
      const logDir = await root(res, url, "logDir");
      if (logDir === null) return true;
      const repoRoot = await optionalRoot(res, url, "repoRoot");
      if (repoRoot === null) return true;
      const query = url.searchParams.get("q") ?? "";
      send(res, 200, await buildSearch(logDir, query, repoRoot));
      return true;
    }

    if (url.pathname === "/api/words") {
      const logDir = await root(res, url, "logDir");
      if (logDir === null) return true;
      const repoRoot = await optionalRoot(res, url, "repoRoot");
      if (repoRoot === null) return true;
      if (fresh) clearWordsCache();
      send(res, 200, await buildWords(logDir, repoRoot));
      return true;
    }

    if (url.pathname === "/api/spend") {
      const logDir = await root(res, url, "logDir");
      if (logDir === null) return true;
      const repoRoot = await optionalRoot(res, url, "repoRoot");
      if (repoRoot === null) return true;
      // `days` windows every figure; absent/junk means the whole corpus. Capped like /api/journey.
      const daysRaw = Number(url.searchParams.get("days"));
      const days = Number.isFinite(daysRaw) && daysRaw > 0 ? Math.min(3650, Math.floor(daysRaw)) : null;
      if (fresh) clearSpendCache();
      send(res, 200, await buildSpend(logDir, repoRoot, days));
      return true;
    }

    if (url.pathname === "/api/session") {
      const logDir = await root(res, url, "logDir");
      if (logDir === null) return true;
      const rawFile = url.searchParams.get("file") ?? "";
      const file = await safeResolveReal(logDir, rawFile);
      if (!file || !file.endsWith(".jsonl")) {
        send(res, 400, { error: "session file is outside the configured log location" });
        return true;
      }
      // isExcluded checks the caller's spelling (any case, URL-decoded) and the
      // real path behind every symlink, before the file is opened.
      if ((await isExcluded(rawFile)) || (await isExcluded(file))) {
        send(res, 404, { error: "excluded by CLAUDE_CODE_LOG_EXCLUDE" });
        return true;
      }
      // `limit` can lower the event cap but never raise it — clamped the same
      // way /api/journey clamps `days` (bad input falls back to the default).
      const limitRaw = Number(url.searchParams.get("limit"));
      const limit =
        Number.isFinite(limitRaw) && limitRaw > 0
          ? Math.min(TRANSCRIPT_EVENT_CAP, Math.floor(limitRaw))
          : TRANSCRIPT_EVENT_CAP;
      send(res, 200, { file, ...(await readTranscriptCapped(file, undefined, limit)) });
      return true;
    }

    send(res, 404, { error: "unknown endpoint" });
    return true;
  } catch (err) {
    send(res, 500, { error: err instanceof Error ? err.message : "internal error" });
    return true;
  }
}
