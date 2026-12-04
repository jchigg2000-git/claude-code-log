import { encodeProjectDir } from "./paths.ts";

/**
 * `CLAUDE_CODE_LOG_EXCLUDE`: comma-separated substrings. A Claude Code project
 * log directory whose name contains any of them is never opened by any route
 * — not listed, not counted, not searched, not served — and a repo or history
 * entry whose path contains one is treated the same way. Read per call, so
 * tests can set it; an unset or empty value excludes nothing.
 */
export function excludePatterns(env = process.env.CLAUDE_CODE_LOG_EXCLUDE): string[] {
  return (env ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** True when a project log directory NAME (the encoded form) matches an exclude pattern. */
export function isExcludedDir(dirName: string, patterns = excludePatterns()): boolean {
  return patterns.some((x) => dirName.includes(x));
}

/**
 * True when an absolute path matches, either as written or in the encoded
 * project-dir form Claude Code names its log directories with — so one
 * pattern covers a repo path, a history entry's project and a log file alike.
 */
export function isExcludedPath(absPath: string, patterns = excludePatterns()): boolean {
  if (patterns.length === 0 || !absPath) return false;
  return patterns.some((x) => absPath.includes(x)) || isExcludedDir(encodeProjectDir(absPath), patterns);
}
