// Copyright (c) FIRST and other WPILib contributors.
// Open Source Software; you can modify and/or share it under the terms of
// the WPILib BSD license file in the root directory of this project.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyIncludes, classifyRli } from '../checker';
import { RemoteInclude } from '../parser';
import { RemoteCache } from '../remoteCache';

const source = {
  baseUrl: 'https://raw.githubusercontent.com/wpilibsuite/allwpilib/',
  versionScheme: 'v\\d{4}\\.\\d\\.\\d(?:-(?:alpha|beta)-\\d)?|[0-9a-f]{40}',
  latestVersion: 'v2025.3.2'
};
const oldUrl = 'https://raw.githubusercontent.com/wpilibsuite/allwpilib/v2025.1.1/path/Robot.java';
const latestUrl = 'https://raw.githubusercontent.com/wpilibsuite/allwpilib/v2025.3.2/path/Robot.java';

function include(url: string, options: Record<string, string> = { lines: '2-3' }): RemoteInclude {
  const directive = `.. rli:: ${url}`;
  const urlStartChar = directive.indexOf(url);
  return {
    line: 4,
    indent: 0,
    url,
    urlStartChar,
    urlEndChar: urlStartChar + url.length,
    optionsEndLine: 5,
    options: new Map(Object.entries(options))
  };
}

/** Fake fetcher over a URL → text/Error map, counting calls per URL. */
function fakeCache(responses: Map<string, string | Error>): { cache: RemoteCache; calls: Map<string, number> } {
  const calls = new Map<string, number>();
  const cache = new RemoteCache(async url => {
    calls.set(url, (calls.get(url) ?? 0) + 1);
    const response = responses.get(url);
    if (response instanceof Error) {
      throw response;
    }
    if (response === undefined) {
      throw new Error(`Unexpected fetch: ${url}`);
    }
    return response;
  });
  return { cache, calls };
}

