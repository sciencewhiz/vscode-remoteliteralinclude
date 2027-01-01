// Copyright (c) FIRST and other WPILib contributors.
// Open Source Software; you can modify and/or share it under the terms of
// the WPILib BSD license file in the root directory of this project.

import { RliStatus, VersionRange } from './checker';
import { RemoteInclude } from './parser';
import { escapeHtml } from './preview';

/** An RLI status located in a workspace document (pure data, no VS Code types). */
export interface LocatedRliStatus {
  /** `uri.toString()` of the containing document. */
  uri: string;
  /** Workspace-relative POSIX path, used for display and sorting. */
  fileLabel: string;
  include: RemoteInclude;
  status: RliStatus;
  locallyUpdated?: boolean;
}

export interface InspectorReport {
  /** Files whose every RLI is up-to-date, collapsed like Inspector's `ALL @ file`. */
  upToDateFiles: string[];
  upToDate: LocatedRliStatus[];
  updated: LocatedRliStatus[];
  outdated: LocatedRliStatus[];
  invalid: LocatedRliStatus[];
  errors: LocatedRliStatus[];
}

export interface WorkspaceUpdate {
  uri: string;
  replacements: {
    range: VersionRange;
    latestVersion: string;
  }[];
}

/** Builds the file-grouped, duplicate-free plan for a workspace-wide update. */
export function buildWorkspaceUpdatePlan(
  located: readonly LocatedRliStatus[]
): WorkspaceUpdate[] {
  const byUri = new Map<string, WorkspaceUpdate['replacements']>();
  for (const entry of located) {
    const status = entry.status;
    if (status.kind !== 'outdated') {
      continue;
    }
    const replacements = byUri.get(entry.uri) ?? [];
    const duplicate = replacements.some(replacement =>
      replacement.range.line === status.versionRange.line
      && replacement.range.startChar === status.versionRange.startChar
      && replacement.range.endChar === status.versionRange.endChar
      && replacement.latestVersion === status.latestVersion
    );
    if (!duplicate) {
      replacements.push({
        range: status.versionRange,
        latestVersion: status.latestVersion
      });
    }
    byUri.set(entry.uri, replacements);
  }

  return [...byUri.entries()]
    .map(([uri, replacements]) => ({
      uri,
      replacements: replacements.sort((first, second) =>
        first.range.line - second.range.line
        || first.range.startChar - second.range.startChar)
    }))
    .sort((first, second) => first.uri.localeCompare(second.uri));
}

function compareLocated(first: LocatedRliStatus, second: LocatedRliStatus): number {
  return first.fileLabel.localeCompare(second.fileLabel)
    || first.include.line - second.include.line;
}

/** The document range a report/diagnostic entry points at. */
export function entryRange(entry: LocatedRliStatus): VersionRange {
  const { status, include } = entry;
  if ('versionRange' in status) {
    return status.versionRange;
  }
  return { line: include.line, startChar: include.urlStartChar, endChar: include.urlEndChar };
}

/**
 * Groups located statuses like Inspector's `Report`: up-to-date entries
 * from files that are entirely up-to-date collapse to one `ALL @ file`
 * line. `unmatched` entries are excluded (preview-only), but they do
 * disqualify their file from collapsing.
 */
export function buildReport(located: readonly LocatedRliStatus[]): InspectorReport {
  const sorted = [...located].sort(compareLocated);
  const byUri = new Map<string, LocatedRliStatus[]>();
  for (const entry of sorted) {
    const entries = byUri.get(entry.uri);
    if (entries) {
      entries.push(entry);
    } else {
      byUri.set(entry.uri, [entry]);
    }
  }

  const collapsedUris = new Set<string>();
  const upToDateFiles: string[] = [];
  for (const [uri, entries] of byUri) {
    if (entries.every(entry => entry.status.kind === 'up-to-date' && !entry.locallyUpdated)) {
      collapsedUris.add(uri);
      upToDateFiles.push(entries[0].fileLabel);
    }
  }
  upToDateFiles.sort();

  const inGroup = (kind: RliStatus['kind']) =>
    sorted.filter(entry => entry.status.kind === kind);

  return {
    upToDateFiles,
    upToDate: inGroup('up-to-date')
      .filter(entry => !entry.locallyUpdated && !collapsedUris.has(entry.uri)),
    updated: inGroup('up-to-date').filter(entry => entry.locallyUpdated),
    outdated: inGroup('outdated'),
    invalid: inGroup('invalid'),
    errors: inGroup('error')
  };
}

function entryLabel(entry: LocatedRliStatus): string {
  const { status, include } = entry;
  const lines = include.options.get('lines') ?? 'whole file';
  if ('match' in status) {
    return `${status.match.path}#${lines} @ ${entry.fileLabel}:${include.line + 1}`;
  }
  return `${include.url}#${lines} @ ${entry.fileLabel}:${include.line + 1}`;
}

function rangeAttributes(entry: LocatedRliStatus): string {
  const range = entryRange(entry);
  return `data-uri="${escapeHtml(entry.uri)}" data-line="${range.line}" ` +
    `data-start-char="${range.startChar}" data-end-char="${range.endChar}"`;
}

