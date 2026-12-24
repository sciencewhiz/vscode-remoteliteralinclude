// Copyright (c) FIRST and other WPILib contributors.
// Open Source Software; you can modify and/or share it under the terms of
// the WPILib BSD license file in the root directory of this project.

export interface RemoteInclude {
  /** Zero-based line of the directive in the document. */
  line: number;
  indent: number;
  url: string;
  /** Character offset of `url` within the directive line. */
  urlStartChar: number;
  /** Character offset one past `url` within the directive line. */
  urlEndChar: number;
  /** Zero-based line one past the last option line of the directive. */
  optionsEndLine: number;
  options: Map<string, string | undefined>;
}

/** Minimal structural subset of `vscode.TextDocument` needed to parse. */
export interface TextDocumentLike {
  lineCount: number;
  lineAt(line: number): { text: string };
}

export function findIncludes(document: TextDocumentLike): RemoteInclude[] {
  const includes: RemoteInclude[] = [];
  const directivePattern = /^(\s*)\.\.\s+(?:rli|remoteliteralinclude)::\s*(\S+)\s*$/;

  for (let line = 0; line < document.lineCount; line++) {
    const text = document.lineAt(line).text;
    const match = directivePattern.exec(text);
    if (!match) {
      continue;
    }

    const indent = match[1].length;
    const url = match[2];
    const urlStartChar = text.indexOf(url, text.indexOf('::') + 2);
    const options = new Map<string, string | undefined>();
    let optionsEndLine = line + 1;
    for (let optionLine = line + 1; optionLine < document.lineCount; optionLine++) {
      const optionText = document.lineAt(optionLine).text;
      if (optionText.trim() === '') {
        continue;
      }

      const indentation = /^\s*/.exec(optionText)?.[0].length ?? 0;
      if (indentation <= indent) {
        break;
      }

      optionsEndLine = optionLine + 1;
      const optionMatch = /^\s*:([\w-]+):(?:\s*(.*))?$/.exec(optionText);
      if (optionMatch) {
        options.set(optionMatch[1], optionMatch[2]?.trim());
      }
    }

    includes.push({ line, indent, url, urlStartChar, urlEndChar: urlStartChar + url.length, optionsEndLine, options });
  }

  return includes;
}
