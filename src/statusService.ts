// Copyright (c) FIRST and other WPILib contributors.
// Open Source Software; you can modify and/or share it under the terms of
// the WPILib BSD license file in the root directory of this project.

import * as path from 'path';
import * as vscode from 'vscode';
import { classifyIncludes, VersionRange } from './checker';
import { DiffContentProvider } from './diffContentProvider';
import { InspectorConfigService } from './inspectorConfigService';
import { isIgnoredFile, matchRliSource, RliSource } from './inspectorConfig';
import { toVscodeLanguageId } from './language';
import { outputEditorGroup } from './outputEditorGroup';
import { findIncludes } from './parser';
import { RemoteCache } from './remoteCache';
import {
  buildReport,
  buildWorkspaceUpdatePlan,
  entryRange,
  LocatedRliStatus,
  renderReport
} from './report';
import { DisplayLine, selectLines, splitSourceLines } from './selection';
import {
  chooseSphinxConf,
  ConfPyCandidate,
  isExcludedByConfPatterns,
  isInExcludedDirectory,
  parseExcludePatterns,
  resolveSourcePath
} from './sphinxProject';

export interface CheckSummary {
  located: LocatedRliStatus[];
  upToDate: number;
  outdated: number;
  invalid: number;
  errors: number;
  skippedFolders: string[];
  foldersWithConfig: number;
  cancelled: boolean;
}

interface CheckOptions {
  token?: vscode.CancellationToken;
  /** Replace all stored statuses/diagnostics (workspace check) instead of merging. */
  replaceAll?: boolean;
  onProgress?: (message: string, percent: number) => void;
}

interface ReportMessage {
  type?: string;
  uri?: string;
  line?: number;
  startChar?: number;
  endChar?: number;
}

interface GitExtension {
  getAPI(version: number): GitApi;
}

interface GitApi {
  getRepository(uri: vscode.Uri): GitRepository | null;
}

interface GitRepository {
  rootUri: vscode.Uri;
  state: {
    HEAD: unknown;
    indexChanges: { uri: vscode.Uri }[];
    workingTreeChanges: { uri: vscode.Uri }[];
    untrackedChanges: { uri: vscode.Uri }[];
  };
  show(ref: string, filePath: string): Promise<string>;
}

function parseIncludes(text: string): ReturnType<typeof findIncludes> {
  const lines = text.split(/\r\n?|\n/);
  return findIncludes({
    lineCount: lines.length,
    lineAt: line => ({ text: lines[line] })
  });
}

