// Copyright (c) FIRST and other WPILib contributors.
// Open Source Software; you can modify and/or share it under the terms of
// the WPILib BSD license file in the root directory of this project.

export type TextFetcher = (url: string, timeoutMs: number) => Promise<string>;

export async function fetchRemoteText(url: string, timeoutMs: number): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': 'vscode-sphinx-remote-literalinclude' },
      signal: controller.signal
    });
    if (!response.ok) {
      throw new Error(`Request failed: ${response.status} ${response.statusText}`);
    }
    return await response.text();
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`Request timed out after ${timeoutMs} ms.`, { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Memoizes remote file texts by URL (port of Inspector's `RemoteCache`),
 * including in-flight requests. Unlike Inspector, a failed fetch is
 * evicted rather than cached as an empty string, so callers can
 * distinguish "not found" from an empty remote file and can retry.
 */
export class RemoteCache {
  timeoutMs: number;

  private readonly cache = new Map<string, Promise<string>>();

  constructor(
    private readonly fetcher: TextFetcher = fetchRemoteText,
    timeoutMs = 15000
  ) {
    this.timeoutMs = timeoutMs;
  }

  get(url: string): Promise<string> {
    const cached = this.cache.get(url);
    if (cached) {
      return cached;
    }
    const pending = this.fetcher(url, this.timeoutMs);
    this.cache.set(url, pending);
    pending.catch(() => {
      if (this.cache.get(url) === pending) {
        this.cache.delete(url);
      }
    });
    return pending;
  }

  clear(url?: string): void {
    if (url === undefined) {
      this.cache.clear();
    } else {
      this.cache.delete(url);
    }
  }

  get size(): number {
    return this.cache.size;
  }
}
