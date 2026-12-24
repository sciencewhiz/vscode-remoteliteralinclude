// Copyright (c) FIRST and other WPILib contributors.
// Open Source Software; you can modify and/or share it under the terms of
// the WPILib BSD license file in the root directory of this project.

export interface DisplayLine {
  text: string;
  sourceLine: number;
}

export function selectLines(
  source: string,
  options: Map<string, string | undefined>
): DisplayLine[] {
  let lines = splitSourceLines(source);
  const tabWidth = parseOptionalInteger(options.get('tab-width'));
  if (tabWidth !== undefined && tabWidth > 0) {
    lines = lines.map(line => ({ ...line, text: line.text.replace(/\t/g, ' '.repeat(tabWidth)) }));
  }

  const startAt = options.get('start-at');
  const startAfter = options.get('start-after');
  if (startAt !== undefined || startAfter !== undefined) {
    const pattern = startAt ?? startAfter!;
    const foundAt = lines.findIndex(line => line.text.includes(pattern));
    if (foundAt < 0) {
      return [];
    }
    lines = lines.slice(startAt !== undefined ? foundAt : foundAt + 1);
  }

  const endAt = options.get('end-at');
  const endBefore = options.get('end-before');
  if (endAt !== undefined || endBefore !== undefined) {
    const pattern = endAt ?? endBefore!;
    const foundAt = lines.findIndex(line => line.text.includes(pattern));
    if (foundAt < 0) {
      return [];
    }
    lines = lines.slice(0, foundAt + (endAt !== undefined ? 1 : 0));
  }

  const linesOption = options.get('lines');
  if (linesOption) {
    const indexes = parseLineSpec(linesOption, lines.length, true);
    lines = indexes.map(index => {
      return lines[index - 1];
    });
  }

  if (options.has('dedent')) {
    const dedent = parseOptionalInteger(options.get('dedent'));
    const nonEmptyIndentations = lines
      .filter(line => line.text.trim())
      .map(line => line.text.match(/^ */)?.[0].length ?? 0);
    // Sphinx: a bare :dedent: strips the common leading indentation;
    // an explicit integer strips exactly that many characters (0 = no-op).
    const indentation = dedent
      ?? (nonEmptyIndentations.length > 0 ? Math.min(...nonEmptyIndentations) : 0);
    if (indentation > 0) {
      lines = lines.map(line => ({ ...line, text: line.text.slice(indentation) }));
    }
  }

  return lines;
}

export function splitSourceLines(source: string): DisplayLine[] {
  if (source.length === 0) {
    return [];
  }
  const rawLines = source.split(/\r\n|\n|\r/);
  if (/(?:\r\n|\n|\r)$/.test(source)) {
    rawLines.pop();
  }
  return rawLines.map((text, index) => ({ text, sourceLine: index + 1 }));
}

/** Joins selected lines back to text for old/new comparison in the checker. */
export function selectedText(lines: DisplayLine[]): string {
  return lines.map(line => line.text).join('\n');
}

export function parseLineSpec(spec: string, maximum?: number, ignoreOutOfRange = false): number[] {
  const result: number[] = [];
  for (const part of spec.split(',')) {
    const token = part.trim();
    const range = /^(\d+)\s*-\s*(\d*)$/.exec(token);
    if (range) {
      const start = Number(range[1]);
      const requestedEnd = range[2] ? Number(range[2]) : (maximum ?? Number.MAX_SAFE_INTEGER);
      if (start < 1 || (range[2] && requestedEnd < start)) {
        throw new Error(`Invalid line range: ${token}`);
      }
      if (maximum !== undefined && start > maximum && !ignoreOutOfRange) {
        throw new Error(`Line number ${start} is out of range (1-${maximum}).`);
      }
      if (maximum !== undefined && start > maximum) {
        continue;
      }
      const end = maximum === undefined ? requestedEnd : Math.min(requestedEnd, maximum);
      for (let line = start; line <= end && (maximum === undefined || line <= maximum); line++) {
        result.push(line);
      }
      continue;
    }

    const line = Number(token);
    if (!Number.isInteger(line) || line < 1) {
      throw new Error(`Invalid line selection: ${token}`);
    }
    if (maximum !== undefined && line > maximum) {
      if (ignoreOutOfRange) {
        continue;
      }
      throw new Error(`Line number ${line} is out of range (1-${maximum}).`);
    }
    result.push(line);
  }
  return result;
}

export function parseOptionalInteger(value: string | undefined): number | undefined {
  if (value === undefined || value === '') {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) {
    throw new Error(`Expected an integer option value, got: ${value}`);
  }
  return parsed;
}
