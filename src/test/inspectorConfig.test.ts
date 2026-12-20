// Copyright (c) FIRST and other WPILib contributors.
// Open Source Software; you can modify and/or share it under the terms of
// the WPILib BSD license file in the root directory of this project.

import assert from 'node:assert/strict';
import * as path from 'path';
import { describe, it } from 'node:test';
import {
  addIgnoredFileToConfigJson,
  InspectorConfigError,
  isIgnoredFile,
  matchRliSource,
  parseInspectorConfigJson,
  resolveConfigPath
} from '../inspectorConfig';

// Mirrors the real consumer config in wpilibsuite/frc-docs.
const frcDocsConfig = parseInspectorConfigJson(JSON.stringify({
  sources: [
    {
      baseUrl: 'https://raw.githubusercontent.com/wpilibsuite/allwpilib/',
      versionScheme: 'v\\d{4}\\.\\d\\.\\d(?:-(?:alpha|beta)-\\d)?|[0-9a-f]{40}',
      latestVersion: 'v2027.0.0-alpha-8'
    },
    {
      baseUrl: 'https://github.com/wpilibsuite/allwpilib/raw/',
      versionScheme: 'v\\d{4}\\.\\d\\.\\d(?:-(?:alpha|beta)-\\d)?|[0-9a-f]{40}',
      latestVersion: 'v2027.0.0-alpha-8'
    },
    {
      baseUrl: 'https://raw.githubusercontent.com/robotpy/mostrobotpy/',
      versionScheme: '\\d{4}\\.\\d\\.\\d(?:(?:a|b)\\d)?|[0-9a-f]{40}',
      latestVersion: '2027.0.0a8'
    },
    {
      baseUrl: 'https://raw.githubusercontent.com/wpilibsuite/StandaloneAppSamples/',
      versionScheme: 'v\\d{4}\\.\\d\\.\\d(?:-(?:alpha|beta)-\\d)?|[0-9a-f]{40}',
      latestVersion: '9020718b022ba220a2c5cc04ad12714d06e7a141'
    }
  ],
  ignoredFiles: ['source/docs/software/commandbased/commands-v2/command-scheduler.rst']
})).config;

describe('parseInspectorConfigJson', () => {
  it('parses the frc-docs shape without warnings', () => {
    const parsed = parseInspectorConfigJson(JSON.stringify({
      sources: [{
        baseUrl: 'https://raw.githubusercontent.com/wpilibsuite/allwpilib/',
        versionScheme: 'v\\d{4}\\.\\d\\.\\d(?:-(?:alpha|beta)-\\d)?|[0-9a-f]{40}',
        latestVersion: 'v2027.0.0-alpha-8'
      }],
      ignoredFiles: ['a.rst']
    }));
    assert.deepEqual(parsed.warnings, []);
    assert.deepEqual(parsed.config.ignoredFiles, ['a.rst']);
  });

  it('normalizes a baseUrl without trailing slash and defaults ignoredFiles', () => {
    const { config } = parseInspectorConfigJson(JSON.stringify({
      sources: [{ baseUrl: 'https://example.com/repo', versionScheme: 'v\\d+', latestVersion: 'v1' }]
    }));
    assert.equal(config.sources[0].baseUrl, 'https://example.com/repo/');
    assert.deepEqual(config.ignoredFiles, []);
  });

  it('warns when latestVersion does not match its scheme', () => {
    const { warnings } = parseInspectorConfigJson(JSON.stringify({
      sources: [{ baseUrl: 'https://example.com/', versionScheme: 'v\\d+', latestVersion: 'banana' }]
    }));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /latestVersion "banana"/);
  });

  it('rejects invalid JSON and schema violations', () => {
    assert.throws(() => parseInspectorConfigJson('{nope'), InspectorConfigError);
    assert.throws(() => parseInspectorConfigJson('{}'), /"sources" array/);
    assert.throws(
      () => parseInspectorConfigJson(JSON.stringify({ sources: [{ baseUrl: 'https://x/' }] })),
      /non-empty string/
    );
    assert.throws(
      () => parseInspectorConfigJson(JSON.stringify({
        sources: [{ baseUrl: 'https://x/', versionScheme: '(', latestVersion: 'v1' }]
      })),
      /invalid versionScheme/
    );
    assert.throws(
      () => parseInspectorConfigJson(JSON.stringify({ sources: [], ignoredFiles: [1] })),
      /"ignoredFiles"/
    );
  });
});

