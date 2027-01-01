// Copyright (c) FIRST and other WPILib contributors.
// Open Source Software; you can modify and/or share it under the terms of
// the WPILib BSD license file in the root directory of this project.

/**
 * Static (non-executing) recognition of a Sphinx `conf.py` and extraction
 * of its literal `exclude_patterns`, used to scope workspace checks to the
 * documentation source tree instead of the whole workspace folder.
 * `conf.py` is Python and may have arbitrary side effects, so it is never
 * executed or imported.
 */

import * as path from 'path';

/**
 * Resolves a configured source path value: `${workspaceFolder}` expansion,
 * then absolute paths kept as-is and relative paths joined to the
 * workspace folder (same conventions as `inspectorConfigPath`).
 */
export function resolveSourcePath(setting: string, workspaceFolder: string): string {
  const expanded = setting.trim().replaceAll('${workspaceFolder}', workspaceFolder);
  const absolute = path.isAbsolute(expanded)
    || /^[a-zA-Z]:[\\/]/.test(expanded)
    || expanded.startsWith('/')
    || expanded.startsWith('\\');
  return absolute ? expanded : path.join(workspaceFolder, expanded);
}

const SCORED_MARKERS: readonly RegExp[] = [
  /^\s*extensions\s*\+?=/m,
  /^\s*(?:master_doc|root_doc)\s*=/m,
  /^\s*exclude_patterns\s*=/m,
  /^\s*source_suffix\s*=/m,
  /^\s*html_theme\s*=/m,
  /^\s*project\s*=/m,
  /^\s*templates_path\s*=/m
];

/** Minimum distinct Sphinx markers for a `conf.py` to count as a Sphinx config. */
export const SPHINX_CONF_MIN_SCORE = 2;

export function scoreSphinxConf(text: string): number {
  return SCORED_MARKERS.filter(marker => marker.test(text)).length;
}

export function isSphinxConf(text: string): boolean {
  return scoreSphinxConf(text) >= SPHINX_CONF_MIN_SCORE;
}

export interface ConfPyCandidate {
  /** Absolute filesystem path of the candidate `conf.py`. */
  path: string;
  /** Depth of its directory below the workspace folder (0 = folder root). */
  depth: number;
  text: string;
}

/**
 * Picks the best Sphinx `conf.py`: highest marker score, then shallowest,
 * then lexicographically first path for determinism.
 */
export function chooseSphinxConf(candidates: readonly ConfPyCandidate[]): ConfPyCandidate | undefined {
  return candidates
    .map(candidate => ({ candidate, score: scoreSphinxConf(candidate.text) }))
    .filter(scored => scored.score >= SPHINX_CONF_MIN_SCORE)
    .sort((first, second) =>
      second.score - first.score
      || first.candidate.depth - second.candidate.depth
      || first.candidate.path.localeCompare(second.candidate.path))
    .at(0)?.candidate;
}

/**
 * Scans a literal list/tuple starting at `openIndex` (a `[` or `(`),
 * collecting its string literals. Brackets inside strings or comments do
 * not affect nesting, and quoted text inside comments is not collected.
 * Returns the literals and the index just past the closing bracket, or
 * `undefined` if the list is unterminated/mismatched.
 */
function scanLiteralList(text: string, openIndex: number): { values: string[]; endIndex: number } | undefined {
  const stack: string[] = [text[openIndex] === '[' ? ']' : ')'];
  const values: string[] = [];
  let index = openIndex + 1;
  while (index < text.length) {
    const char = text[index];
    if (char === '#') {
      const newline = text.indexOf('\n', index);
      index = newline < 0 ? text.length : newline + 1;
      continue;
    }
    if (char === '"' || char === "'") {
      const triple = text.startsWith(char.repeat(3), index);
      const quote = triple ? char.repeat(3) : char;
      let value = '';
      let closed = false;
      index += quote.length;
      while (index < text.length) {
        if (text.startsWith(quote, index)) {
          closed = true;
          index += quote.length;
          break;
        }
        const current = text[index];
        if (current === '\\' && index + 1 < text.length) {
          value += text[index + 1];
          index += 2;
          continue;
        }
        if (current === '\n' && !triple) {
          break;
        }
        value += current;
        index++;
      }
      if (closed) {
        values.push(value);
      }
      continue;
    }
    if (char === '[' || char === '(') {
      stack.push(char === '[' ? ']' : ')');
      index++;
      continue;
    }
    if (char === ']' || char === ')') {
      if (stack.at(-1) !== char) {
        return undefined;
      }
      stack.pop();
      index++;
      if (stack.length === 0) {
        return { values, endIndex: index };
      }
      continue;
    }
    index++;
  }
  return undefined;
}

/**
 * Replaces Python comments and string literal contents with spaces while
 * preserving offsets and newlines, so syntax scans only see real code.
 */
