// Copyright (c) FIRST and other WPILib contributors.
// Open Source Software; you can modify and/or share it under the terms of
// the WPILib BSD license file in the root directory of this project.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RliSource, SourceMatch } from '../inspectorConfig';
import { RemoteInclude } from '../parser';
import {
  buildReport,
  buildWorkspaceUpdatePlan,
  entryRange,
  LocatedRliStatus,
  renderReport
} from '../report';
import { DisplayLine } from '../selection';

const testSource: RliSource = {
  baseUrl: 'https://example.com/repo/',
  versionScheme: 'v\\d+',
  latestVersion: 'v3'
};

function makeInclude(line: number): RemoteInclude {
  const url = 'https://example.com/repo/v1/src/File.java';
  const directive = `.. rli:: ${url}`;
  const urlStartChar = directive.indexOf(url);
  return {
    line,
    indent: 0,
    url,
    urlStartChar,
    urlEndChar: urlStartChar + url.length,
    optionsEndLine: line + 2,
    options: new Map([['lines', '2-3']])
  };
}

function makeMatch(): SourceMatch {
  return {
    source: testSource,
    version: 'v1',
    path: 'src/File.java',
    versionStartInUrl: 'https://example.com/repo/'.length,
    versionEndInUrl: 'https://example.com/repo/'.length + 2
  };
}

function lines(...texts: string[]): DisplayLine[] {
  return texts.map((text, index) => ({ text, sourceLine: index + 1 }));
}

function entry(
  uri: string,
  fileLabel: string,
  line: number,
  status: LocatedRliStatus['status'],
  locallyUpdated = false
): LocatedRliStatus {
  return { uri, fileLabel, include: makeInclude(line), status, locallyUpdated };
}

function classified(kind: 'up-to-date' | 'outdated' | 'invalid', line: number): LocatedRliStatus['status'] {
  const base = {
    source: testSource,
    match: makeMatch(),
    versionRange: { line, startChar: 30, endChar: 32 }
  };
  switch (kind) {
    case 'up-to-date':
      return { kind, ...base };
    case 'outdated':
      return { kind, latestVersion: 'v3', latestUrl: 'https://example.com/repo/v3/src/File.java', ...base };
    case 'invalid':
      return { kind, oldLines: lines('old'), newLines: lines('new'), ...base };
  }
}

describe('buildReport', () => {
  it('groups by kind and sorts by file then line', () => {
    const report = buildReport([
      entry('file:///b.rst', 'b.rst', 5, classified('outdated', 5)),
      entry('file:///a.rst', 'a.rst', 9, classified('invalid', 9)),
      entry('file:///a.rst', 'a.rst', 2, classified('outdated', 2))
    ]);
    assert.deepEqual(report.outdated.map(item => item.include.line), [2, 5]);
    assert.deepEqual(report.invalid.map(item => item.include.line), [9]);
  });

  it('collapses files whose every RLI is up-to-date', () => {
    const report = buildReport([
      entry('file:///a.rst', 'a.rst', 1, classified('up-to-date', 1)),
      entry('file:///a.rst', 'a.rst', 4, classified('up-to-date', 4)),
      entry('file:///b.rst', 'b.rst', 1, classified('up-to-date', 1)),
      entry('file:///b.rst', 'b.rst', 7, classified('outdated', 7))
    ]);
    assert.deepEqual(report.upToDateFiles, ['a.rst']);
    assert.deepEqual(report.upToDate.map(item => item.fileLabel), ['b.rst']);
  });

  it('groups locally changed up-to-date RLIs as updated instead of collapsing them', () => {
    const report = buildReport([
      entry('file:///a.rst', 'a.rst', 2, classified('up-to-date', 2), true),
      entry('file:///b.rst', 'b.rst', 4, classified('up-to-date', 4))
    ]);
    assert.deepEqual(report.updated.map(item => item.fileLabel), ['a.rst']);
    assert.deepEqual(report.upToDateFiles, ['b.rst']);
    assert.equal(report.upToDate.length, 0);
  });

  it('does not collapse a file containing an unmatched RLI, and excludes unmatched from groups', () => {
    const include = makeInclude(3);
    const report = buildReport([
      entry('file:///a.rst', 'a.rst', 1, classified('up-to-date', 1)),
      entry('file:///a.rst', 'a.rst', 3, { kind: 'unmatched', include })
    ]);
    assert.deepEqual(report.upToDateFiles, []);
    assert.equal(report.upToDate.length, 1);
    assert.equal(report.outdated.length + report.invalid.length + report.errors.length, 0);
  });

  it('separates errors', () => {
    const include = makeInclude(1);
    const report = buildReport([
      entry('file:///a.rst', 'a.rst', 1, { kind: 'error', include, message: 'boom' })
    ]);
    assert.equal(report.errors.length, 1);
  });
});

