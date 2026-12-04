import { realpath } from "node:fs/promises";
import path from "node:path";

/**
 * `CLAUDE_CODE_LOG_EXCLUDE`: comma-separated substrings. Anything whose path
 * matches one — a project log directory, a transcript inside one, a repo, a
 * history entry's project, or a `logDir`/`repoRoot` pointed at one — is never
 * opened by any route. Read per call, so tests can set it; an unset or empty
 * value excludes nothing.
 *
 * THE CHOKE POINT is {@link isExcluded}: every file a scanner or route opens is
 * passed through it first. It matches case-insensitively (macOS volumes are
 * case-insensitive, so `SECRET` opens the same directory as `secret`), on the
 * path as requested, its URL-decoded form, AND its real path after
 * `fs.realpath` — so neither a symlink nor a differently-cased spelling can
 * launder an excluded file past it. Every segment is tested, so a `logDir`
 * that IS an excluded project (or sits inside one) excludes every file in it.
 */
export function excludePatterns(env = process.env.CLAUDE_CODE_LOG_EXCLUDE): string[] {
  return (env ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

const encode = (s: string): string => s.replace(/[^a-z0-9]/g, "-");

/**
 * Lexical test, no filesystem access: true when any spelling of `p` (as given,
 * URL-decoded) contains a pattern, compared case-insensitively, either as
 * written or in the encoded project-dir form (non-alphanumerics → `-`, which is
 * how Claude Code names its log directories). Testing the whole string covers
 * every path segment and patterns that span segments.
 */
export function matchesExclude(p: string, patterns = excludePatterns()): boolean {
  if (patterns.length === 0 || !p) return false;
  const spellings = new Set<string>([p.toLowerCase()]);
  let cur = p;
  for (let i = 0; i < 3; i++) {
    // Decode repeatedly so a double-encoded `%2525…` can't hide a pattern.
    let next: string;
    try {
      next = decodeURIComponent(cur);
    } catch {
      break;
    }
    if (next === cur) break;
    spellings.add(next.toLowerCase());
    cur = next;
  }
  for (const s of spellings) {
    const enc = encode(s);
    for (const pat of patterns) {
      if (s.includes(pat) || enc.includes(encode(pat))) return true;
    }
  }
  return false;
}

/**
 * The real path of `p`, following every symlink. A path that doesn't exist
 * (yet) resolves its nearest existing ancestor and re-appends the rest, so a
 * missing leaf can't hide a symlinked parent.
 */
async function realOf(p: string): Promise<string | null> {
  const abs = path.resolve(p);
  let dir = abs;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(await realpath(dir), ...rest);
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      rest.unshift(path.basename(dir));
      dir = parent;
    }
  }
}

/**
 * THE check. True when `p` — as requested or as it really resolves — matches
 * an exclude pattern. Callers must not open `p` when this is true.
 */
export async function isExcluded(p: string, patterns = excludePatterns()): Promise<boolean> {
  if (patterns.length === 0) return false;
  if (matchesExclude(p, patterns)) return true;
  const real = await realOf(p);
  return real !== null && matchesExclude(real, patterns);
}

/** Directory-name pre-filter for listings (cheap; the per-file {@link isExcluded} is the guarantee). */
export function isExcludedDir(dirName: string, patterns = excludePatterns()): boolean {
  return matchesExclude(dirName, patterns);
}