describe('matchRliSource', () => {
  it('decomposes a WPILib release URL with exact version offsets', () => {
    const url = 'https://raw.githubusercontent.com/wpilibsuite/allwpilib/v2025.3.2/wpilibjExamples/src/main/java/Robot.java';
    const match = matchRliSource(url, frcDocsConfig.sources);
    if (!match) {
      assert.fail('expected a source match');
    }
    assert.equal(match.version, 'v2025.3.2');
    assert.equal(match.path, 'wpilibjExamples/src/main/java/Robot.java');
    assert.equal(url.slice(match.versionStartInUrl, match.versionEndInUrl), 'v2025.3.2');
  });

  it('matches alpha tags, the github.com/raw mirror, robotpy, and SHAs', () => {
    const sha = 'a'.repeat(40);
    assert.equal(
      matchRliSource('https://raw.githubusercontent.com/wpilibsuite/allwpilib/v2027.0.0-alpha-8/x.cpp', frcDocsConfig.sources)?.version,
      'v2027.0.0-alpha-8'
    );
    assert.equal(
      matchRliSource('https://github.com/wpilibsuite/allwpilib/raw/v2025.1.1/x.cpp', frcDocsConfig.sources)?.version,
      'v2025.1.1'
    );
    assert.equal(
      matchRliSource('https://raw.githubusercontent.com/robotpy/mostrobotpy/2025.1.1a1/x.py', frcDocsConfig.sources)?.version,
      '2025.1.1a1'
    );
    assert.equal(
      matchRliSource(`https://raw.githubusercontent.com/wpilibsuite/StandaloneAppSamples/${sha}/x.cpp`, frcDocsConfig.sources)?.version,
      sha
    );
  });

  it('does not match other hosts, branches, or paths under the version', () => {
    assert.equal(matchRliSource('https://example.com/wpilibsuite/allwpilib/v2025.1.1/x.cpp', frcDocsConfig.sources), undefined);
    assert.equal(matchRliSource('https://raw.githubusercontent.com/wpilibsuite/allwpilib/main/x.cpp', frcDocsConfig.sources), undefined);
    assert.equal(matchRliSource('https://raw.githubusercontent.com/wpilibsuite/allwpilib/v2025.1.1', frcDocsConfig.sources), undefined);
  });

  it('first matching source in config order wins', () => {
    const overlapping = [
      { baseUrl: 'https://example.com/r/', versionScheme: 'v\\d+', latestVersion: 'v1' },
      { baseUrl: 'https://example.com/r/', versionScheme: 'v\\d+', latestVersion: 'v2' }
    ];
    assert.equal(matchRliSource('https://example.com/r/v9/f.cpp', overlapping)?.source.latestVersion, 'v1');
  });
});

describe('isIgnoredFile', () => {
  it('uses normalized relative-path prefixes', () => {
    const ignored = ['source/docs/software/advanced-gradlerio/code-formatting.rst'];
    assert.equal(isIgnoredFile('source/docs/software/advanced-gradlerio/code-formatting.rst', ignored), true);
    assert.equal(isIgnoredFile('source\\docs\\software\\advanced-gradlerio\\code-formatting.rst', ignored), true);
    assert.equal(isIgnoredFile('source/docs/software/other.rst', ignored), false);
  });
});

describe('addIgnoredFileToConfigJson', () => {
  it('adds a normalized relative path and preserves other fields', () => {
    const original = '{\n  "sources": [],\n  "ignoredFiles": ["source/a.rst"]\n}\n';
    const updated = addIgnoredFileToConfigJson(original, 'source\\docs\\b.rst');
    assert.deepEqual(JSON.parse(updated), {
      sources: [],
      ignoredFiles: ['source/a.rst', 'source/docs/b.rst']
    });
  });

  it('does not add a file already covered by an ignored prefix', () => {
    const original = '{ "sources": [], "ignoredFiles": ["source/docs"] }';
    assert.equal(
      addIgnoredFileToConfigJson(original, 'source/docs/example.rst'),
      original
    );
  });
});

describe('resolveConfigPath', () => {
  const folder = '/ws/project';
  const canonical = '/ws/project/.github/workflows/inspector.json';

  it('explicit setting wins over canonical discovery', () => {
    const resolution = resolveConfigPath({
      setting: 'config/my-inspector.json',
      workspaceFolder: folder,
      canonicalPath: canonical,
      canonicalExists: true,
      discoveredPaths: []
    });
    assert.deepEqual(resolution, { kind: 'path', path: path.join(folder, 'config/my-inspector.json') });
  });

  it('expands ${workspaceFolder} and keeps absolute paths', () => {
    assert.deepEqual(
      resolveConfigPath({ setting: '${workspaceFolder}/custom.json', workspaceFolder: folder, canonicalPath: canonical, canonicalExists: false, discoveredPaths: [] }),
      { kind: 'path', path: `${folder}/custom.json` }
    );
    assert.deepEqual(
      resolveConfigPath({ setting: '/elsewhere/inspector.json', workspaceFolder: folder, canonicalPath: canonical, canonicalExists: false, discoveredPaths: [] }),
      { kind: 'path', path: '/elsewhere/inspector.json' }
    );
  });

  it('falls back to canonical, then to a single discovered file', () => {
    assert.deepEqual(
      resolveConfigPath({ setting: '', workspaceFolder: folder, canonicalPath: canonical, canonicalExists: true, discoveredPaths: ['/ws/project/x/inspector.json'] }),
      { kind: 'path', path: canonical }
    );
    assert.deepEqual(
      resolveConfigPath({ setting: '  ', workspaceFolder: folder, canonicalPath: canonical, canonicalExists: false, discoveredPaths: ['/ws/project/tools/inspector.json'] }),
      { kind: 'path', path: '/ws/project/tools/inspector.json' }
    );
  });

  it('reports none and ambiguous discovery', () => {
    assert.deepEqual(
      resolveConfigPath({ setting: '', workspaceFolder: folder, canonicalPath: canonical, canonicalExists: false, discoveredPaths: [] }),
      { kind: 'none' }
    );
    const ambiguous = resolveConfigPath({
      setting: '',
      workspaceFolder: folder,
      canonicalPath: canonical,
      canonicalExists: false,
      discoveredPaths: ['/ws/a/inspector.json', '/ws/b/inspector.json']
    });
    assert.equal(ambiguous.kind, 'error');
    if (ambiguous.kind === 'error') {
      assert.match(ambiguous.message, /inspectorConfigPath/);
    }
  });
});
