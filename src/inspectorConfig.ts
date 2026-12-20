// Copyright (c) FIRST and other WPILib contributors.
// Open Source Software; you can modify and/or share it under the terms of
// the WPILib BSD license file in the root directory of this project.

import * as path from 'path';

/** One entry of `sources` in `inspector.json` (Inspector's `RliSet`). */
export interface RliSource {
  baseUrl: string;
  versionScheme: string;
  latestVersion: string;
}

/** Parsed `inspector.json` (Inspector's `EnvSet`). */
export interface InspectorConfig {
  sources: RliSource[];
  ignoredFiles: string[];
}

export interface ParsedInspectorConfig {
  config: InspectorConfig;
  warnings: string[];
}

export class InspectorConfigError extends Error {}

const versionPatterns = new WeakMap<RliSource, RegExp>();

export function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
}

/**
 * Compiles a `versionScheme` as a whole-string pattern. The scheme is
 * wrapped in a non-capturing group because real schemes contain top-level
 * alternation (e.g. `v\d{4}\.\d\.\d…|[0-9a-f]{40}`).
 */
export function compileVersionPattern(versionScheme: string): RegExp {
  return new RegExp(`^(?:${versionScheme})$`);
}

function versionPatternFor(source: RliSource): RegExp {
  let pattern = versionPatterns.get(source);
  if (!pattern) {
    pattern = compileVersionPattern(source.versionScheme);
    versionPatterns.set(source, pattern);
  }
  return pattern;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(record: Record<string, unknown>, field: string, where: string): string {
  const value = record[field];
  if (typeof value !== 'string' || value === '') {
    throw new InspectorConfigError(`${where}: expected a non-empty string "${field}".`);
  }
  return value;
}

export function parseInspectorConfigJson(text: string): ParsedInspectorConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new InspectorConfigError(`Invalid JSON: ${message}`);
  }
  return parseInspectorConfig(raw);
}

export function parseInspectorConfig(raw: unknown): ParsedInspectorConfig {
  if (!isRecord(raw)) {
    throw new InspectorConfigError('Expected a JSON object with "sources" and "ignoredFiles".');
  }
  if (!Array.isArray(raw.sources)) {
    throw new InspectorConfigError('Expected a "sources" array.');
  }

  const warnings: string[] = [];
  const sources = raw.sources.map((entry, index) => {
    const where = `sources[${index}]`;
    if (!isRecord(entry)) {
      throw new InspectorConfigError(`${where}: expected an object.`);
    }
    const source: RliSource = {
      baseUrl: normalizeBaseUrl(requireString(entry, 'baseUrl', where)),
      versionScheme: requireString(entry, 'versionScheme', where),
      latestVersion: requireString(entry, 'latestVersion', where)
    };
    let pattern: RegExp;
    try {
      pattern = versionPatternFor(source);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new InspectorConfigError(`${where}: invalid versionScheme: ${message}`);
    }
    if (!pattern.test(source.latestVersion)) {
      warnings.push(
        `${where}: latestVersion "${source.latestVersion}" does not match its versionScheme.`
      );
    }
    return source;
  });

  let ignoredFiles: string[] = [];
  if (raw.ignoredFiles !== undefined) {
    if (!Array.isArray(raw.ignoredFiles) || raw.ignoredFiles.some(entry => typeof entry !== 'string')) {
      throw new InspectorConfigError('Expected "ignoredFiles" to be an array of strings.');
    }
    ignoredFiles = [...raw.ignoredFiles];
  }

  return { config: { sources, ignoredFiles }, warnings };
}

export interface SourceMatch {
  source: RliSource;
  /** The version segment matched in the URL. */
  version: string;
  /** URL path below `<baseUrl><version>/`. */
  path: string;
  /** Character offsets of the version segment within the URL. */
  versionStartInUrl: number;
  versionEndInUrl: number;
}