function maskCommentsAndStrings(text: string): string {
  const masked = text.split('');
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === '#') {
      const newline = text.indexOf('\n', index);
      const end = newline < 0 ? text.length : newline;
      for (let position = index; position < end; position++) {
        masked[position] = ' ';
      }
      index = end;
      continue;
    }
    if (char === '"' || char === "'") {
      const triple = text.startsWith(char.repeat(3), index);
      const quote = triple ? char.repeat(3) : char;
      let cursor = index + quote.length;
      while (cursor < text.length) {
        if (text.startsWith(quote, cursor)) {
          cursor += quote.length;
          break;
        }
        if (text[cursor] === '\\' && cursor + 1 < text.length) {
          cursor += 2;
          continue;
        }
        if (!triple && text[cursor] === '\n') {
          break;
        }
        cursor++;
      }
      for (let position = index; position < cursor; position++) {
        if (masked[position] !== '\n') {
          masked[position] = ' ';
        }
      }
      index = cursor;
      continue;
    }
    index++;
  }
  return masked.join('');
}

/**
 * Extracts literal `exclude_patterns` lists from `conf.py` text, honouring
 * `=` (replace) and `+=` (append) in order. Assignments built from
 * variables or calls yield no patterns (and reset previous ones for `=`).
 * Occurrences in comments or string literals are ignored.
 */
export function parseExcludePatterns(text: string): string[] {
  let patterns: string[] = [];
  const code = maskCommentsAndStrings(text);
  const assignments = /^[ \t]*exclude_patterns[ \t]*(\+?=)[ \t]*/gm;
  let match: RegExpExecArray | null;
  while ((match = assignments.exec(code)) !== null) {
    const append = match[1] === '+=';
    // Offsets in `code` match `text` exactly (only characters were masked).
    const start = assignments.lastIndex;
    const opener = text[start];
    if (opener !== '[' && opener !== '(') {
      if (!append) {
        patterns = [];
      }
      continue;
    }
    const parsed = scanLiteralList(text, start);
    if (!parsed) {
      if (!append) {
        patterns = [];
      }
      continue;
    }
    patterns = append ? [...patterns, ...parsed.values] : parsed.values;
    assignments.lastIndex = parsed.endIndex;
  }
  return patterns;
}

const globPatternCache = new Map<string, RegExp>();

function globToRegExp(pattern: string): RegExp {
  const cached = globPatternCache.get(pattern);
  if (cached) {
    return cached;
  }
  let source = '^';
  let index = 0;
  while (index < pattern.length) {
    const char = pattern[index];
    if (char === '*' && pattern[index + 1] === '*') {
      if (pattern[index + 2] === '/') {
        source += '(?:.*/)?';
        index += 3;
      } else {
        source += '.*';
        index += 2;
      }
    } else if (char === '*') {
      source += '[^/]*';
      index++;
    } else if (char === '?') {
      source += '[^/]';
      index++;
    } else if (char === '[') {
      // Character class, with [!...] / [^...] negation (glob semantics,
      // unlike a JS class where '!' is literal) and a literal ']' allowed
      // as the first class character.
      let contentStart = index + 1;
      let negated = false;
      if (pattern[contentStart] === '!' || pattern[contentStart] === '^') {
        negated = true;
        contentStart++;
      }
      let close = contentStart;
      if (pattern[close] === ']') {
        close++;
      }
      while (close < pattern.length && pattern[close] !== ']') {
        close++;
      }
      if (close >= pattern.length || close === contentStart) {
        source += '\\[';
        index++;
      } else {
        source += `[${negated ? '^' : ''}${pattern.slice(contentStart, close)}]`;
        index = close + 1;
      }
    } else {
      source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      index++;
    }
  }
  let regex: RegExp;
  try {
    regex = new RegExp(`${source}$`);
  } catch {
    // A malformed character class (e.g. "[z-a]") must not abort a whole
    // workspace check; fall back to matching the pattern literally.
    regex = new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
  }
  if (globPatternCache.size > 512) {
    globPatternCache.clear();
  }
  globPatternCache.set(pattern, regex);
  return regex;
}

/**
 * Matches a Sphinx `exclude_patterns` entry against a POSIX path relative
 * to the `conf.py` directory. A pattern matching a parent directory also
 * matches everything below it; a pattern without `/` matches the basename.
 */
export function matchExcludePattern(relativePath: string, pattern: string): boolean {
  const normalizedPattern = pattern.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!normalizedPattern) {
    return false;
  }
  const regex = globToRegExp(normalizedPattern);
  if (regex.test(relativePath)) {
    return true;
  }
  const segments = relativePath.split('/');
  for (let end = 1; end < segments.length; end++) {
    if (regex.test(segments.slice(0, end).join('/'))) {
      return true;
    }
  }
  return !normalizedPattern.includes('/') && segments.some(segment => regex.test(segment));
}

export function isExcludedByConfPatterns(relativePath: string, patterns: readonly string[]): boolean {
  return patterns.some(pattern => matchExcludePattern(relativePath, pattern));
}

const EXCLUDED_DIRECTORY_SEGMENTS: ReadonlySet<string> = new Set([
  '.venv',
  'venv',
  'node_modules',
  '.git',
  '__pycache__',
  '.tox',
  '.nox',
  '.eggs'
]);

/**
 * Whether a workspace-relative POSIX path sits inside a well-known
 * non-project directory (virtual environments, caches, dependencies).
 */
export function isInExcludedDirectory(relativePath: string): boolean {
  return relativePath.split('/').some(segment =>
    EXCLUDED_DIRECTORY_SEGMENTS.has(segment) || segment.endsWith('.egg-info'));
}
