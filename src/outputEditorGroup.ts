// Copyright (c) FIRST and other WPILib contributors.
// Open Source Software; you can modify and/or share it under the terms of
// the WPILib BSD license file in the root directory of this project.

import * as vscode from 'vscode';

class OutputEditorGroup {
  private column: vscode.ViewColumn | undefined;
  private creatingColumn: Promise<vscode.ViewColumn> | undefined;

  async getColumn(): Promise<vscode.ViewColumn> {
    if (this.column !== undefined &&
      vscode.window.tabGroups.all.some(group => group.viewColumn === this.column)) {
      return this.column;
    }

    if (!this.creatingColumn) {
      this.creatingColumn = this.createColumn();
    }

    try {
      this.column = await this.creatingColumn;
      return this.column;
    } finally {
      this.creatingColumn = undefined;
    }
  }

  private async createColumn(): Promise<vscode.ViewColumn> {
    const existingColumns = new Set(vscode.window.tabGroups.all.map(group => group.viewColumn));
    await vscode.commands.executeCommand('workbench.action.newGroupRight');

    const column = vscode.window.tabGroups.activeTabGroup.viewColumn;
    if (existingColumns.has(column)) {
      throw new Error('Could not create a dedicated editor group for remote include previews and diffs.');
    }
    return column;
  }
}

export const outputEditorGroup = new OutputEditorGroup();
