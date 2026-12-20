// Copyright (c) FIRST and other WPILib contributors.
// Open Source Software; you can modify and/or share it under the terms of
// the WPILib BSD license file in the root directory of this project.

import * as vscode from 'vscode';

export class DiffContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  static readonly scheme = 'sphinx-remote-literalinclude-diff';

  private readonly documents = new Map<string, string>();
  private nextId = 0;
  private readonly closeListener: vscode.Disposable;

  constructor() {
    this.closeListener = vscode.workspace.onDidCloseTextDocument(document => {
      if (document.uri.scheme === DiffContentProvider.scheme) {
        this.documents.delete(document.uri.toString());
      }
    });
  }

  createDocument(content: string): vscode.Uri {
    const uri = vscode.Uri.from({
      scheme: DiffContentProvider.scheme,
      path: `/${this.nextId++}.txt`
    });
    this.documents.set(uri.toString(), content);
    return uri;
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    const content = this.documents.get(uri.toString());
    if (content === undefined) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return content;
  }

  dispose(): void {
    this.closeListener.dispose();
    this.documents.clear();
  }
}
