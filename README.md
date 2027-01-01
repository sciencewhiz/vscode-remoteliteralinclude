# Sphinx Remote Literal Include for VS Code

Adds a **Preview remote include** CodeLens above Sphinx `.. rli:: URL` and `.. remoteliteralinclude:: URL` directives in reStructuredText and Markdown files. The preview fetches the remote source and displays its lines with source line numbers; `:emphasize-lines:` entries are highlighted.

The extension also reads the same `inspector.json` configuration used by the Inspector GitHub Action (which keeps remote includes pinned to current upstream versions in CI), so editor and CI configuration stay in sync, and can check your remote includes against it from the editor. Remote files are cached for the session, so repeated previews and checks of the same URL do not re-fetch.

## Usage

Open a `.rst` or `.md` file containing a remote include and select **Preview remote include** above the directive. You can also run **Sphinx Remote Literal Include: Preview Remote Include** from the Command Palette while the cursor is on or below a directive.

A dedicated editor group is created to the right when needed; remote include previews, version-check diffs, and the Inspector Report reuse that group.

The preview honors the common selection options `:lines:`, `:start-at:`, `:start-after:`, `:end-at:`, `:end-before:`, `:lineno-start:`, `:lineno-match:`, `:dedent:`, and `:tab-width:`. It uses the HTTP(S) URL directly, as the Sphinx extension does. Unsupported presentation options (such as `:pyobject:` and `:diff:`) are not evaluated by this editor preview.

## Checking remote includes

Run **Sphinx Remote Literal Include: Check Remote Includes** to scan `.rst` and `.md` files against `inspector.json`. When a Sphinx `conf.py` is found in the workspace folder, the scan is scoped to its directory (the Sphinx source directory) and honours its literal `exclude_patterns`; otherwise the whole workspace folder is scanned. Either way, virtual environments and other non-project directories (`.venv`, `venv`, `node_modules`, caches) and files listed in `ignoredFiles` are skipped. `conf.py` is read as text only — it is never executed.

To override this scoping, set `sphinxRemoteLiteralInclude.sourcePath` to a specific source directory (relative to the workspace folder, `${workspaceFolder}`-prefixed, or absolute; a `conf.py` there still contributes its `exclude_patterns`), and/or `sphinxRemoteLiteralInclude.excludes` to add glob patterns relative to the source directory — for example `"excludes": ["docs/drafts/**", "_build"]`. Both settings are resource-scoped. Checking is on-demand; set `sphinxRemoteLiteralInclude.checkOnOpen` to also check each document when it is opened. A progress notification with a cancel button is shown for workspace checks. Remote includes whose URLs do not match any configured source are left alone (preview still works for them).

Each versioned remote include is classified by comparing the selected lines at its current version with the same selection at `latestVersion`:

| Status | Meaning | Editor surface |
| --- | --- | --- |
| Up to date | Already at `latestVersion` (no fetch needed) | `✓ Up to date`; **View remote diff** appears when the document differs locally from `HEAD` |
| Outdated | Selected lines are identical at the new version, so only the version in the URL needs to change | Information diagnostic with an **Update to `<latestVersion>`** QuickFix, plus an actionable CodeLens |
| Invalid | Selected lines differ at the new version and need manual review | Warning diagnostic; CodeLens opens a diff of the old and new selections |
| Error | The remote file or selection could not be read (for example, a 404) | Warning diagnostic |

Results also appear in the **RLI Inspector Report** panel, grouped as Up To Date (files that are entirely up to date), Updated (locally changed RLI directives that now point to an up-to-date remote version), Outdated, Invalid, and Errors, sorted by file and line. Select an entry to open its directive in the main editor group; Updated entries have a remote **view diff** action, and invalid entries have a version-comparison **view diff** action.

Invalid remote-version diff views compare the old and latest upstream selections. For an up-to-date RLI, **View remote diff** compares the remote file referenced by its committed directive (`HEAD`) with the remote file referenced by the current directive, including unsaved edits; it requires the built-in Git extension and a committed document. Diff views use read-only generated documents, so you cannot edit them and closing a diff does not prompt to save.

Applying the update QuickFix (or the outdated CodeLens) replaces only the version segment of the URL in that one directive and then rechecks the file. Editing a checked file preserves up-to-date and invalid results so remote-version diff previews remain available. Changing `inspector.json` invalidates prior results until the next check.

## Inspector configuration

If your project uses Inspector, keep using its `inspector.json` — no separate editor configuration is needed. The file identifies which remote includes are versioned, what the current version should be, and which files to skip:

```json
{
  "sources": [
    {
      "baseUrl": "https://raw.githubusercontent.com/wpilibsuite/allwpilib/",
      "versionScheme": "v\\d{4}\\.\\d\\.\\d(?:-(?:alpha|beta)-\\d)?|[0-9a-f]{40}",
      "latestVersion": "v2027.0.0-alpha-8"
    }
  ],
  "ignoredFiles": [
    "source/docs/software/advanced-gradlerio/code-formatting.rst"
  ]
}
```

- `sources[].baseUrl` — URL prefix shared by the includes from one upstream repository.
- `sources[].versionScheme` — regular expression matching the version segment that follows `baseUrl` in the URL (for example a release tag or a full commit SHA).
- `sources[].latestVersion` — the version those includes should be updated to.
- `ignoredFiles` — workspace-relative path prefixes of files to exclude.

This matches the format consumed by Inspector's `EnvSet`/`RliSet` configuration, using the same files that drive the CI action (for example, `.github/workflows/inspector.json` in frc-docs).

### Discovery and overrides

For each workspace folder, the extension resolves `inspector.json` in this order:

1. The `sphinxRemoteLiteralInclude.inspectorConfigPath` setting, when set.
2. `.github/workflows/inspector.json` in the workspace folder.
3. The only `**/inspector.json` file under the workspace folder. If several match, the extension does not guess; set the override to choose one.

The override may be an absolute path, `${workspaceFolder}`-prefixed, or relative to the workspace folder. For example, in `.vscode/settings.json`:

```jsonc
{
  "sphinxRemoteLiteralInclude.inspectorConfigPath": "${workspaceFolder}/.github/workflows/inspector.json"
}
```

The setting is resource-scoped, so each folder in a multi-root workspace can use its own configuration file. Changes to `inspector.json` are picked up automatically. Discovery or validation problems (missing override file, invalid JSON, an invalid `versionScheme`) are reported in the **Sphinx Remote Literal Include** output channel.

No `inspector.json` is required to preview remote includes — preview works with any HTTP(S) URL. Without a valid configuration, version-aware features are unavailable.

## Settings

- `sphinxRemoteLiteralInclude.requestTimeout` — timeout in milliseconds for fetching a remote include (default `15000`).
- `sphinxRemoteLiteralInclude.inspectorConfigPath` — path to `inspector.json`; empty (the default) auto-discovers the file as described above.
- `sphinxRemoteLiteralInclude.checkOnOpen` — automatically check remote includes when a document is opened (default `false`); this uses `inspector.json` and may fetch remote files.
- `sphinxRemoteLiteralInclude.sourcePath` — Sphinx source directory to scan during workspace checks; empty (the default) auto-detects it from `conf.py` as described above.
- `sphinxRemoteLiteralInclude.excludes` — additional glob patterns, relative to the source directory, for files to skip during workspace checks (default `[]`).

## Development

Run `npm install`, then `npm run compile`. Press F5 in this folder to launch the Extension Development Host.

Run `npm test` to compile and run the unit tests, and `npm run lint` to lint.

To build an installable VS Code package, run `npm run package`. This creates a `.vsix` file in the project root.