function sameOptions(first: Map<string, string | undefined>, second: Map<string, string | undefined>): boolean {
  return first.size === second.size
    && [...first].every(([key, value]) => second.get(key) === value);
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

function findPreviousInclude(
  currentInclude: ReturnType<typeof findIncludes>[number],
  committedIncludes: ReturnType<typeof findIncludes>,
  source: RliSource,
  currentLine: number
): { include: ReturnType<typeof findIncludes>[number]; version: string; path: string } | undefined {
  const currentMatch = matchRliSource(currentInclude.url, [source]);
  if (!currentMatch) {
    return undefined;
  }
  const candidates = committedIncludes
    .flatMap(include => {
      const match = matchRliSource(include.url, [source]);
      return match?.path === currentMatch.path ? [{ include, match }] : [];
    })
    .sort((first, second) => {
      const firstOptions = sameOptions(first.include.options, currentInclude.options) ? 0 : 1;
      const secondOptions = sameOptions(second.include.options, currentInclude.options) ? 0 : 1;
      return firstOptions - secondOptions
        || Math.abs(first.include.line - currentLine) - Math.abs(second.include.line - currentLine);
    });
  const previous = candidates[0];
  return previous
    ? { include: previous.include, version: previous.match.version, path: previous.match.path }
    : undefined;
}

/**
 * Runs on-demand RLI checks (Phase 3): classification results become
 * diagnostics, status CodeLenses, and the grouped report panel. A single
 * outdated RLI can be updated in place from a QuickFix/CodeLens; the
 * workspace-wide prompted update is available from the command and report.
 */
export class StatusService implements vscode.Disposable, vscode.CodeLensProvider, vscode.CodeActionProvider {
  private readonly diagnostics = vscode.languages.createDiagnosticCollection('sphinxRemoteLiteralInclude');
  private readonly results = new Map<string, LocatedRliStatus[]>();
  private readonly lensEmitter = new vscode.EventEmitter<void>();
  private readonly disposables: vscode.Disposable[] = [this.diagnostics, this.lensEmitter];
  private reportPanel: vscode.WebviewPanel | undefined;
  private readonly checkingOnOpen = new Set<string>();
  /** URIs with a checkDocuments classification currently in flight. */
  private readonly activeCheckUris = new Set<string>();
  private readonly diffHighlightType: vscode.TextEditorDecorationType;
  private readonly diffHighlights = new Map<string, vscode.Range[]>();
  private gitApiPromise: Promise<GitApi | undefined> | undefined;

  readonly onDidChangeCodeLenses: vscode.Event<void> = this.lensEmitter.event;

  constructor(
    private readonly output: vscode.OutputChannel,
    private readonly cache: RemoteCache,
    private readonly configService: InspectorConfigService,
    private readonly diffContentProvider: DiffContentProvider
  ) {
    this.diffHighlightType = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: new vscode.ThemeColor('editor.findMatchBackground'),
      overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.findMatchForeground'),
      overviewRulerLane: vscode.OverviewRulerLane.Full
    });
    this.disposables.push(
      vscode.window.onDidChangeVisibleTextEditors(() => this.applyDiffHighlights()),
      vscode.workspace.onDidChangeTextDocument(event => {
        if (this.results.has(event.document.uri.toString())) {
          this.clearUri(event.document.uri, true, event.document);
        }
      }),
      vscode.workspace.onDidCloseTextDocument(document => {
        this.diffHighlights.delete(document.uri.toString());
        if (this.results.has(document.uri.toString())) {
          this.clearUri(document.uri, true);
        }
      }),
      vscode.workspace.onDidOpenTextDocument(document => {
        void this.checkOnOpen(document);
      })
    );
  }

  async provideCodeLenses(document: vscode.TextDocument): Promise<vscode.CodeLens[]> {
    const includes = findIncludes(document);
    let addedIgnoreLens = false;
    const hasUpToDateStatus = includes.some(include =>
      this.getStatus(document.uri.toString(), include.line)?.status.kind === 'up-to-date'
    );
    const committedText = hasUpToDateStatus ? await this.getCommittedTextWithLocalChanges(document) : undefined;
    const committedIncludes = committedText === undefined ? [] : parseIncludes(committedText);
    return includes.flatMap(include => {
      const range = new vscode.Range(include.line, 0, include.line, 0);
      const lenses: vscode.CodeLens[] = [
        new vscode.CodeLens(range, {
          title: 'Preview remote include',
          command: 'sphinxRemoteLiteralInclude.preview',
          arguments: [document.uri.toString(), include.line]
        })
      ];
      const located = this.getStatus(document.uri.toString(), include.line);
      if (!located) {
        return lenses;
      }
      const { status } = located;
      switch (status.kind) {
        case 'up-to-date': {
          lenses.push(new vscode.CodeLens(range, {
            title: '✓ Up to date',
            command: 'sphinxRemoteLiteralInclude.preview',
            arguments: [document.uri.toString(), include.line]
          }));
          const previousInclude = findPreviousInclude(
            include,
            committedIncludes,
            status.source,
            include.line
          );
          if (previousInclude
            && (previousInclude.include.url !== include.url
              || !sameOptions(previousInclude.include.options, include.options))) {
            lenses.push(new vscode.CodeLens(range, {
              title: 'View remote diff',
              command: 'sphinxRemoteLiteralInclude.showRliRemoteDiff',
              arguments: [document.uri.toString(), include.line]
            }));
          }
          break;
        }
        case 'outdated':
          lenses.push(new vscode.CodeLens(range, {
            title: `⚠ Outdated — update to ${status.latestVersion}`,
            command: 'sphinxRemoteLiteralInclude.updateRli',
            arguments: [document.uri.toString(), status.versionRange, status.latestVersion]
          }));
          break;
        case 'invalid':
          lenses.push(new vscode.CodeLens(range, {
            title: `✖ Invalid at ${status.source.latestVersion} — view diff`,
            command: 'sphinxRemoteLiteralInclude.showRliDiff',
            arguments: [document.uri.toString(), include.line]
          }));
          if (!addedIgnoreLens) {
            lenses.push(new vscode.CodeLens(range, {
              title: 'Ignore this file in inspector.json',
              command: 'sphinxRemoteLiteralInclude.addIgnoredFile',
              arguments: [document.uri.toString()]
            }));
            addedIgnoreLens = true;
          }
          lenses.push(new vscode.CodeLens(range, {
            title: `Update version to ${status.source.latestVersion}`,
            command: 'sphinxRemoteLiteralInclude.updateRli',
            arguments: [document.uri.toString(), status.versionRange, status.source.latestVersion]
          }));
          break;
        case 'error':
          lenses.push(new vscode.CodeLens(range, {
            title: '⚠ Check failed — retry preview',
            command: 'sphinxRemoteLiteralInclude.preview',
            arguments: [document.uri.toString(), include.line]
          }));
          break;
        case 'unmatched':
          break;
      }
      return lenses;
    });
  }

  provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range,
    context: vscode.CodeActionContext
  ): vscode.CodeAction[] {
    const actions: vscode.CodeAction[] = [];
    for (const located of this.results.get(document.uri.toString()) ?? []) {
      const { status } = located;
      if (status.kind !== 'outdated') {
        continue;
      }
      const { versionRange } = status;
      const diagnosticRange = new vscode.Range(
        versionRange.line, versionRange.startChar, versionRange.line, versionRange.endChar
      );
      if (!diagnosticRange.intersection(range)) {
        continue;
      }
      const action = new vscode.CodeAction(
        `Update to ${status.latestVersion}`,
        vscode.CodeActionKind.QuickFix
      );
      action.command = {
        title: `Update remote include to ${status.latestVersion}`,
        command: 'sphinxRemoteLiteralInclude.updateRli',
        arguments: [document.uri.toString(), versionRange, status.latestVersion]
      };
      action.diagnostics = context.diagnostics.filter(diagnostic =>
        diagnostic.range.intersection(diagnosticRange));
      actions.push(action);
    }
    return actions;
  }

  /** Workspace-wide on-demand check behind the `check` command. */
  async checkCommand(): Promise<void> {
    if (!vscode.workspace.workspaceFolders?.length) {
      void vscode.window.showErrorMessage('Open a workspace folder to check remote includes.');
      return;
    }
    this.cache.timeoutMs =
      vscode.workspace.getConfiguration('sphinxRemoteLiteralInclude').get<number>('requestTimeout', 15000);

    let summary: CheckSummary | undefined;
    let checkedFileCount = 0;
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Checking remote includes',
        cancellable: true
      },
      async (progress, token) => {
        const uris = await this.collectCheckFiles();
        checkedFileCount = uris.length;
        let lastPercent = 0;
        summary = await this.checkDocuments(uris, {
          token,
          replaceAll: true,
          onProgress: (message, percent) => {
            const increment = Math.max(0, percent - lastPercent);
            lastPercent = percent;
            progress.report({ message, increment });
          }
        });
      }
    );

    if (!summary) {
      return;
    }
    if (summary.foldersWithConfig === 0) {
      void vscode.window.showErrorMessage(
        'No valid inspector.json configuration found; remote includes were not checked. ' +
        'See the Sphinx Remote Literal Include output channel.'
      );
      return;
    }
    if (checkedFileCount === 0) {
      void vscode.window.showInformationMessage(
        'No reStructuredText or Markdown files were found to check in the configured source directories.'
      );
      return;
    }

    const matched = summary.upToDate + summary.outdated + summary.invalid + summary.errors;
    const manual = summary.invalid + summary.errors;
    let message = `Checked ${matched} remote include(s): ${summary.upToDate} up to date, ` +
      `${summary.outdated} outdated, ${manual} needing manual attention.`;
    if (summary.skippedFolders.length) {
      message += ` Skipped folder(s) without a valid inspector.json: ${summary.skippedFolders.join(', ')}.`;
    }
    if (summary.cancelled) {
      message += ' Check cancelled; results are partial.';
    }
    void vscode.window.showInformationMessage(message);
    await this.showReport();
  }

  /**
   * Collects the files a workspace check should scan: per folder, the
   * configured `sourcePath` when set, else the Sphinx source tree
   * (directory containing a recognized `conf.py`, honouring its literal
   * `exclude_patterns`) when one is found, otherwise the whole folder.
   * The `excludes` setting adds patterns on top in all cases. Well-known
   * non-project directories (`.venv`, `node_modules`, caches) are always
   * skipped, and `files.exclude` is respected by not passing an explicit
   * exclude pattern to `findFiles`.
   */
  private async collectCheckFiles(): Promise<vscode.Uri[]> {
    const collected: vscode.Uri[] = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const configuration = vscode.workspace.getConfiguration('sphinxRemoteLiteralInclude', folder.uri);
      const rawExcludes = configuration.get<unknown>('excludes', []);
      const userExcludes = Array.isArray(rawExcludes)
        ? rawExcludes.filter((entry): entry is string => typeof entry === 'string')
        : [];
      const sourcePathSetting = configuration.get<string>('sourcePath', '') ?? '';
      const sphinxSource = sourcePathSetting.trim()
        ? await this.locateConfiguredSource(folder, sourcePathSetting)
        : await this.locateSphinxConf(folder);

      const baseUri = sphinxSource?.dirUri ?? folder.uri;
      const excludePatterns = [...(sphinxSource?.excludePatterns ?? []), ...userExcludes];
      const include = sphinxSource
        ? new vscode.RelativePattern(sphinxSource.dirUri, '**/*.{rst,md}')
        : '**/*.{rst,md}';
      const found = await vscode.workspace.findFiles(include);
      for (const uri of found) {
        if (vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== folder.uri.toString()) {
          continue;
        }
        const relativeToFolder = vscode.workspace
          .asRelativePath(uri, false)
          .replace(/\\/g, '/');
        if (isInExcludedDirectory(relativeToFolder)) {
          continue;
        }
        const relativeToBase = path
          .relative(baseUri.fsPath, uri.fsPath)
          .replace(/\\/g, '/');
        if (relativeToBase.startsWith('../')
          || isExcludedByConfPatterns(relativeToBase, excludePatterns)) {
          continue;
        }
        collected.push(uri);
      }
    }
    collected.sort((first, second) => first.toString().localeCompare(second.toString()));
    return collected;
  }

  /**
   * Uses the explicitly configured `sourcePath` instead of `conf.py`
   * detection. A `conf.py` in that directory still contributes its literal
   * `exclude_patterns`; a missing directory is logged and yields no files
   * for the folder rather than silently falling back to a wider scan.
   */
  private async locateConfiguredSource(
    folder: vscode.WorkspaceFolder,
    setting: string
  ): Promise<{ dirUri: vscode.Uri; excludePatterns: string[] }> {
    const resolved = resolveSourcePath(setting, folder.uri.fsPath);
    const dirUri = vscode.Uri.file(resolved);
    this.output.appendLine(
      `Using configured source directory ${resolved} (sphinxRemoteLiteralInclude.sourcePath) for remote include checks.`
    );
    try {
      await vscode.workspace.fs.stat(dirUri);
    } catch {
      this.output.appendLine(
        `Configured sphinxRemoteLiteralInclude.sourcePath ${resolved} does not exist; no files will be checked in ${folder.name}.`
      );
      return { dirUri, excludePatterns: [] };
    }
    let excludePatterns: string[] = [];
    try {
      const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(dirUri, 'conf.py'));
      excludePatterns = parseExcludePatterns(new TextDecoder().decode(bytes));
    } catch {
      // No conf.py in the configured directory: only the excludes setting applies.
    }
    return { dirUri, excludePatterns };
  }

  /**
   * Finds the folder's Sphinx `conf.py` by static content markers (the
   * file is read as text, never executed). Returns its directory — the
   * conventional Sphinx source directory — and literal exclude patterns.
   */
  private async locateSphinxConf(
    folder: vscode.WorkspaceFolder
  ): Promise<{ dirUri: vscode.Uri; excludePatterns: string[] } | undefined> {
    const candidateUris = await vscode.workspace.findFiles(
      new vscode.RelativePattern(folder.uri, '**/conf.py'),
      undefined,
      20
    );
    const candidates: ConfPyCandidate[] = [];
    for (const uri of candidateUris) {
      const relativeToFolder = vscode.workspace
        .asRelativePath(uri, false)
        .replace(/\\/g, '/');
      if (isInExcludedDirectory(relativeToFolder)) {
        continue;
      }
      try {
        const bytes = await vscode.workspace.fs.readFile(uri);
        if (bytes.byteLength > 1_000_000) {
          continue;
        }
        const depth = path.dirname(relativeToFolder) === '.'
          ? 0
          : path.dirname(relativeToFolder).split('/').length;
        candidates.push({ path: uri.fsPath, depth, text: new TextDecoder().decode(bytes) });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.output.appendLine(`Could not read ${uri.fsPath} while looking for a Sphinx conf.py: ${message}`);
      }
    }
    const chosen = chooseSphinxConf(candidates);
    if (!chosen) {
      return undefined;
    }
    const dirUri = vscode.Uri.file(path.dirname(chosen.path));
    this.output.appendLine(
      `Using Sphinx source directory ${dirUri.fsPath} (from ${chosen.path}) for remote include checks.`
    );
    return { dirUri, excludePatterns: parseExcludePatterns(chosen.text) };
  }

  async checkDocuments(
    uris: readonly vscode.Uri[],
    options: CheckOptions = {}
  ): Promise<CheckSummary> {
    const locatedByUri = new Map<string, LocatedRliStatus[]>();
    const skippedFolders = new Set<string>();
    const foldersWithConfig = new Set<string>();
    const skippedActiveUris: string[] = [];
    let cancelled = false;

    // Record config validity per folder even when no files are scanned, so
    // an empty result isn't misreported as a missing inspector.json.
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const loaded = await this.configService.getForFolder(folder);
      if (loaded.status !== 'loaded') {
        skippedFolders.add(folder.name);
        this.output.appendLine(
          `Skipping checks in ${folder.uri.fsPath}: no valid inspector.json configuration.`
        );
      } else {
        foldersWithConfig.add(folder.uri.toString());
      }
    }

    for (let index = 0; index < uris.length; index++) {
      if (options.token?.isCancellationRequested) {
        cancelled = true;
        break;
      }
      const uri = uris[index];
      const uriString = uri.toString();
      // Another check (e.g. checkOnOpen, often triggered by this very
      // loop's openTextDocument calls) is already classifying this file.
      if (this.activeCheckUris.has(uriString)) {
        skippedActiveUris.push(uriString);
        continue;
      }
      this.activeCheckUris.add(uriString);
      try {
        options.onProgress?.(
          vscode.workspace.asRelativePath(uri, false),
          uris.length ? Math.round(((index + 1) / uris.length) * 100) : 100
        );

        const folder = vscode.workspace.getWorkspaceFolder(uri);
        if (!folder) {
          continue;
        }
        const loaded = await this.configService.getForFolder(folder);
        if (loaded.status !== 'loaded') {
          continue;
        }

        const relativePath = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
        if (isIgnoredFile(relativePath, loaded.config.ignoredFiles)) {
          continue;
        }

        let document: vscode.TextDocument;
        try {
          document = await vscode.workspace.openTextDocument(uri);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.output.appendLine(`Could not open ${relativePath} to check remote includes: ${message}`);
          continue;
        }

        const includes = findIncludes(document);
        if (!includes.length) {
          locatedByUri.set(uriString, []);
          continue;
        }
        const statuses = await classifyIncludes(includes, loaded.config, this.cache);
        locatedByUri.set(
          uriString,
          includes.map((include, includeIndex) => ({
            uri: uriString,
            fileLabel: relativePath,
            include,
            status: statuses[includeIndex]
          }))
        );
      } finally {
        this.activeCheckUris.delete(uriString);
      }
    }
    if (uris.length === 0) {
      options.onProgress?.('', 100);
    }

    // Files skipped because another check was in flight keep their prior
    // results across a replace-all; the in-flight check overwrites them
    // with fresh entries when it lands.
    const preservedActive = options.replaceAll
      ? skippedActiveUris.flatMap(uriString => {
        const entries = this.results.get(uriString);
        return entries ? [[uriString, entries] as const] : [];
      })
      : [];
    if (options.replaceAll) {
      this.results.clear();
      this.diagnostics.clear();
    }
    for (const [uriString, entries] of locatedByUri) {
      this.results.set(uriString, entries);
      this.applyDiagnostics(uriString, entries);
    }
    for (const [uriString, entries] of preservedActive) {
      if (!locatedByUri.has(uriString)) {
        this.results.set(uriString, entries);
        this.applyDiagnostics(uriString, entries);
      }
    }
    this.lensEmitter.fire();

    const located = [...locatedByUri.values()].flat();
    const count = (kind: LocatedRliStatus['status']['kind']) =>
      located.filter(entry => entry.status.kind === kind).length;
    return {
      located,
      upToDate: count('up-to-date'),
      outdated: count('outdated'),
      invalid: count('invalid'),
      errors: count('error'),
      skippedFolders: [...skippedFolders],
      foldersWithConfig: foldersWithConfig.size,
      cancelled
    };
  }

  /**
   * Persists workspace-wide updates to files the user never opened, the
   * way Inspector writes files to disk. State is re-checked at save time
   * (not only snapshotted before the edit): a file the user opened while
   * the update/recheck was in flight, or edited after our edit landed
   * (its version no longer matches `expectedVersions`), is left alone in
   * its editor. Files dirty before the edit are likewise left unsaved,
   * and no editor is ever closed here.
   */
  private async saveUpdatedUnopenedFiles(
    uris: readonly vscode.Uri[],
    initiallyDirtyUris: ReadonlySet<string>,
    expectedVersions: ReadonlyMap<string, number>
  ): Promise<void> {
    for (const uri of uris) {
      const uriString = uri.toString();
      if (initiallyDirtyUris.has(uriString)) {
        continue;
      }
      const document = vscode.workspace.textDocuments.find(candidate =>
        candidate.uri.toString() === uriString
      );
      if (!document || document.version !== expectedVersions.get(uriString)) {
        continue;
      }
      const isOpenInTab = vscode.window.tabGroups.all.some(group =>
        group.tabs.some(tab => this.tabContainsUri(tab, uriString))
      );
      if (isOpenInTab) {
        continue;
      }

      try {
        if (!await document.save()) {
          this.output.appendLine(`Could not save updated remote include file ${document.uri.fsPath}.`);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.output.appendLine(`Could not save updated remote include ${document.uri.fsPath}: ${message}`);
      }
    }
  }

  private tabContainsUri(tab: vscode.Tab, uriString: string): boolean {
    const input = tab.input as {
      uri?: vscode.Uri;
      original?: vscode.Uri;
      modified?: vscode.Uri;
    } | undefined;
    return [input?.uri, input?.original, input?.modified]
      .some(uri => uri?.toString() === uriString);
  }

  /** Applies a single outdated or invalid RLI version update and rechecks its file. */
  async updateRli(
    uriString: string,
    versionRange: VersionRange,
    latestVersion: string
  ): Promise<void> {
    try {
      const uri = vscode.Uri.parse(uriString);
      const located = this.getStatus(uriString, versionRange.line);
      const status = located?.status;
      const expectedLatestVersion = status?.kind === 'outdated'
        ? status.latestVersion
        : status?.kind === 'invalid'
          ? status.source.latestVersion
          : undefined;
      if (!located || !status || (status.kind !== 'outdated' && status.kind !== 'invalid')
        || expectedLatestVersion !== latestVersion
        || status.versionRange.line !== versionRange.line
        || status.versionRange.startChar !== versionRange.startChar
        || status.versionRange.endChar !== versionRange.endChar) {
        void vscode.window.showErrorMessage(
          'This remote include is no longer marked outdated or invalid. Run "Check Remote Includes" again.'
        );
        return;
      }

      const document = await vscode.workspace.openTextDocument(uri);
      const lineText = versionRange.line < document.lineCount
        ? document.lineAt(versionRange.line).text
        : '';
      if (lineText.slice(versionRange.startChar, versionRange.endChar) !== status.match.version) {
        void vscode.window.showErrorMessage(
          'This remote include has changed since it was checked. Run "Check Remote Includes" again.'
        );
        return;
      }

      const edit = new vscode.WorkspaceEdit();
      edit.replace(
        uri,
        new vscode.Range(versionRange.line, versionRange.startChar, versionRange.line, versionRange.endChar),
        latestVersion
      );
      if (!await vscode.workspace.applyEdit(edit)) {
        void vscode.window.showErrorMessage('Failed to update the remote include; the document may have changed.');
        return;
      }
      await this.checkDocuments([uri]);
      this.refreshReportPanel();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(`Failed to update remote include: ${message}`);
    }
  }

  /** Applies all currently recorded outdated RLIs in one confirmed workspace edit. */
  async updateAllOutdated(): Promise<void> {
    try {
      const plan = buildWorkspaceUpdatePlan(this.allLocated());
      const count = plan.reduce((total, file) => total + file.replacements.length, 0);
      if (!count) {
        void vscode.window.showInformationMessage(
          'No checked outdated remote includes are available to update.'
        );
        return;
      }

      const choice = await vscode.window.showWarningMessage(
        `Update ${count} outdated remote include(s) across ${plan.length} file(s)?`,
        { modal: true },
        'Update'
      );
      if (choice !== 'Update') {
        return;
      }

      const initiallyDirtyUris = new Set(
        vscode.workspace.textDocuments
          .filter(document => document.isDirty)
          .map(document => document.uri.toString())
      );

      const edit = new vscode.WorkspaceEdit();
      const affectedUris: vscode.Uri[] = [];
      let skipped = 0;
      for (const file of plan) {
        const uri = vscode.Uri.parse(file.uri);
        const document = await vscode.workspace.openTextDocument(uri);
        let fileChanged = false;
        for (const replacement of file.replacements) {
          const located = this.getStatus(file.uri, replacement.range.line);
          const status = located?.status;
          if (!located || status?.kind !== 'outdated'
            || status.latestVersion !== replacement.latestVersion
            || status.versionRange.startChar !== replacement.range.startChar
            || status.versionRange.endChar !== replacement.range.endChar) {
            skipped++;
            continue;
          }
          const lineText = document.lineAt(replacement.range.line).text;
          if (lineText.slice(replacement.range.startChar, replacement.range.endChar) !== status.match.version) {
            skipped++;
            continue;
          }
          edit.replace(
            uri,
            new vscode.Range(
              replacement.range.line,
              replacement.range.startChar,
              replacement.range.line,
              replacement.range.endChar
            ),
            replacement.latestVersion
          );
          fileChanged = true;
        }
        if (fileChanged) {
          affectedUris.push(uri);
        }
      }

      if (!affectedUris.length) {
        void vscode.window.showWarningMessage(
          'The checked results changed before the update could be applied. Run "Check Remote Includes" again.'
        );
        return;
      }
      if (!await vscode.workspace.applyEdit(edit)) {
        void vscode.window.showErrorMessage('Failed to apply the workspace-wide remote include update.');
        return;
      }

      await this.checkDocuments(affectedUris);
      const expectedVersions = new Map<string, number>();
      for (const uri of affectedUris) {
        const document = vscode.workspace.textDocuments.find(candidate =>
          candidate.uri.toString() === uri.toString()
        );
        if (document) {
          expectedVersions.set(uri.toString(), document.version);
        }
      }
      await this.saveUpdatedUnopenedFiles(affectedUris, initiallyDirtyUris, expectedVersions);
      this.refreshReportPanel();
      const skippedMessage = skipped ? ` ${skipped} changed entry/entries were skipped.` : '';
      void vscode.window.showInformationMessage(
        `Updated outdated remote includes in ${affectedUris.length} file(s).${skippedMessage}`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(`Failed to update outdated remote includes: ${message}`);
    }
  }

  /** Opens the native diff between the old and latest selections for an invalid RLI. */
  async showDiff(uriString: string, line: number): Promise<void> {
    try {
      const located = this.getStatus(uriString, line);
      if (!located || located.status.kind !== 'invalid') {
        void vscode.window.showErrorMessage(
          'No invalid remote include is recorded at this location. Run "Check Remote Includes" first.'
        );
        return;
      }
      const { status, include } = located;
      const title = `${status.match.version}/${status.match.path} → ${status.source.latestVersion} ` +
        `— ${located.fileLabel}:${line + 1}`;
      await this.openRemoteDiff(
        status.oldSourceLines ?? status.oldLines,
        status.newSourceLines ?? status.newLines,
        status.oldLines,
        status.newLines,
        title,
        include.options.get('language')
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(`Failed to open remote include diff: ${message}`);
    }
  }

  /** Diffs the remote files referenced by the committed and current RLI directives. */
  async showRemoteDiffForRli(uriString: string, line: number): Promise<void> {
    try {
      const located = this.getStatus(uriString, line);
      const status = located?.status;
      if (!located || !status || status.kind !== 'up-to-date') {
        void vscode.window.showErrorMessage(
          'No up-to-date remote include is recorded at this location. Run "Check Remote Includes" first.'
        );
        return;
      }

      const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(uriString));
      const currentInclude = findIncludes(document).find(include => include.line === line);
      if (!currentInclude) {
        throw new Error('The remote include directive no longer exists at this location.');
      }
      const git = await this.getGitApi();
      if (!git) {
        throw new Error('The built-in Git extension is unavailable.');
      }
      const repository = git.getRepository(document.uri);
      if (!repository) {
        void vscode.window.showInformationMessage('This file is not in a Git repository.');
        return;
      }
      if (!repository.state.HEAD) {
        void vscode.window.showInformationMessage('This file has no committed version to compare with.');
        return;
      }

      const relativePath = path.relative(repository.rootUri.fsPath, document.uri.fsPath);
      if (relativePath === '..' || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
        throw new Error('The file is outside the Git repository root.');
      }
      const committedText = await repository.show('HEAD', relativePath.replace(/\\/g, '/'));
      const committedIncludes = parseIncludes(committedText);
      const currentMatch = matchRliSource(currentInclude.url, [status.source]);
      if (!currentMatch) {
        throw new Error('The current remote include no longer matches its checked source.');
      }
      const previousInclude = findPreviousInclude(
        currentInclude,
        committedIncludes,
        status.source,
        line
      );
      if (!previousInclude) {
        throw new Error('Could not find the matching remote include in the committed document.');
      }
      const oldSource = await this.cache.get(previousInclude.include.url);
      const newSource = await this.cache.get(currentInclude.url);
      if (oldSource === newSource) {
        void vscode.window.showInformationMessage('The remote files referenced by this RLI are identical.');
        return;
      }

      const oldLines = selectLines(oldSource, previousInclude.include.options);
      const newLines = selectLines(newSource, currentInclude.options);
      const language = currentInclude.options.get('language') ?? previousInclude.include.options.get('language');
      const title = `${previousInclude.version}/${previousInclude.path} → ` +
        `${currentMatch.version}/${currentMatch.path} ` +
        `— ${located.fileLabel}:${line + 1}`;
      await this.openRemoteDiff(
        splitSourceLines(oldSource),
        splitSourceLines(newSource),
        oldLines,
        newLines,
        title,
        language
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(`Failed to open remote include diff: ${message}`);
    }
  }

  private async openRemoteDiff(
    oldSourceLines: DisplayLine[],
    newSourceLines: DisplayLine[],
    oldLines: DisplayLine[],
    newLines: DisplayLine[],
    title: string,
    language: string | undefined
  ): Promise<void> {
    const oldUri = this.diffContentProvider.createDocument(oldSourceLines.map(sourceLine => sourceLine.text).join('\n'));
    const newUri = this.diffContentProvider.createDocument(newSourceLines.map(sourceLine => sourceLine.text).join('\n'));
    let oldDocument = await vscode.workspace.openTextDocument(oldUri);
    let newDocument = await vscode.workspace.openTextDocument(newUri);
    if (language) {
      const languageId = toVscodeLanguageId(language);
      oldDocument = await vscode.languages.setTextDocumentLanguage(oldDocument, languageId);
      newDocument = await vscode.languages.setTextDocumentLanguage(newDocument, languageId);
    }
    const viewColumn = await outputEditorGroup.getColumn();
    await vscode.commands.executeCommand(
      'vscode.diff', oldDocument.uri, newDocument.uri, title, { preview: true, viewColumn }
    );
    this.diffHighlights.set(oldDocument.uri.toString(), this.diffLineRanges(oldLines, oldDocument));
    this.diffHighlights.set(newDocument.uri.toString(), this.diffLineRanges(newLines, newDocument));
    this.applyDiffHighlights();
  }

  private async getGitApi(): Promise<GitApi | undefined> {
    const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');
    if (!extension) {
      return undefined;
    }
    this.gitApiPromise ??= Promise.resolve(extension.activate()).then(active => active.getAPI(1));
    return this.gitApiPromise;
  }

  private async getCommittedTextWithLocalChanges(document: vscode.TextDocument): Promise<string | undefined> {
    try {
      const git = await this.getGitApi();
      const repository = git?.getRepository(document.uri);
      if (!repository || !repository.state.HEAD) {
        return undefined;
      }

      const fileKey = document.uri.toString();
      const isUntracked = repository.state.untrackedChanges.some(change => change.uri.toString() === fileKey);
      if (isUntracked) {
        return undefined;
      }
      const hasGitChanges = [
        ...repository.state.indexChanges,
        ...repository.state.workingTreeChanges
      ].some(change => change.uri.toString() === fileKey);
      if (!document.isDirty && !hasGitChanges) {
        return undefined;
      }

      const relativePath = path.relative(repository.rootUri.fsPath, document.uri.fsPath);
      if (relativePath === '..' || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
        throw new Error('The file is outside the Git repository root.');
      }
      const committedText = await repository.show('HEAD', relativePath.replace(/\\/g, '/'));
      return normalizeLineEndings(committedText) !== normalizeLineEndings(document.getText())
        ? committedText
        : undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`Could not check local changes for ${document.uri.fsPath}: ${message}`);
      return undefined;
    }
  }

  private diffLineRanges(lines: readonly DisplayLine[], document: vscode.TextDocument): vscode.Range[] {
    return lines
      .map(sourceLine => sourceLine.sourceLine - 1)
      .filter(line => line >= 0 && line < document.lineCount)
      .map(line => new vscode.Range(line, 0, line, 0));
  }

  private applyDiffHighlights(): void {
    for (const editor of vscode.window.visibleTextEditors) {
      const ranges = this.diffHighlights.get(editor.document.uri.toString());
      if (ranges) {
        editor.setDecorations(this.diffHighlightType, ranges);
      }
    }
  }

  /** Drops stale statuses/diagnostics for a folder after its inspector.json changed. */
  handleConfigReload(folder: vscode.WorkspaceFolder): void {
    let cleared = false;
    for (const uriString of [...this.results.keys()]) {
      const uri = vscode.Uri.parse(uriString);
      if (vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() === folder.uri.toString()) {
        this.results.delete(uriString);
        this.diagnostics.delete(uri);
        cleared = true;
      }
    }
    if (cleared) {
      this.lensEmitter.fire();
      this.refreshReportPanel();
    }
  }

  /**
   * Checks documents that were already open when the extension activated.
   * The onDidOpenTextDocument listener never fires for those, so without
   * this sweep checkOnOpen would miss every restored document.
   */
  async checkAlreadyOpenDocuments(): Promise<void> {
    await Promise.all(
      vscode.workspace.textDocuments.map(document => this.checkOnOpen(document))
    );
  }

  private async checkOnOpen(document: vscode.TextDocument): Promise<void> {
    if (document.uri.scheme !== 'file'
      || (document.languageId !== 'restructuredtext' && document.languageId !== 'markdown')) {
      return;
    }
    const uriString = document.uri.toString();
    if (this.results.has(uriString)
      || this.checkingOnOpen.has(uriString)
      || this.activeCheckUris.has(uriString)) {
      return;
    }
    const enabled = vscode.workspace
      .getConfiguration('sphinxRemoteLiteralInclude', document.uri)
      .get<boolean>('checkOnOpen', false);
    if (!enabled) {
      return;
    }
    this.checkingOnOpen.add(uriString);
    try {
      await this.checkDocuments([document.uri]);
      this.refreshReportPanel();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`Automatic remote include check failed for ${document.uri.fsPath}: ${message}`);
    } finally {
      this.checkingOnOpen.delete(uriString);
    }
  }

  private getStatus(uriString: string, line: number): LocatedRliStatus | undefined {
    return this.results.get(uriString)?.find(entry => entry.include.line === line);
  }

  private allLocated(): LocatedRliStatus[] {
    return [...this.results.values()].flat();
  }

  private clearUri(
    uri: vscode.Uri,
    preserveInvalid = false,
    document?: vscode.TextDocument
  ): void {
    if (preserveInvalid) {
      const currentIncludes = document ? findIncludes(document) : undefined;
      const usedLines = new Set<number>();
      const preserved = (this.results.get(uri.toString()) ?? [])
        .filter(entry => entry.status.kind === 'invalid' || entry.status.kind === 'up-to-date')
        .flatMap(entry => {
          if (!currentIncludes) {
            return [entry];
          }
          // One-to-one remap by identical URL + options. An entry whose
          // directive was itself edited has no match and is dropped rather
          // than kept with a stale line/range (it needs a recheck).
          const currentInclude = currentIncludes.find(include =>
            !usedLines.has(include.line)
            && include.url === entry.include.url
            && [...include.options].every(([key, value]) => entry.include.options.get(key) === value)
            && include.options.size === entry.include.options.size
          );
          if (!currentInclude) {
            return [];
          }
          usedLines.add(currentInclude.line);
          const status = entry.status;
          if (!('match' in status)) {
            return [entry];
          }
          return [{
            ...entry,
            include: currentInclude,
            status: {
              ...status,
              versionRange: {
                line: currentInclude.line,
                startChar: currentInclude.urlStartChar + status.match.versionStartInUrl,
                endChar: currentInclude.urlStartChar + status.match.versionEndInUrl
              }
            }
          }];
        });
      if (preserved.length) {
        this.results.set(uri.toString(), preserved);
        this.applyDiagnostics(uri.toString(), preserved);
      } else {
        this.results.delete(uri.toString());
        this.diagnostics.delete(uri);
      }
    } else {
      this.results.delete(uri.toString());
      this.diagnostics.delete(uri);
    }
    this.lensEmitter.fire();
    this.refreshReportPanel();
  }

  private applyDiagnostics(uriString: string, entries: readonly LocatedRliStatus[]): void {
    const uri = vscode.Uri.parse(uriString);
    const diagnostics: vscode.Diagnostic[] = [];
    for (const entry of entries) {
      const range = entryRange(entry);
      const vscodeRange = new vscode.Range(range.line, range.startChar, range.line, range.endChar);
      const { status } = entry;
      switch (status.kind) {
        case 'outdated': {
          const diagnostic = new vscode.Diagnostic(
            vscodeRange,
            `Remote include outdated: ${status.match.version} can be updated to ${status.latestVersion} (selected lines unchanged).`,
            vscode.DiagnosticSeverity.Information
          );
          diagnostic.source = 'Sphinx Remote Literal Include';
          diagnostics.push(diagnostic);
          break;
        }
        case 'invalid': {
          const diagnostic = new vscode.Diagnostic(
            vscodeRange,
            `Remote include invalid at ${status.source.latestVersion}: selected lines differ from ${status.match.version}; manual review needed.`,
            vscode.DiagnosticSeverity.Warning
          );
          diagnostic.source = 'Sphinx Remote Literal Include';
          diagnostics.push(diagnostic);
          break;
        }
        case 'error': {
          const diagnostic = new vscode.Diagnostic(
            vscodeRange,
            `Remote include check failed: ${status.message}`,
            vscode.DiagnosticSeverity.Warning
          );
          diagnostic.source = 'Sphinx Remote Literal Include';
          diagnostics.push(diagnostic);
          break;
        }
        default:
          break;
      }
    }
    this.diagnostics.set(uri, diagnostics);
  }

  private async showReport(): Promise<void> {
    try {
      const viewColumn = await outputEditorGroup.getColumn();
      if (!this.reportPanel) {
        const panel = vscode.window.createWebviewPanel(
          'sphinxRemoteLiteralInclude.report',
          'RLI Inspector Report',
          viewColumn,
          { enableScripts: true }
        );
        this.reportPanel = panel;
        panel.onDidDispose(() => {
          if (this.reportPanel === panel) {
            this.reportPanel = undefined;
          }
        });
        panel.webview.onDidReceiveMessage((message: ReportMessage) => {
          void this.handleReportMessage(message);
        });
      }
      this.reportPanel.webview.html = renderReport(buildReport(await this.getReportEntries()));
      this.reportPanel.reveal(viewColumn);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`Could not open RLI Inspector Report: ${message}`);
      void vscode.window.showErrorMessage(`Failed to open RLI Inspector Report: ${message}`);
    }
  }

  private async getReportEntries(): Promise<LocatedRliStatus[]> {
    const entries = this.allLocated().map(entry => ({ ...entry, locallyUpdated: false }));
    const byUri = new Map<string, number[]>();
    for (let index = 0; index < entries.length; index++) {
      if (entries[index].status.kind !== 'up-to-date') {
        continue;
      }
      const indices = byUri.get(entries[index].uri) ?? [];
      indices.push(index);
      byUri.set(entries[index].uri, indices);
    }

    for (const [uriString, indices] of byUri) {
      try {
        const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(uriString));
        const committedText = await this.getCommittedTextWithLocalChanges(document);
        if (committedText === undefined) {
          continue;
        }
        const committedIncludes = parseIncludes(committedText);
        const currentIncludes = findIncludes(document);
        for (const index of indices) {
          const entry = entries[index];
          if (entry.status.kind !== 'up-to-date') {
            continue;
          }
          const currentInclude = currentIncludes.find(include => include.line === entry.include.line);
          if (!currentInclude) {
            continue;
          }
          const currentMatch = matchRliSource(currentInclude.url, [entry.status.source]);
          const previousInclude = findPreviousInclude(
            currentInclude,
            committedIncludes,
            entry.status.source,
            currentInclude.line
          );
          if (!currentMatch || !previousInclude) {
            continue;
          }
          entries[index] = {
            ...entry,
            include: currentInclude,
            status: {
              ...entry.status,
              match: currentMatch,
              versionRange: {
                line: currentInclude.line,
                startChar: currentInclude.urlStartChar + currentMatch.versionStartInUrl,
                endChar: currentInclude.urlStartChar + currentMatch.versionEndInUrl
              }
            },
            locallyUpdated: previousInclude.include.url !== currentInclude.url
              || !sameOptions(previousInclude.include.options, currentInclude.options)
          };
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.output.appendLine(`Could not prepare updated RLI report entries for ${uriString}: ${message}`);
      }
    }
    return entries;
  }

  private async refreshReportPanel(): Promise<void> {
    const panel = this.reportPanel;
    if (!panel) {
      return;
    }
    try {
      panel.webview.html = renderReport(buildReport(await this.getReportEntries()));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`Could not refresh RLI Inspector Report: ${message}`);
    }
  }

  private async handleReportMessage(message: ReportMessage): Promise<void> {
    if (message.type === 'updateAll') {
      await this.updateAllOutdated();
      return;
    }
    if (!message.uri || message.line === undefined) {
      return;
    }
    if (message.type === 'diff') {
      await this.showDiff(message.uri, message.line);
      return;
    }
    if (message.type === 'remoteDiff') {
      await this.showRemoteDiffForRli(message.uri, message.line);
      return;
    }
    try {
      const uri = vscode.Uri.parse(message.uri);
      const document = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(document, {
        preview: false,
        viewColumn: vscode.ViewColumn.One
      });
      const line = Math.min(message.line, Math.max(0, document.lineCount - 1));
      const startChar = message.startChar ?? 0;
      const endChar = message.endChar ?? startChar;
      const range = new vscode.Range(line, startChar, line, endChar);
      editor.selection = new vscode.Selection(range.start, range.end);
      editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`Could not open report location ${message.uri}: ${text}`);
    }
  }

  dispose(): void {
    this.reportPanel?.dispose();
    this.reportPanel = undefined;
    this.diffHighlightType.dispose();
    this.diffHighlights.clear();
    for (const disposable of this.disposables.splice(0)) {
      disposable.dispose();
    }
  }
}
