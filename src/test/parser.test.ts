// Copyright (c) FIRST and other WPILib contributors.
// Open Source Software; you can modify and/or share it under the terms of
// the WPILib BSD license file in the root directory of this project.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { findIncludes, TextDocumentLike } from '../parser';

function doc(text: string): TextDocumentLike {
  const lines = text.split('\n');
  return {
    lineCount: lines.length,
    lineAt: (line: number) => ({ text: lines[line] })
  };
}

function firstInclude(text: string) {
  const includes = findIncludes(doc(text));
  assert.equal(includes.length, 1);
  return includes[0];
}

describe('findIncludes', () => {
  // Declaration strings taken from https://github.com/wpilibsuite/frc-docs,
  // as in Inspector's RegexTest.
  it('parses a basic open-ended range', () => {
    const include = firstInclude([
      '.. remoteliteralinclude:: https://raw.githubusercontent.com/wpilibsuite/allwpilib/v2027.0.0-alpha-1/wpilibcExamples/src/main/cpp/examples/ElevatorProfiledPID/cpp/Robot.cpp',
      '   :language: c++',
      '   :lines: 5-',
      '   :lineno-match:'
    ].join('\n'));
    assert.equal(
      include.url,
      'https://raw.githubusercontent.com/wpilibsuite/allwpilib/v2027.0.0-alpha-1/wpilibcExamples/src/main/cpp/examples/ElevatorProfiledPID/cpp/Robot.cpp'
    );
    assert.equal(include.options.get('lines'), '5-');
    assert.equal(include.options.get('language'), 'c++');
    assert.ok(include.options.has('lineno-match'));
    assert.equal(include.line, 0);
    assert.equal(include.optionsEndLine, 4);
  });

  it('parses a basic closed range', () => {
    const include = firstInclude([
      '.. remoteliteralinclude:: https://raw.githubusercontent.com/wpilibsuite/allwpilib/v2027.0.0-alpha-1/wpilibjExamples/src/main/java/edu/wpi/first/wpilibj/examples/statespaceflywheelsysid/Robot.java',
      '   :language: java',
      '   :lines: 32-46',
      '   :lineno-match:'
    ].join('\n'));
    assert.equal(include.options.get('lines'), '32-46');
  });

  it('parses multiple closed ranges', () => {
    const include = firstInclude([
      '.. rli:: https://raw.githubusercontent.com/wpilibsuite/allwpilib/v2027.0.0-alpha-1/wpilibjExamples/src/main/java/edu/wpi/first/wpilibj/examples/armsimulation/subsystems/Arm.java',
      '   :language: java',
      '   :lines: 27-29, 73-74, 80-83'
    ].join('\n'));
    assert.equal(include.options.get('lines'), '27-29, 73-74, 80-83');
  });

  it('parses a range after a single line', () => {
    const include = firstInclude([
      '.. rli:: https://raw.githubusercontent.com/wpilibsuite/allwpilib/v2025.0.0-alpha-2/wpilibcExamples/src/main/cpp/examples/QuickVision/cpp/Robot.cpp',
      '   :language: c++',
      '   :lines: 7-8, 16-18, 20, 25-31'
    ].join('\n'));
    assert.equal(include.options.get('lines'), '7-8, 16-18, 20, 25-31');
  });

  it('locates the URL within the directive line', () => {
    const directive =
      '  .. rli:: https://raw.githubusercontent.com/wpilibsuite/allwpilib/v2025.3.2/path/File.java';
    const include = firstInclude([directive, '     :lines: 1-2'].join('\n'));
    assert.equal(include.indent, 2);
    assert.equal(directive.slice(include.urlStartChar, include.urlEndChar), include.url);
  });

  it('accepts options in any order and count (superset of Inspector regex)', () => {
    const include = firstInclude([
      '.. rli:: https://example.com/file.cpp',
      '   :lines: 1-2',
      '   :dedent: 4',
      '   :language: c++',
      '   :emphasize-lines: 1'
    ].join('\n'));
    assert.equal(include.options.get('dedent'), '4');
    assert.equal(include.options.get('emphasize-lines'), '1');
    assert.equal(include.optionsEndLine, 5);
  });

  it('stops option parsing at the directive indentation and skips other text', () => {
    const includes = findIncludes(doc([
      'Ordinary prose mentioning .. rli:: https://example.com/nope.cpp',
      '.. literalinclude:: https://example.com/nope.cpp',
      '.. rli:: https://example.com/yes.cpp',
      '   :lines: 1-2',
      '',
      'Following prose at column zero.',
      '   :lines: 99'
    ].join('\n')));
    assert.equal(includes.length, 1);
    assert.equal(includes[0].url, 'https://example.com/yes.cpp');
    assert.equal(includes[0].options.get('lines'), '1-2');
  });
});