describe('classifyRli', () => {
  it('is unmatched (and fetches nothing) for URLs no source matches', async () => {
    const { cache, calls } = fakeCache(new Map());
    const status = await classifyRli(include('https://example.com/file.cpp'), [source], cache);
    assert.equal(status.kind, 'unmatched');
    assert.equal(calls.size, 0);
  });

  it('is up-to-date without fetching when already on the latest version', async () => {
    const { cache, calls } = fakeCache(new Map());
    const inc = include(latestUrl);
    const status = await classifyRli(inc, [source], cache);
    assert.equal(status.kind, 'up-to-date');
    if (status.kind === 'up-to-date') {
      const directive = `.. rli:: ${latestUrl}`;
      assert.equal(
        directive.slice(status.versionRange.startChar, status.versionRange.endChar),
        'v2025.3.2'
      );
    }
    assert.equal(calls.size, 0);
  });

  it('is outdated when only lines outside the selection changed', async () => {
    const { cache } = fakeCache(new Map<string, string | Error>([
      [oldUrl, 'old header\nselected a\nselected b\nold footer'],
      [latestUrl, 'new header\nselected a\nselected b\nnew footer']
    ]));
    const status = await classifyRli(include(oldUrl), [source], cache);
    assert.equal(status.kind, 'outdated');
    if (status.kind === 'outdated') {
      assert.equal(status.latestVersion, 'v2025.3.2');
      assert.equal(status.latestUrl, latestUrl);
      const directive = `.. rli:: ${oldUrl}`;
      assert.equal(
        directive.slice(status.versionRange.startChar, status.versionRange.endChar),
        'v2025.1.1'
      );
    }
  });

  it('is invalid with both selections when a selected line changed', async () => {
    const { cache } = fakeCache(new Map<string, string | Error>([
      [oldUrl, 'h\nselected a\nselected b'],
      [latestUrl, 'h\nselected a\nCHANGED']
    ]));
    const status = await classifyRli(include(oldUrl), [source], cache);
    assert.equal(status.kind, 'invalid');
    if (status.kind === 'invalid') {
      assert.deepEqual(status.oldLines.map(line => line.text), ['selected a', 'selected b']);
      assert.deepEqual(status.newLines.map(line => line.text), ['selected a', 'CHANGED']);
      assert.deepEqual(status.newLines.map(line => line.sourceLine), [2, 3]);
      assert.ok(status.oldSourceLines);
      assert.ok(status.newSourceLines);
      assert.deepEqual(status.oldSourceLines.map(line => line.text), ['h', 'selected a', 'selected b']);
      assert.deepEqual(status.newSourceLines.map(line => line.text), ['h', 'selected a', 'CHANGED']);
    }
  });

  it('is error (never outdated) when the latest URL 404s', async () => {
    const { cache } = fakeCache(new Map<string, string | Error>([
      [oldUrl, 'h\nselected a\nselected b'],
      [latestUrl, new Error('Request failed: 404 Not Found')]
    ]));
    const status = await classifyRli(include(oldUrl), [source], cache);
    assert.equal(status.kind, 'error');
    if (status.kind === 'error') {
      assert.match(status.message, /404/);
    }
  });

  it('is error when both URLs fail (no empty-equals-empty outdated)', async () => {
    const { cache } = fakeCache(new Map<string, string | Error>([
      [oldUrl, new Error('Request failed: 404 Not Found')],
      [latestUrl, new Error('Request failed: 404 Not Found')]
    ]));
    const status = await classifyRli(include(oldUrl), [source], cache);
    assert.equal(status.kind, 'error');
  });

  it('is error (not outdated) when the selection is empty at both versions', async () => {
    const responses = new Map<string, string | Error>([
      [oldUrl, 'a\nb\nc'],
      [latestUrl, 'x\ny\nz']
    ]);
    const { cache } = fakeCache(responses);
    const missingPattern = await classifyRli(
      include(oldUrl, { 'start-at': 'nope' }),
      [source],
      cache
    );
    assert.equal(missingPattern.kind, 'error');

    const { cache: cache2 } = fakeCache(responses);
    const outOfRange = await classifyRli(include(oldUrl, { lines: '99' }), [source], cache2);
    assert.equal(outOfRange.kind, 'error');
  });

  it('is invalid when the selection is present at the old version but empty at the new one', async () => {
    const { cache } = fakeCache(new Map<string, string | Error>([
      [oldUrl, 'a\nb\nc'],
      [latestUrl, 'a']
    ]));
    const status = await classifyRli(include(oldUrl, { lines: '2-3' }), [source], cache);
    assert.equal(status.kind, 'invalid');
  });

  it('is error when the selection spec is invalid', async () => {
    const { cache } = fakeCache(new Map<string, string | Error>([
      [oldUrl, 'a\nb'],
      [latestUrl, 'a\nb']
    ]));
    const status = await classifyRli(include(oldUrl, { lines: 'banana' }), [source], cache);
    assert.equal(status.kind, 'error');
  });
});

describe('classifyIncludes', () => {
  it('dedupes fetches across includes sharing URLs', async () => {
    const { cache, calls } = fakeCache(new Map<string, string | Error>([
      [oldUrl, 'h\nselected a\nselected b\nf'],
      [latestUrl, 'h\nselected a\nselected b\ng']
    ]));
    const statuses = await classifyIncludes(
      [include(oldUrl), include(oldUrl)],
      { sources: [source], ignoredFiles: [] },
      cache
    );
    assert.deepEqual(statuses.map(status => status.kind), ['outdated', 'outdated']);
    assert.equal(calls.get(oldUrl), 1);
    assert.equal(calls.get(latestUrl), 1);
  });
});

describe('RemoteCache', () => {
  it('memoizes successful fetches and supports clear()', async () => {
    let fetches = 0;
    const cache = new RemoteCache(async () => String(++fetches));
    assert.equal(await cache.get('https://example.com/a'), '1');
    assert.equal(await cache.get('https://example.com/a'), '1');
    cache.clear('https://example.com/a');
    assert.equal(await cache.get('https://example.com/a'), '2');
  });

  it('evicts failures so a later call retries', async () => {
    let attempts = 0;
    const cache = new RemoteCache(async () => {
      attempts++;
      if (attempts === 1) {
        throw new Error('boom');
      }
      return 'ok';
    });
    await assert.rejects(cache.get('https://example.com/a'), /boom/);
    assert.equal(await cache.get('https://example.com/a'), 'ok');
    assert.equal(attempts, 2);
  });
});
