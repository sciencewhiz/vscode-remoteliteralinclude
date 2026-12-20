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
 * Extracts a literal `exclude_patterns = [...]` list from `conf.py` text.
 * Assignments built from variables or calls yield no patterns.
 */
export function parseExcludePatterns(text: string): string[] {
  const assignment = /exclude_patterns\s*=\s*[[(]([\s\S]*?)[\])]/.exec(text);
  if (!assignment) {
    return [];
  }
  const patterns: string[] = [];
  for (const match of assignment[1].matchAll(/"([^"\n]*)"|'([^'\n]*)'/g)) {
    patterns.push(match[1] ?? match[2]);
  }
  return patterns;
}

function globToRegExp(pattern: string): RegExp {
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
      const close = pattern.indexOf(']', index + 1);
      if (close > index + 1) {
        source += pattern.slice(index, close + 1);
        index = close + 1;
      } else {
        source += '\\[';
        index++;
      }
    } else {
      source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      index++;
    }
  }
  return new RegExp(`${source}$`);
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