describe('entryRange', () => {
  it('uses the version range for classified entries and the URL for errors', () => {
    const outdated = entry('file:///a.rst', 'a.rst', 2, classified('outdated', 2));
    assert.deepEqual(entryRange(outdated), { line: 2, startChar: 30, endChar: 32 });

    const include = makeInclude(6);
    const error = entry('file:///a.rst', 'a.rst', 6, { kind: 'error', include, message: 'boom' });
    assert.deepEqual(entryRange(error), {
      line: 6, startChar: include.urlStartChar, endChar: include.urlEndChar
    });
  });
});

describe('buildWorkspaceUpdatePlan', () => {
  it('groups replacements by file and removes duplicate ranges', () => {
    const first = entry('file:///b.rst', 'b.rst', 5, classified('outdated', 5));
    const second = entry('file:///a.rst', 'a.rst', 8, classified('outdated', 8));
    const duplicate = entry('file:///a.rst', 'a.rst', 8, classified('outdated', 8));

    assert.deepEqual(buildWorkspaceUpdatePlan([first, second, duplicate]), [
      {
        uri: 'file:///a.rst',
        replacements: [{
          range: { line: 8, startChar: 30, endChar: 32 },
          latestVersion: 'v3'
        }]
      },
      {
        uri: 'file:///b.rst',
        replacements: [{
          range: { line: 5, startChar: 30, endChar: 32 },
          latestVersion: 'v3'
        }]
      }
    ]);
  });
});

describe('renderReport', () => {
  it('renders groups, collapsed files, jump links, and diff buttons with escaping', () => {
    const include = makeInclude(8);
    const html = renderReport(buildReport([
      entry('file:///a.rst', 'a.rst', 1, classified('up-to-date', 1)),
      entry('file:///b.rst', 'b.rst', 2, classified('outdated', 2)),
      entry('file:///c.rst', 'c.rst', 3, classified('invalid', 3)),
      entry('file:///d.rst', 'd.rst', 8, { kind: 'error', include, message: '<script>alert(1)</script>' }),
      entry('file:///e.rst', 'e.rst', 9, classified('up-to-date', 9), true)
    ]));
    assert.match(html, /ALL @ &lt;a\.rst&gt;/);
    assert.match(html, /data-command="open"/);
    assert.match(html, /data-command="diff"/);
    assert.match(html, /data-command="remoteDiff"/);
    assert.match(html, /diff-viewed/);
    assert.match(html, /vscode\.setState/);
    assert.match(html, /window\.scrollTo\(0, state\.scrollY \?\? 0\)/);
    assert.match(html, /saveState\(\{ scrollY: window\.scrollY \}\)/);
    assert.match(html, /data-line="3"/);
    assert.match(html, /→ v3/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(html, /<script>alert/);
    assert.match(html, /1 outdated \(selected lines unchanged\)/);
    assert.match(html, /Update all outdated/);
    assert.match(html, /Invalid - Manual Intervention Needed \(1\)/);
    assert.match(html, /Updated \(1\)/);
    assert.match(html, /<details><summary>Updated \(1\)<\/summary>/);
  });
});
