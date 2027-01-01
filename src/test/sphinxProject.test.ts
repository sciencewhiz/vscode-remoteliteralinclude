// Copyright (c) FIRST and other WPILib contributors.
// Open Source Software; you can modify and/or share it under the terms of
// the WPILib BSD license file in the root directory of this project.

import assert from 'node:assert/strict';
import * as path from 'path';
import { describe, it } from 'node:test';
import {
  chooseSphinxConf,
  isExcludedByConfPatterns,
  isInExcludedDirectory,
  isSphinxConf,
  matchExcludePattern,
  parseExcludePatterns,
  resolveSourcePath,
  scoreSphinxConf
} from '../sphinxProject';

// Shape of wpilibsuite/frc-docs' source/conf.py (trimmed).
const frcDocsConf = [
  'extensions = ["sphinx.ext.autodoc"]',
  'templates_path = ["_templates"]',
  'exclude_patterns = [',
  '    "docs/yearly-overview/2020-Game-Data.rst",',
  '    "docs/beta/*",',
  ']',
  'master_doc = "index"',
  'project = "WPILib"'
].join('\n');

describe('resolveSourcePath', () => {
  it('joins relative paths to the workspace folder', () => {
    assert.equal(resolveSourcePath('source', '/ws/project'), path.join('/ws/project', 'source'));
    assert.equal(resolveSourcePath('  docs/src  ', '/ws/project'), path.join('/ws/project', 'docs/src'));
  });

  it('expands ${workspaceFolder} and keeps absolute paths', () => {
    assert.equal(resolveSourcePath('${workspaceFolder}/source', '/ws/project'), '/ws/project/source');
    assert.equal(resolveSourcePath('/elsewhere/docs', '/ws/project'), '/elsewhere/docs');
  });
});

describe('isSphinxConf / scoreSphinxConf', () => {
  it('recognizes a frc-docs-style conf.py', () => {
    assert.equal(isSphinxConf(frcDocsConf), true);
    assert.ok(scoreSphinxConf(frcDocsConf) >= 2);
  });

  it('rejects ordinary Python files', () => {
    assert.equal(isSphinxConf('import os\n\nprint(os.getcwd())\n'), false);
    assert.equal(isSphinxConf('project = "only-one-marker"\n'), false);
  });
});

describe('chooseSphinxConf', () => {
  it('prefers higher score, then shallower depth', () => {
    const chosen = chooseSphinxConf([
      { path: '/ws/docs/conf.py', depth: 1, text: 'extensions = []\nproject = "x"\n' },
      { path: '/ws/conf.py', depth: 0, text: 'extensions = []\nproject = "x"\nmaster_doc = "index"\n' },
      { path: '/ws/a/b/conf.py', depth: 2, text: frcDocsConf }
    ]);
    assert.equal(chosen?.path, '/ws/a/b/conf.py');
  });

  it('returns undefined when nothing qualifies', () => {
    assert.equal(chooseSphinxConf([{ path: '/ws/conf.py', depth: 0, text: 'x = 1\n' }]), undefined);
    assert.equal(chooseSphinxConf([]), undefined);
  });
});

describe('parseExcludePatterns', () => {
  it('extracts the frc-docs literal list', () => {
    assert.deepEqual(parseExcludePatterns(frcDocsConf), [
      'docs/yearly-overview/2020-Game-Data.rst',
      'docs/beta/*'
    ]);
  });

  it('handles single quotes and returns [] for dynamic assignments', () => {
    assert.deepEqual(
      parseExcludePatterns("exclude_patterns = ['_build', \"dist\"]\n"),
      ['_build', 'dist']
    );
    assert.deepEqual(parseExcludePatterns('exclude_patterns = BASE_PATTERNS + ["x"]\n'), []);
    assert.deepEqual(parseExcludePatterns('extensions = []\n'), []);
  });

  it('accumulates += appends onto the literal assignment', () => {
    assert.deepEqual(
      parseExcludePatterns('exclude_patterns = ["_build"]\nexclude_patterns += ["dist", "drafts"]\n'),
      ['_build', 'dist', 'drafts']
    );
    assert.deepEqual(parseExcludePatterns('exclude_patterns += ["_build"]\n'), ['_build']);
  });

  it('is not truncated by brackets or quotes inside comments and strings', () => {
    assert.deepEqual(
      parseExcludePatterns('exclude_patterns = ["a]b.rst", "c.rst"]\n'),
      ['a]b.rst', 'c.rst']
    );
    assert.deepEqual(
      parseExcludePatterns('exclude_patterns = [\n  # "commented/out.rst"\n  "real.rst", # trailing ] bracket\n]\n'),
      ['real.rst']
    );
  });

  it('ignores assignments in comments and string literals', () => {
    assert.deepEqual(parseExcludePatterns('# exclude_patterns = ["commented.rst"]\n'), []);
    assert.deepEqual(
      parseExcludePatterns('exclude_patterns = ["_build"]\n# exclude_patterns += ["important.rst"]\n'),
      ['_build']
    );
    assert.deepEqual(
      parseExcludePatterns('note = "exclude_patterns = [\'quoted.rst\']"\n'),
      []
    );
    assert.deepEqual(
      parseExcludePatterns('doc = """\nexclude_patterns = ["docstring.rst"]\n"""\nexclude_patterns = ["real.rst"]\n'),
      ['real.rst']
    );
  });
});

