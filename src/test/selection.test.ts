// Copyright (c) FIRST and other WPILib contributors.
// Open Source Software; you can modify and/or share it under the terms of
// the WPILib BSD license file in the root directory of this project.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseLineSpec, selectLines, splitSourceLines } from '../selection';

describe('parseLineSpec', () => {
  // Cases ported from Inspector's LineRangeTest, adapted to this parser's
  // maximum-bounded semantics (open-ended ranges need a maximum here).
  it('parses singletons', () => {
    assert.deepEqual(parseLineSpec('11'), [11]);
    assert.deepEqual(parseLineSpec('999'), [999]);
  });

  it('parses closed ranges', () => {
    assert.deepEqual(parseLineSpec('1-2'), [1, 2]);
    assert.deepEqual(parseLineSpec('44-61'), Array.from({ length: 18 }, (_, i) => 44 + i));
    assert.deepEqual(parseLineSpec('77-77'), [77]);
  });

  it('parses open-ended ranges up to the maximum', () => {
    assert.deepEqual(parseLineSpec('20-', 25), [20, 21, 22, 23, 24, 25]);
    assert.deepEqual(parseLineSpec('1-', 3), [1, 2, 3]);
  });

  it('parses multiple ranges', () => {
    assert.deepEqual(parseLineSpec('1,2,3'), [1, 2, 3]);
    assert.deepEqual(parseLineSpec('1, 2, 3'), [1, 2, 3]);
    assert.deepEqual(parseLineSpec('1-5, 12-34'), [...Array.from({ length: 5 }, (_, i) => 1 + i), ...Array.from({ length: 23 }, (_, i) => 12 + i)]);
    assert.deepEqual(parseLineSpec('7-8,16-18,20,25-31'), [7, 8, 16, 17, 18, 20, 25, 26, 27, 28, 29, 30, 31]);
  });

  it('rejects invalid specs', () => {
    assert.throws(() => parseLineSpec('0'));
    assert.throws(() => parseLineSpec('5-3'));
    assert.throws(() => parseLineSpec('abc'));
  });

  it('honours the maximum unless out-of-range is ignored', () => {
    assert.throws(() => parseLineSpec('10', 5), /out of range/);
    assert.deepEqual(parseLineSpec('10', 5, true), []);
    assert.deepEqual(parseLineSpec('4-99', 5), [4, 5]);
  });
});

describe('splitSourceLines', () => {
  it('handles trailing newlines and CRLF', () => {
    assert.deepEqual(splitSourceLines('a\nb\n').map(line => line.text), ['a', 'b']);
    assert.deepEqual(splitSourceLines('a\r\nb').map(line => line.sourceLine), [1, 2]);
    assert.deepEqual(splitSourceLines(''), []);
  });
});

describe('selectLines', () => {
  const source = ['l1', 'l2', 'l3', 'l4', 'l5'].join('\n');

  it('selects :lines: preserving source line numbers', () => {
    const selected = selectLines(source, new Map([['lines', '2-3, 5']]));
    assert.deepEqual(selected.map(line => line.sourceLine), [2, 3, 5]);
  });

  it('honours :start-after: and :end-before:', () => {
    const selected = selectLines(
      source,
      new Map([['start-after', 'l1'], ['end-before', 'l5']])
    );
    assert.deepEqual(selected.map(line => line.text), ['l2', 'l3', 'l4']);
  });

  it('returns empty when a start pattern is missing', () => {
    assert.deepEqual(selectLines(source, new Map([['start-at', 'missing']])), []);
  });

  it('applies bare :dedent: as auto-dedent and :dedent: 0 as no-op', () => {
    const indented = '    a\n    b';
    assert.deepEqual(
      selectLines(indented, new Map([['dedent', '']])).map(line => line.text),
      ['a', 'b']
    );
    assert.deepEqual(
      selectLines(indented, new Map([['dedent', '0']])).map(line => line.text),
      ['    a', '    b']
    );
    assert.deepEqual(
      selectLines(indented, new Map([['dedent', '2']])).map(line => line.text),
      ['  a', '  b']
    );
  });
});