/**
 * Decomposes `url` against the configured sources: the URL must start with
 * a source's `baseUrl`, the next segment must match its `versionScheme`,
 * and the rest is the path. The first matching source in config order wins.
 */
export function matchRliSource(url: string, sources: readonly RliSource[]): SourceMatch | undefined {
  for (const source of sources) {
    if (!url.startsWith(source.baseUrl)) {
      continue;
    }
    const rest = url.slice(source.baseUrl.length);
    const slash = rest.indexOf('/');
    if (slash <= 0 || slash === rest.length - 1) {
      continue;
    }
    const version = rest.slice(0, slash);
    if (!versionPatternFor(source).test(version)) {
      continue;
    }
    return {
      source,
      version,
      path: rest.slice(slash + 1),
      versionStartInUrl: source.baseUrl.length,
      versionEndInUrl: source.baseUrl.length + version.length
    };
  }
  return undefined;
}

/** Inspector's `ignoredFiles` semantics: normalized relative-path prefix. */
export function isIgnoredFile(relativePath: string, ignoredFiles: readonly string[]): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  return ignoredFiles.some(prefix => normalized.startsWith(prefix.replace(/\\/g, '/')));
}

/** Adds a normalized workspace-relative file path to inspector.json and preserves its JSON shape. */
export function addIgnoredFileToConfigJson(text: string, relativePath: string): string {
  const normalized = relativePath.replace(/\\/g, '/');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new InspectorConfigError(`Invalid inspector.json JSON: ${message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new InspectorConfigError('Expected inspector.json to contain a JSON object.');
  }

  const config = raw as Record<string, unknown>;
  const ignoredFiles = config.ignoredFiles;
  if (ignoredFiles !== undefined
    && (!Array.isArray(ignoredFiles) || ignoredFiles.some(entry => typeof entry !== 'string'))) {
    throw new InspectorConfigError('Expected "ignoredFiles" to be an array of strings.');
  }
  const entries = ignoredFiles === undefined ? [] : [...ignoredFiles] as string[];
  if (isIgnoredFile(normalized, entries)) {
    return text;
  }

  entries.push(normalized);
  config.ignoredFiles = entries;
  return `${JSON.stringify(config, undefined, 2)}\n`;
}

export interface ConfigResolutionInput {
  /** The `inspectorConfigPath` setting (empty = auto-discover). */
  setting: string;
  workspaceFolder: string;
  canonicalPath: string;
  canonicalExists: boolean;
  /** Other `inspector.json` paths found under the workspace folder. */
  discoveredPaths: string[];
}

export type ConfigResolution =
  | { kind: 'path'; path: string }
  | { kind: 'none' }
  | { kind: 'error'; message: string };

/**
 * Pure resolution decision for `inspector.json`, in priority order:
 * explicit setting > `.github/workflows/inspector.json` > the single
 * discovered match (multiple matches are ambiguous and reported, not
 * guessed). An explicit setting never falls back.
 */
export function resolveConfigPath(input: ConfigResolutionInput): ConfigResolution {
  const setting = input.setting.trim();
  if (setting) {
    const expanded = setting.replaceAll('${workspaceFolder}', input.workspaceFolder);
    const absolute = path.isAbsolute(expanded)
      || /^[a-zA-Z]:[\\/]/.test(expanded)
      || expanded.startsWith('/')
      || expanded.startsWith('\\');
    return { kind: 'path', path: absolute ? expanded : path.join(input.workspaceFolder, expanded) };
  }
  if (input.canonicalExists) {
    return { kind: 'path', path: input.canonicalPath };
  }
  if (input.discoveredPaths.length === 1) {
    return { kind: 'path', path: input.discoveredPaths[0] };
  }
  if (input.discoveredPaths.length > 1) {
    return {
      kind: 'error',
      message: `Found multiple inspector.json files (${input.discoveredPaths.join(', ')}); ` +
        'set sphinxRemoteLiteralInclude.inspectorConfigPath to choose one.'
    };
  }
  return { kind: 'none' };
}
