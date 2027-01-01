// Copyright (c) FIRST and other WPILib contributors.
// Open Source Software; you can modify and/or share it under the terms of
// the WPILib BSD license file in the root directory of this project.

import { InspectorConfig, matchRliSource, RliSource, SourceMatch } from './inspectorConfig';
import { RemoteInclude } from './parser';
import { RemoteCache } from './remoteCache';
import { DisplayLine, selectLines, selectedText, splitSourceLines } from './selection';

/** The matched version segment's location within the containing document. */
export interface VersionRange {
  line: number;
  startChar: number;
  endChar: number;
}

interface ClassifiedBase {
  source: RliSource;
  match: SourceMatch;
  versionRange: VersionRange;
}

export type RliStatus =
  | ({ kind: 'up-to-date' } & ClassifiedBase)
  | ({ kind: 'outdated'; latestVersion: string; latestUrl: string } & ClassifiedBase)
  | ({
    kind: 'invalid';
    oldLines: DisplayLine[];
    newLines: DisplayLine[];
    oldSourceLines?: DisplayLine[];
    newSourceLines?: DisplayLine[];
  } & ClassifiedBase)
  | { kind: 'unmatched'; include: RemoteInclude }
  | { kind: 'error'; include: RemoteInclude; message: string };

const SELECTION_OPTIONS: readonly string[] = ['lines', 'start-at', 'start-after', 'end-at', 'end-before'];

function hasSelectionOptions(options: Map<string, string | undefined>): boolean {
  return SELECTION_OPTIONS.some(option => options.has(option));
}

function versionRangeFor(include: RemoteInclude, match: SourceMatch): VersionRange {
  return {
    line: include.line,
    startChar: include.urlStartChar + match.versionStartInUrl,
    endChar: include.urlStartChar + match.versionEndInUrl
  };
}

/**
 * Classifies one RLI against the configured sources (port of Inspector's
 * `LocatedRli.toStatus()`): up-to-date needs no fetch; otherwise the old
 * and latest-version selections are compared with the same `selectLines`
 * pipeline used by the preview. Fetch/selection failures are `error`,
 * never `outdated`.
 */
export async function classifyRli(
  include: RemoteInclude,
  sources: readonly RliSource[],
  cache: RemoteCache
): Promise<RliStatus> {
  const match = matchRliSource(include.url, sources);
  if (!match) {
    return { kind: 'unmatched', include };
  }

  const base: ClassifiedBase = {
    source: match.source,
    match,
    versionRange: versionRangeFor(include, match)
  };

  if (match.version === match.source.latestVersion) {
    return { kind: 'up-to-date', ...base };
  }

  const latestUrl = `${match.source.baseUrl}${match.source.latestVersion}/${match.path}`;
  try {
    const oldSource = await cache.get(include.url);
    const newSource = await cache.get(latestUrl);
    const oldLines = selectLines(oldSource, include.options);
    const newLines = selectLines(newSource, include.options);
    if (oldLines.length === 0 && newLines.length === 0 && hasSelectionOptions(include.options)) {
      // Equal-but-empty selections (e.g. a :start-at: pattern missing at both
      // versions, or :lines: beyond both files) must not read as "outdated":
      // the selection itself is broken, so there is nothing safe to bump to.
      return {
        kind: 'error',
        include,
        message: 'The selected lines are empty at both the current and latest versions.'
      };
    }
    const oldSourceLines = splitSourceLines(oldSource);
    const newSourceLines = splitSourceLines(newSource);
    if (selectedText(oldLines) === selectedText(newLines)) {
      return {
        kind: 'outdated',
        latestVersion: match.source.latestVersion,
        latestUrl,
        ...base
      };
    }
    return {
      kind: 'invalid',
      oldLines,
      newLines,
      oldSourceLines,
      newSourceLines,
      ...base
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { kind: 'error', include, message };
  }
}

/**
 * Classifies every include, computing all statuses before any later-phase
 * edit (Inspector eagerly evaluates in `Main.kt`). At most `concurrency`
 * classifications run at once; the shared cache dedupes fetches.
 */
export async function classifyIncludes(
  includes: readonly RemoteInclude[],
  config: InspectorConfig,
  cache: RemoteCache,
  concurrency = 8
): Promise<RliStatus[]> {
  const results: RliStatus[] = new Array(includes.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, includes.length)) }, async () => {
    while (next < includes.length) {
      const index = next++;
      results[index] = await classifyRli(includes[index], config.sources, cache);
    }
  });
  await Promise.all(workers);
  return results;
}
