// Copyright (c) FIRST and other WPILib contributors.
// Open Source Software; you can modify and/or share it under the terms of
// the WPILib BSD license file in the root directory of this project.

import { DisplayLine, parseLineSpec } from './selection';

export function buildPanelTitle(url: URL): string {
  const maxLength = 30;
  const prefix = 'RLI: ';
  const components = [url.host, ...url.pathname.split('/').filter(Boolean)];
  if (url.search || url.hash) {
    components.push(`${url.search}${url.hash}`);
  }

  let suffix = '';
  let firstIncluded = components.length;
  while (firstIncluded > 0) {
    const candidate = [components[firstIncluded - 1], suffix].filter(Boolean).join('/');
    const truncatedCandidate = firstIncluded > 1 ? `.../${candidate}` : candidate;
    if (prefix.length + truncatedCandidate.length > maxLength) {
      break;
    }
    suffix = candidate;
    firstIncluded--;
  }

  const isTruncated = firstIncluded > 0;
  const titleSuffix = isTruncated ? (suffix ? `.../${suffix}` : '...') : suffix;
  return `${prefix}${titleSuffix}`.slice(0, maxLength);
}

export function renderPreview(
  url: string,
  allLines: DisplayLine[],
  selectedLines: DisplayLine[],
  options: Map<string, string | undefined>
): string {
  const includedSourceLines = new Set(selectedLines.map(line => line.sourceLine));
  const emphasizedLines = options.get('emphasize-lines')
    ? parseLineSpec(options.get('emphasize-lines')!, selectedLines.length, true)
      .map(index => selectedLines[index - 1].sourceLine)
    : [];
  const emphasizedSourceLines = new Set(emphasizedLines);
  const focusSourceLine = selectedLines[0]?.sourceLine;
  const nonce = Math.random().toString(36).slice(2);
  if (linenoMatchAndStartConflict(options)) {
    throw new Error('The :lineno-match: and :lineno-start: options cannot be used together.');
  }
  const rows = allLines.map(line => {
    const includedClass = includedSourceLines.has(line.sourceLine) ? ' included' : '';
    const emphasizedClass = emphasizedSourceLines.has(line.sourceLine) ? ' emphasized' : '';
    const focusClass = focusSourceLine !== undefined && line.sourceLine === focusSourceLine ? ' focus' : '';
    return `<div class="line${includedClass}${emphasizedClass}${focusClass}"><span class="number">${line.sourceLine}</span><span class="code">${escapeHtml(line.text)}</span></div>`;
  }).join('\n');
  const language = options.get('language');
  const title = language ? `Language: ${escapeHtml(language)}` : 'Remote source';
  const fullTitle = escapeHtml(`RLI: ${url}`);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Remote literalinclude preview</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 20px 24px; color: var(--vscode-editor-foreground); background: var(--vscode-editor-background); font-family: var(--vscode-font-family); }
  header { margin-bottom: 16px; }
  h1 { margin: 0 0 6px; font-size: 1.15rem; font-weight: 600; }
  .url { color: var(--vscode-descriptionForeground); font-size: .9rem; overflow-wrap: anywhere; }
  .language { color: var(--vscode-descriptionForeground); font-size: .8rem; margin-top: 6px; }
  .source { max-height: calc(100vh - 130px); overflow: auto; border: 1px solid var(--vscode-panel-border, #444); border-radius: 6px; }
  .line { display: grid; grid-template-columns: 4.5em max-content; min-width: 100%; line-height: 1.55; font-family: var(--vscode-editor-font-family, Consolas, monospace); font-size: var(--vscode-editor-font-size, 13px); }
  .number { position: sticky; left: 0; padding: 0 12px 0 8px; text-align: right; color: var(--vscode-editorLineNumber-foreground); background: var(--vscode-editorGutter-background, var(--vscode-editor-background)); user-select: none; }
  .code { padding-right: 18px; white-space: pre; }
  .included { background: rgba(255, 220, 0, .35); }
  .included .number { color: #003366; background: rgba(255, 220, 0, .35); }
  .emphasized .code { font-weight: 700; }
</style>
</head>
<body>
<header><h1 title="${fullTitle}">Remote literalinclude</h1><div class="url">${escapeHtml(url)}</div><div class="language">${title}</div></header>
<div class="source" role="region" aria-label="Remote source with line numbers"><div>${rows}</div></div>
<script nonce="${nonce}">
  const source = document.querySelector('.source');
  const focus = document.querySelector('.focus');
  if (source && focus) {
    const context = focus.previousElementSibling?.previousElementSibling ?? focus;
    requestAnimationFrame(() => context.scrollIntoView({ block: 'start', inline: 'nearest' }));
  }
</script>
</body>
</html>`;
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => {
    switch (character) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      default: return '&#39;';
    }
  });
}

function linenoMatchAndStartConflict(options: Map<string, string | undefined>): boolean {
  return options.has('lineno-match') && options.has('lineno-start');
}
