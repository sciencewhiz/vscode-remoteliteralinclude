// Copyright (c) FIRST and other WPILib contributors.
// Open Source Software; you can modify and/or share it under the terms of
// the WPILib BSD license file in the root directory of this project.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { toVscodeLanguageId } from '../language';

describe('toVscodeLanguageId', () => {
  it('maps the Sphinx C++ lexer name to the VS Code language ID', () => {
    assert.equal(toVscodeLanguageId('c++'), 'cpp');
  });

  it('preserves other VS Code language IDs', () => {
    assert.equal(toVscodeLanguageId('java'), 'java');
  });
});
