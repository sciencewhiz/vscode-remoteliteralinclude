// Copyright (c) FIRST and other WPILib contributors.
// Open Source Software; you can modify and/or share it under the terms of
// the WPILib BSD license file in the root directory of this project.

import * as path from 'path';
import * as vscode from 'vscode';
import {
  addIgnoredFileToConfigJson,
  InspectorConfig,
  parseInspectorConfigJson,
  resolveConfigPath
} from './inspectorConfig';
import { isInExcludedDirectory } from './sphinxProject';

export type LoadedInspectorConfig =
  | { status: 'loaded'; config: InspectorConfig; path: string; folderUri: vscode.Uri }
  | { status: 'none'; folderUri: vscode.Uri }
  | { status: 'error'; message: string; path?: string; folderUri: vscode.Uri };

/**
 * Discovers, loads, validates, and watches `inspector.json` per workspace
 * folder. Preview works without a config; only status classification
 * (later phases) needs the `loaded` state. Problems are logged to the
 * output channel once per load rather than shown as popups.
 */
export class InspectorConfigService implements vscode.Disposable {
  /** Invoked after a watcher/config-change reload, for future phases to clear stale state. */
  onDidReload?: (folder: vscode.WorkspaceFolder) => void;

  private readonly cache = new Map<string, Promise<LoadedInspectorConfig>>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly output: vscode.OutputChannel) {
    const watcher = vscode.workspace.createFileSystemWatcher('**/inspector.json');
    this.disposables.push(
      watcher,
      watcher.onDidChange(() => this.reloadAll()),
      watcher.onDidCreate(() => this.reloadAll()),
      watcher.onDidDelete(() => this.reloadAll()),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('sphinxRemoteLiteralInclude.inspectorConfigPath')) {
          this.reloadAll();
        }
      })
    );
  }

  /** Loads (or returns the cached) config for every workspace folder. */
  async preload(): Promise<void> {
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      await this.getForFolder(folder);
    }
  }

  async getForUri(uri: vscode.Uri): Promise<LoadedInspectorConfig> {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder) {
      return { status: 'none', folderUri: uri };
    }
    return this.getForFolder(folder);
  }

  getForFolder(folder: vscode.WorkspaceFolder): Promise<LoadedInspectorConfig> {
    const key = folder.uri.toString();
    let pending = this.cache.get(key);
    if (!pending) {
      pending = this.load(folder);
      this.cache.set(key, pending);
    }
    return pending;
  }

  async addIgnoredFile(uri: vscode.Uri): Promise<{ relativePath: string; configPath: string } | undefined> {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder) {
      throw new Error('The file is not inside a workspace folder.');
    }
    const loaded = await this.getForFolder(folder);
    if (loaded.status !== 'loaded') {
      throw new Error(
        loaded.status === 'none'
          ? 'No inspector.json configuration was found.'
          : `Invalid inspector.json configuration: ${loaded.message}`
      );
    }

    const relativePath = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
    const configUri = vscode.Uri.file(loaded.path);
    const bytes = await vscode.workspace.fs.readFile(configUri);
    const text = new TextDecoder().decode(bytes);
    const updated = addIgnoredFileToConfigJson(text, relativePath);
    if (updated !== text) {
      await vscode.workspace.fs.writeFile(configUri, new TextEncoder().encode(updated));
      await this.reload(folder);
    }
    return { relativePath, configPath: loaded.path };
  }

  async reload(folder: vscode.WorkspaceFolder): Promise<void> {
    this.cache.delete(folder.uri.toString());
    await this.getForFolder(folder);
    this.onDidReload?.(folder);
  }

  private reloadAll(): void {
    this.cache.clear();
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      void this.getForFolder(folder).then(() => this.onDidReload?.(folder));
    }
  }

  private async load(folder: vscode.WorkspaceFolder): Promise<LoadedInspectorConfig> {
    const folderUri = folder.uri;
    try {
      const setting = vscode.workspace
        .getConfiguration('sphinxRemoteLiteralInclude', folderUri)
        .get<string>('inspectorConfigPath', '') ?? '';
      const canonicalUri = vscode.Uri.joinPath(folderUri, '.github', 'workflows', 'inspector.json');
      const canonicalExists = await this.exists(canonicalUri);

      let discoveredPaths: string[] = [];
      if (!setting.trim() && !canonicalExists) {
        // Scope the search to this folder (a global search would leak other
        // folders' configs, and its relative-path filter breaks across
        // drives on Windows). Respect the user's files.exclude, then drop
        // well-known non-project directories ourselves.
        const found = await vscode.workspace.findFiles(
          new vscode.RelativePattern(folderUri, '**/inspector.json'),
          undefined,
          50
        );
        discoveredPaths = found
          .map(uri => uri.fsPath)
          .filter(fsPath => {
            const relative = path.relative(folderUri.fsPath, fsPath).replace(/\\/g, '/');
            return !path.isAbsolute(relative)
              && relative !== '..'
              && !relative.startsWith('../')
              && !isInExcludedDirectory(relative);
          });
      }

      const resolution = resolveConfigPath({
        setting,
        workspaceFolder: folderUri.fsPath,
        canonicalPath: canonicalUri.fsPath,
        canonicalExists,
        discoveredPaths
      });

      if (resolution.kind === 'none') {
        this.output.appendLine(`No inspector.json found under ${folderUri.fsPath}; RLI status checking is unavailable.`);
        return { status: 'none', folderUri };
      }
      if (resolution.kind === 'error') {
        this.output.appendLine(`inspector.json: ${resolution.message}`);
        return { status: 'error', message: resolution.message, folderUri };
      }

      const configUri = vscode.Uri.file(resolution.path);
      const bytes = await vscode.workspace.fs.readFile(configUri);
      const text = new TextDecoder().decode(bytes);
      const { config, warnings } = parseInspectorConfigJson(text);
      for (const warning of warnings) {
        this.output.appendLine(`inspector.json (${resolution.path}): ${warning}`);
      }
      this.output.appendLine(`Loaded inspector.json from ${resolution.path}.`);
      return { status: 'loaded', config, path: resolution.path, folderUri };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`Failed to load inspector.json for ${folderUri.fsPath}: ${message}`);
      return { status: 'error', message, folderUri };
    }
  }

  private async exists(uri: vscode.Uri): Promise<boolean> {
    try {
      await vscode.workspace.fs.stat(uri);
      return true;
    } catch {
      return false;
    }
  }

  dispose(): void {
    for (const disposable of this.disposables.splice(0)) {
      disposable.dispose();
    }
  }
}
