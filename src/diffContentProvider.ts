// Copyright (c) FIRST and other WPILib contributors.
// Open Source Software; you can modify and/or share it under the terms of
// the WPILib BSD license file in the root directory of this project.

import * as vscode from 'vscode';

export class DiffContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  static readonly scheme = 'sphinx-remote-literalinclude-diff';

  private readonly documents = new Map<string, string>();
  private readonly pendingDeletions = new Map<string, ReturnType<typeof setTimeout>>();
  private nextId = 0;
  private readonly disposables: vscode.Disposable[];

  constructor() {
    this.disposables = [
      vscode.workspace.onDidCloseTextDocument(document => {
        if (document.uri.scheme === DiffContentProvider.scheme) {
          this.scheduleDeletion(document.uri.toString());
        }
      }),
      vscode.workspace.onDidOpenTextDocument(document => {
        if (document.uri.scheme === DiffContentProvider.scheme) {
          this.cancelDeletion(document.uri.toString());
        }
      }),
    ];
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

  // Deletion is deferred because setTextDocumentLanguage fires
  // onDidCloseTextDocument immediately followed by onDidOpenTextDocument
  // for the same document; deleting on the close event would evict the
  // content out from under a diff that is only changing language. A real
  // close has no following open, so the timer fires and frees the content.
  private scheduleDeletion(uriString: string): void {
    if (this.pendingDeletions.has(uriString)) {
      return;
    }
    const timer = setTimeout(() => {
      this.pendingDeletions.delete(uriString);
      this.documents.delete(uriString);
    }, 0);
    this.pendingDeletions.set(uriString, timer);
  }

  private cancelDeletion(uriString: string): void {
    const timer = this.pendingDeletions.get(uriString);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.pendingDeletions.delete(uriString);
    }
  }

  dispose(): void {
    for (const disposable of this.disposables.splice(0)) {
      disposable.dispose();
    }
    for (const timer of this.pendingDeletions.values()) {
      clearTimeout(timer);
    }
    this.pendingDeletions.clear();
    this.documents.clear();
  }
}