function entryRow(entry: LocatedRliStatus, extra = ''): string {
  return `<div class="entry"><button type="button" class="link" data-command="open" ${rangeAttributes(entry)}>` +
    `${escapeHtml(entryLabel(entry))}</button>${extra}</div>`;
}

function section(title: string, body: string, open: boolean): string {
  return `<details${open ? ' open' : ''}><summary>${escapeHtml(title)}</summary>` +
    `<div class="body">${body || '<div class="empty">None</div>'}</div></details>`;
}

export function renderReport(report: InspectorReport): string {
  const nonce = Math.random().toString(36).slice(2);

  const upToDateBody = [
    ...report.upToDateFiles.map(file => `<div class="entry">ALL @ &lt;${escapeHtml(file)}&gt;</div>`),
    ...report.upToDate.map(entry => entryRow(entry))
  ].join('\n');

  const outdatedBody = report.outdated.map(entry => {
    const status = entry.status;
    const latest = status.kind === 'outdated' ? status.latestVersion : '';
    const extra = latest
      ? ` <span class="note">→ ${escapeHtml(latest)}</span>`
      : '';
    return entryRow(entry, extra);
  }).join('\n');

  const invalidBody = report.invalid.map(entry =>
    entryRow(
      entry,
      ` <button type="button" data-command="diff" ${rangeAttributes(entry)}>view diff</button>`
    )
  ).join('\n');

  const updatedBody = report.updated.map(entry =>
    entryRow(
      entry,
      ` <button type="button" data-command="remoteDiff" ${rangeAttributes(entry)}>view diff</button>`
    )
  ).join('\n');

  const errorsBody = report.errors.map(entry => {
    const message = entry.status.kind === 'error' ? entry.status.message : '';
    return entryRow(entry, ` <span class="note">${escapeHtml(message)}</span>`);
  }).join('\n');

  const manualCount = report.invalid.length + report.errors.length;
  const updateAllButton = report.outdated.length
    ? '<button type="button" data-command="updateAll">Update all outdated</button>'
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Remote literalinclude report</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 20px 24px; color: var(--vscode-editor-foreground); background: var(--vscode-editor-background); font-family: var(--vscode-font-family); }
  h1 { margin: 0 0 6px; font-size: 1.15rem; font-weight: 600; }
  .summary { color: var(--vscode-descriptionForeground); margin-bottom: 16px; }
  details { margin-bottom: 14px; }
  summary { cursor: pointer; font-weight: 600; padding: 4px 0; }
  .body { margin-left: 16px; }
  .entry { padding: 2px 0; overflow-wrap: anywhere; }
  .empty,.note { color: var(--vscode-descriptionForeground); }
  button.link { background: none; border: none; padding: 0; color: var(--vscode-textLink-foreground); cursor: pointer; font: inherit; text-align: left; }
  button.link:hover { text-decoration: underline; }
  button[data-command="diff"].diff-viewed,button[data-command="remoteDiff"].diff-viewed { color: var(--vscode-terminal-ansiGreen); }
</style>
</head>
<body>
<h1>Inspector Report</h1>
<div class="summary">${updateAllButton ? `${updateAllButton}<br>` : ''}${report.outdated.length} outdated (selected lines unchanged), ` +
    `${manualCount} needing manual attention, ` +
    `${report.updated.length} updated locally, ${report.upToDateFiles.length} file(s) fully up-to-date, ` +
    `${report.upToDate.length} other up-to-date remote include(s).</div>
${section(`Up To Date (${report.upToDateFiles.length + report.upToDate.length})`, upToDateBody, false)}
${section(`Updated (${report.updated.length})`, updatedBody, false)}
${section(`Outdated (${report.outdated.length})`, outdatedBody, true)}
${section(`Invalid - Manual Intervention Needed (${report.invalid.length})`, invalidBody, true)}
${section(`Errors (${report.errors.length})`, errorsBody, true)}
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const state = vscode.getState() || {};
  const clickedDiffs = new Set(state.clickedDiffs || []);
  const saveState = updates => vscode.setState({ ...(vscode.getState() || {}), ...updates });
  window.addEventListener('scroll', () => saveState({ scrollY: window.scrollY }), { passive: true });
  requestAnimationFrame(() => window.scrollTo(0, state.scrollY ?? 0));
  const diffKey = button => JSON.stringify([
    button.dataset.command,
    button.dataset.uri,
    button.dataset.line,
    button.dataset.startChar,
    button.dataset.endChar
  ]);
  document.querySelectorAll('[data-command="diff"], [data-command="remoteDiff"]').forEach(button => {
    if (clickedDiffs.has(diffKey(button))) { button.classList.add('diff-viewed'); }
  });
  document.addEventListener('click', event => {
    const target = event.target.closest('[data-command]');
    if (!target) { return; }
    if (target.dataset.command === 'diff' || target.dataset.command === 'remoteDiff') {
      target.classList.add('diff-viewed');
      clickedDiffs.add(diffKey(target));
      saveState({ clickedDiffs: [...clickedDiffs] });
    }
    vscode.postMessage({
      type: target.dataset.command,
      uri: target.dataset.uri,
      line: Number(target.dataset.line),
      startChar: Number(target.dataset.startChar),
      endChar: Number(target.dataset.endChar)
    });
  });
</script>
</body>
</html>`;
}
