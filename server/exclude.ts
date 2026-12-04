import { lstat, open, readdir, readFile, readlink, realpath } from "node:fs/promises";
import type { Dirent } from "node:fs";
import path from "node:path";

/**
 * `CLAUDE_CODE_LOG_EXCLUDE`: comma-separated substrings. Anything whose path
 * matches one — a project log directory, a transcript inside one, a subagent's
 * meta file, a repo, a history entry's project, or a `logDir`/`repoRoot`
 * pointed at one — is never opened by any route. Read per call, so tests can
 * set it; an unset or empty value excludes nothing.
 *
 * STRUCTURAL RULE: this module is the only one in `server/` allowed to read
 * the filesystem. Every other module reads through {@link readFileChecked},
 * {@link readdirChecked} and {@link openChecked}, which run {@link isExcluded}
 * on the path first and throw {@link ExcludedError} (callers' existing
 * "unreadable, skip it" catch blocks handle it). test/exclude-lint.test.ts
 * fails the build if any other server file imports a read primitive.
 *
 * {@link isExcluded} compares Unicode-normalized (NFC) and case-folded strings
 * — macOS volumes are case- and normalization-insensitive, so `SECRET` and a
 * decomposed `é` open the same directory as `secret` and a composed one — on
 * the path as requested, its URL-decoded forms, AND its real path after
 * `fs.realpath`. A path that can't be resolved fails closed when any symlink on
 * the way points into an excluded path, and on any resolution error other
 * than "doesn't exist".
 */
export function excludePatterns(env = process.env.CLAUDE_CODE_LOG_EXCLUDE): string[] {
  return (env ?? "")
    .split(",")
    .map((s) => fold(s.trim()))
    .filter(Boolean);
}

/** NFC, then case-fold: the comparison form for both sides. */
const fold = (s: string): string => s.normalize("NFC").toLowerCase();
const encode = (s: string): string => s.replace(/[^\p{L}\p{N}]/gu, "-");

/**
 * Lexical test, no filesystem access: true when any spelling of `p` (as given,
 * URL-decoded) contains a pattern, compared NFC + case-folded, either as
 * written or in the encoded project-dir form (separators and punctuation →
 * `-`, which is how Claude Code names its log directories). Testing the whole
 * string covers every path segment and patterns that span segments.
 */
export function matchesExclude(p: string, patterns = excludePatterns()): boolean {
  if (patterns.length === 0 || !p) return false;
  const pats = patterns.map(fold);
  const spellings = new Set<string>([fold(p)]);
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
    spellings.add(fold(next));
    cur = next;
  }
  for (const s of spellings) {
    const enc = encode(s);
    for (const pat of pats) {
      if (s.includes(pat) || enc.includes(encode(pat))) return true;
    }
  }
  return false;
}

const MAX_LINKS = 8;

/**
 * Resolve `p` for the exclude test. Returns the strings to test (the real path,
 * or — when it can't be resolved — the nearest real ancestor plus the rest, and
 * every symlink target met on the way, followed recursively), or null to FAIL
 * CLOSED (a resolution error other than "doesn't exist", or a link chain too long).
 */
async function resolutions(p: string, depth = 0): Promise<string[] | null> {
  if (depth > MAX_LINKS) return null;
  const abs = path.resolve(p);
  try {
    return [await realpath(abs)];
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return null; // ELOOP, EACCES, …: fail closed
  }
  // Something on the path is missing. Walk up; any component that is itself a
  // (possibly broken) symlink contributes its target, resolved in turn.
  const out: string[] = [];
  let dir = abs;
  const rest: string[] = [];
  for (;;) {
    try {
      const st = await lstat(dir);
      if (st.isSymbolicLink()) {
        const target = path.resolve(path.dirname(dir), await readlink(dir), ...rest);
        out.push(target);
        const more = await resolutions(target, depth + 1);
        if (more === null) return null;
        out.push(...more);
      }
      try {
        out.push(path.join(await realpath(dir), ...rest));
        return out;
      } catch {
        /* a broken link at `dir` itself: keep walking up for its parent's real path */
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return out;
    rest.unshift(path.basename(dir));
    dir = parent;
  }
}

/**
 * THE check. True when `p` — as requested, or as it (or any symlink on its
 * way) really resolves — matches an exclude pattern, or can't be resolved
 * safely. Callers must not open `p` when this is true.
 */
export async function isExcluded(p: string, patterns = excludePatterns()): Promise<boolean> {
  if (patterns.length === 0) return false;
  if (matchesExclude(p, patterns)) return true;
  const resolved = await resolutions(p);
  if (resolved === null) return true;
  return resolved.some((r) => matchesExclude(r, patterns));
}

/** Directory-name pre-filter for listings (cheap; the checked reads are the guarantee). */
export function isExcludedDir(dirName: string, patterns = excludePatterns()): boolean {
  return matchesExclude(dirName, patterns);
}

/** Thrown by the checked reads; carries `code` so callers' catch blocks treat it like ENOENT. */
export class ExcludedError extends Error {
  readonly code = "EEXCLUDED";
  constructor(p: string) {
    super(`excluded by CLAUDE_CODE_LOG_EXCLUDE: ${p}`);
  }
}

async function guard(p: string): Promise<void> {
  if (await isExcluded(p)) throw new ExcludedError(p);
}

/** `fs.readFile`, refusing an excluded path. */
export async function readFileChecked(p: string): Promise<Buffer>;
export async function readFileChecked(p: string, encoding: "utf8"): Promise<string>;
export async function readFileChecked(p: string, encoding?: "utf8"): Promise<Buffer | string> {
  await guard(p);
  return encoding ? readFile(p, encoding) : readFile(p);
}

/**
 * `fs.readdir`, refusing an excluded directory. Entry NAMES are returned as
 * listed (Spend counts excluded projects); every entry is checked again by the
 * checked read that opens it.
 */
export async function readdirChecked(p: string): Promise<string[]>;
export async function readdirChecked(p: string, opts: { withFileTypes: true }): Promise<Dirent[]>;
export async function readdirChecked(p: string, opts?: { withFileTypes: true }): Promise<string[] | Dirent[]> {
  await guard(p);
  return opts?.withFileTypes ? readdir(p, { withFileTypes: true }) : readdir(p);
}

/** `fs.open` for reading, refusing an excluded path. */
export async function openChecked(p: string): ReturnType<typeof open> {
  await guard(p);
  return open(p, "r");
}
