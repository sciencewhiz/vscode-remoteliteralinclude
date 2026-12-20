// Copyright (c) FIRST and other WPILib contributors.
// Open Source Software; you can modify and/or share it under the terms of
// the WPILib BSD license file in the root directory of this project.

import * as vscode from 'vscode';
import { VersionRange } from './checker';
import { DiffContentProvider } from './diffContentProvider';
import { InspectorConfigService } from './inspectorConfigService';
import { findIncludes } from './parser';
import { buildPanelTitle, renderPreview } from './preview';
import { outputEditorGroup } from './outputEditorGroup';
import { RemoteCache } from './remoteCache';
import { selectLines, splitSourceLines } from './selection';
import { StatusService } from './statusService';

export function activate(context: vscode.ExtensionContext): void {
  const selector: vscode.DocumentSelector = [
    { language: 'restructuredtext' },
    { language: 'markdown' }
  ];
  const output = vscode.window.createOutputChannel('Sphinx Remote Literal Include');
  const cache = new RemoteCache(
    undefined,
    vscode.workspace.getConfiguration('sphinxRemoteLiteralInclude').get<number>('requestTimeout', 15000)
  );
  const configService = new InspectorConfigService(output);
  const diffContentProvider = new DiffContentProvider();
  const statusService = new StatusService(output, cache, configService, diffContentProvider);
  configService.onDidReload = folder => statusService.handleConfigReload(folder);

  context.subscriptions.push(
    output,
    configService,
    diffContentProvider,
    vscode.workspace.registerTextDocumentContentProvider(DiffContentProvider.scheme, diffContentProvider),
    statusService,
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('sphinxRemoteLiteralInclude.requestTimeout')) {
        cache.timeoutMs =
          vscode.workspace.getConfiguration('sphinxRemoteLiteralInclude').get<number>('requestTimeout', 15000);
      }
    }),
    vscode.languages.registerCodeLensProvider(selector, statusService),
    vscode.languages.registerCodeActionsProvider(selector, statusService, {
      providedCodeActionKinds: [vscode.CodeActionKind.QuickFix]
    }),
    vscode.commands.registerCommand(
      'sphinxRemoteLiteralInclude.preview',
      async (documentUri?: string | vscode.Uri, directiveLine?: number) => {
        await previewInclude(documentUri, directiveLine, cache);
      }
    ),
    vscode.commands.registerCommand(
      'sphinxRemoteLiteralInclude.check',
      async () => {
        await statusService.checkCommand();
      }
    ),
    vscode.commands.registerCommand(
      'sphinxRemoteLiteralInclude.updateRli',
      async (...args: unknown[]) => {
        const [uriString, versionRange, latestVersion] = args as [string, VersionRange, string];
        await statusService.updateRli(uriString, versionRange, latestVersion);
      }
    ),
    vscode.commands.registerCommand(
      'sphinxRemoteLiteralInclude.updateAllOutdated',
      async () => {
        await statusService.updateAllOutdated();
      }
    ),
    vscode.commands.registerCommand(
      'sphinxRemoteLiteralInclude.showRliDiff',
      async (...args: unknown[]) => {
        const [uriString, line] = args as [string, number];
        await statusService.showDiff(uriString, line);
      }
    ),
    vscode.commands.registerCommand(
      'sphinxRemoteLiteralInclude.showRliRemoteDiff',
      async (...args: unknown[]) => {
        const [uriString, line] = args as [string, number];
        await statusService.showRemoteDiffForRli(uriString, line);
      }
    ),
    vscode.commands.registerCommand(
      'sphinxRemoteLiteralInclude.addIgnoredFile',
      async (documentUri?: string | vscode.Uri) => {
        if (!documentUri) {
          documentUri = vscode.window.activeTextEditor?.document.uri;
        }
        if (!documentUri) {
          void vscode.window.showErrorMessage('Open a file before adding it to inspector.json ignoredFiles.');
          return;
        }
        try {
          const result = await configService.addIgnoredFile(
            typeof documentUri === 'string' ? vscode.Uri.parse(documentUri) : documentUri
          );
          if (result) {
            void vscode.window.showInformationMessage(
              `Added ${result.relativePath} to ignoredFiles in ${result.configPath}.`
            );
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          void vscode.window.showErrorMessage(`Could not add file to inspector.json: ${message}`);
        }
      }
    )
  );

  // Load inspector.json per folder so misconfiguration is logged up front;
  // preview works regardless of whether a config was found.
  void configService.preload();
  // Documents restored/opened before activation never fire
  // onDidOpenTextDocument, so sweep them for checkOnOpen explicitly.
  void statusService.checkAlreadyOpenDocuments();
}

export function deactivate(): void {}

async function previewInclude(
  documentUri: string | vscode.Uri | undefined,
  directiveLine: number | undefined,
  cache: RemoteCache
): Promise<void> {
  try {
    const document = documentUri
      ? await vscode.workspace.openTextDocument(
          typeof documentUri === 'string' ? vscode.Uri.parse(documentUri) : documentUri
        )
      : vscode.window.activeTextEditor?.document;

    if (!document) {
      throw new Error('Open a reStructuredText or Markdown document and place the cursor near a remote include.');
    }

    const requestedLine = directiveLine ?? vscode.window.activeTextEditor?.selection.active.line ?? 0;
    const includes = findIncludes(document);
    const include = includes.find(candidate => candidate.line === requestedLine)
      ?? [...includes].reverse().find(candidate => candidate.line <= requestedLine)
      ?? includes[0];

    if (!include) {
      throw new Error('No .. rli:: or .. remoteliteralinclude:: directive was found in this document.');
    }

    const url = new URL(include.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('Remote includes must use an HTTP or HTTPS URL.');
    }

    cache.timeoutMs =
      vscode.workspace.getConfiguration('sphinxRemoteLiteralInclude').get<number>('requestTimeout', 15000);
    const source = await cache.get(url.toString());
    const selectedLines = selectLines(source, include.options);
    const allLines = splitSourceLines(source);
    const html = renderPreview(include.url, allLines, selectedLines, include.options);
    const panelTitle = buildPanelTitle(url);
    const viewColumn = await outputEditorGroup.getColumn();

    const panel = vscode.window.createWebviewPanel(
      'sphinxRemoteLiteralInclude.preview',
      panelTitle,
      viewColumn,
      { enableScripts: true }
    );
    panel.webview.html = html;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    void vscode.window.showErrorMessage(`Remote literalinclude preview failed: ${message}`);
  }
}