describe('matchExcludePattern', () => {
  it('matches exact files and single-segment wildcards', () => {
    assert.equal(matchExcludePattern('docs/yearly-overview/2020-Game-Data.rst', 'docs/yearly-overview/2020-Game-Data.rst'), true);
    assert.equal(matchExcludePattern('docs/beta/test.rst', 'docs/beta/*'), true);
    assert.equal(matchExcludePattern('docs/beta2/test.rst', 'docs/beta/*'), false);
    assert.equal(matchExcludePattern('docs/software/index.rst', 'docs/beta/*'), false);
  });

  it('matches through a parent directory and by basename', () => {
    assert.equal(matchExcludePattern('docs/beta/sub/page.rst', 'docs/beta/*'), true);
    assert.equal(matchExcludePattern('docs/beta/sub/page.rst', 'docs/beta'), true);
    assert.equal(matchExcludePattern('a/b/_build/page.rst', '_build'), true);
  });

  it('supports [!...] character-class negation', () => {
    assert.equal(matchExcludePattern('b.rst', '[!a].rst'), true);
    assert.equal(matchExcludePattern('a.rst', '[!a].rst'), false);
    assert.equal(matchExcludePattern('!.rst', '[!a].rst'), true);
    assert.equal(matchExcludePattern('b.rst', '[a-c].rst'), true);
  });

  it('supports ** and ?', () => {
    assert.equal(matchExcludePattern('x/y/z/file.rst', '**/file.rst'), true);
    assert.equal(matchExcludePattern('file.rst', '**/file.rst'), true);
    assert.equal(matchExcludePattern('docs/page1.rst', 'docs/page?.rst'), true);
    assert.equal(matchExcludePattern('docs/page12.rst', 'docs/page?.rst'), false);
  });

  it('falls back to a literal match for malformed character classes', () => {
    assert.equal(matchExcludePattern('a.rst', '[z-a].rst'), false);
    assert.equal(matchExcludePattern('[z-a].rst', '[z-a].rst'), true);
  });
});

describe('isExcludedByConfPatterns', () => {
  it('applies a parsed pattern list', () => {
    const patterns = parseExcludePatterns(frcDocsConf);
    assert.equal(isExcludedByConfPatterns('docs/beta/old.rst', patterns), true);
    assert.equal(isExcludedByConfPatterns('docs/software/index.rst', patterns), false);
  });
});

describe('isInExcludedDirectory', () => {
  it('flags virtualenvs and caches anywhere in the path', () => {
    assert.equal(isInExcludedDirectory('.venv/Lib/site-packages/pkg/README.md'), true);
    assert.equal(isInExcludedDirectory('source/.venv/page.rst'), true);
    assert.equal(isInExcludedDirectory('node_modules/pkg/README.md'), true);
    assert.equal(isInExcludedDirectory('pkg.egg-info/PKG-INFO'), true);
    assert.equal(isInExcludedDirectory('__pycache__/x.pyc'), true);
  });

  it('does not flag ordinary project paths or merely similar names', () => {
    assert.equal(isInExcludedDirectory('source/docs/index.rst'), false);
    assert.equal(isInExcludedDirectory('source/venv-docs/page.rst'), false);
    assert.equal(isInExcludedDirectory('source/docs/venv-guide.rst'), false);
  });
});
