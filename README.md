# context-checkpoint

English | [简体中文](README.zh-CN.md)

![Codex Checkpoint](assets/readme/banner.png)

Save a local checkpoint before Codex compacts a conversation. After compaction, restore your saved goal, constraints, and next step once in the same thread.

By default, the plugin records transcript deltas locally without extra model calls. Automatic summaries are optional and may use model quota.

## Install

Requires Codex with plugins and command hooks, Git, and Node.js 18+.

```sh
codex plugin marketplace add wcf778/codex-checkpoint
codex plugin add context-checkpoint@context-checkpoint
codex plugin list --marketplace context-checkpoint
```

Look for `installed, enabled`. Restart Codex, review and trust the [four hooks](plugins/context-checkpoint/hooks/hooks.json), then start a new thread.

For a local setup, replace the repository name in the first command with a local checkout path, or download [context-checkpoint-0.7.3.zip](https://github.com/wcf778/codex-checkpoint/releases/download/v0.7.3/context-checkpoint-0.7.3.zip) (with [SHA256SUMS](https://github.com/wcf778/codex-checkpoint/releases/download/v0.7.3/SHA256SUMS)) and extract it. Keep the local directory in place.

Update and uninstall:
* **Update (GitHub)**: Run `codex plugin marketplace upgrade context-checkpoint`, reinstall with `codex plugin add context-checkpoint@context-checkpoint`, and re-verify hook trust.
* **Uninstall**: Run `codex plugin remove context-checkpoint@context-checkpoint` and `codex plugin marketplace remove context-checkpoint`. Removing the plugin does not delete saved checkpoint data.

## First checkpoint

Follow these steps in **one thread**:

1. Send a normal message, then run `/compact` once to create the first checkpoint.
2. Save a handoff note with [`$context-checkpoint`](plugins/context-checkpoint/skills/context-checkpoint/SKILL.md):

```text
$context-checkpoint Save my progress. Keep the public API unchanged.
The result in outputs/run.log is -0.00420. Windows is unverified.
The next step is npm test. Save this note without running tests.
```

3. Once saved, **run `/compact` before sending another message**. A new normal message invalidates the pending manual note.
4. Ask Codex to repeat the path, signed value, unverified platform, and next step (without running them) and check the result.

## How it works

![Save a checkpoint, verify its source, and restore once](assets/readme/restore.png)

* `PreCompact` captures unseen transcript bytes (or records a reference in scoped mode) and resets the cursor if the transcript source changes.
* `PostCompact` commits the generation after native compaction; a matching root `SessionStart` can finish an interrupted commit.
* `SessionStart(compact)` checks workspace and thread match before delivering a pending note once; `UserPromptSubmit` provides fallback and handles eligible subtask restores in default mode.
* Successful local delivery marks the note consumed so it does not repeat on later turns. Restarting Codex or switching threads does not automatically carry over an old manual note.

## CLI commands

Run commands from the target workspace to inspect state or update a handoff note:

```sh
runner="/absolute/path/to/plugins/context-checkpoint/hooks/context-checkpoint.cjs"
node "$runner" --help
node "$runner" doctor
node "$runner" sessions --storage
node "$runner" status --thread-id "<selector>"
node "$runner" show-context --thread-id "<selector>"
```

| Command | Purpose |
|---|---|
| `sessions --storage` / `--discover` | Inspect local storage size or find thread identities for a workspace |
| `status` / `history` | Check cursor state, gaps, restore eligibility, and retained generations |
| `show` / `show --generation 1` | Read the current report or a specific generation |
| `show-context` | Preview text prepared for the host |
| `refresh --schema` / `refresh` | Inspect note schema, write JSON from stdin, and read back to verify |
| `init --root .` | Preview automatic summaries for this project. Append `--apply` to create the user configuration. Existing files are never overwritten. |
| `doctor` | Check Node, hook manifest, configuration, Codex path and SQLite support |
| `prune --thread-id ID --keep 12` | Preview older entries eligible for removal, keeping 12 generations and uncovered raw deltas |
| `gc` / `gc --orphan-workspace FULL_ID` | List missing workspaces or preview deleting all checkpoints for one |

Cleanup defaults to preview. Confirm drives are mounted and data is disposable before appending `--apply` to a targeted command.

## Automatic summaries and optional components

### Scoped automatic summaries (optional, billable)

Run `node "$runner" init --root .` in the target directory. Repeat `--root` to add more projects. Review the preview before adding `--apply` to enable future model calls. If a configuration exists, edit `$CODEX_HOME/context-checkpoint.json` (usually `~/.codex/context-checkpoint.json`) and run `doctor`.

```json
{
  "mode": "astra",
  "roots": ["/absolute/path/to/project"],
  "every": 3,
  "strategy": "fixed",
  "model": "gpt-6.3-astra",
  "timeoutMs": 90000,
  "fallback": "local"
}
```

* Root conversations under the listed directories attempt a summary on compactions **1, 4, 7, …**; a fresh manual note takes precedence.
* `model` (alias `summaryModel`) defaults to `gpt-6.3-astra`. Both implicit and explicit selections use low reasoning effort and [the same instructions](plugins/context-checkpoint/hooks/summary.txt). Configuration tests also cover `gpt-6.2-sol`. IDs must start with an ASCII letter or digit and contain 1–64 ASCII letters, digits or `._:-`. Syntax checks cannot confirm model access.
* `timeoutMs` accepts integers from 1 to 150000 and defaults to 90000. Adaptive mode and the `record` and `events` commands require `node:sqlite`.
* `fallback: "local"` keeps local references outside the selected roots. Adaptive mode prioritizes explicit corrections and constraints. Other discussion can still trigger a later age-based refresh.

### Storage and privacy

* Default hooks only touch local files and Git, with no model calls or network requests. Data lives under `PLUGIN_DATA/workspaces/<id>/context-checkpoint` or `$CODEX_HOME/plugin-data/context-checkpoint/workspaces/<id>` (override with `CONTEXT_CHECKPOINT_DATA_DIR`).
* Default retention keeps the newest 50 generations and older uncovered data; deltas over 64 MiB record a gap (configurable via `CONTEXT_CHECKPOINT_RETENTION_GENERATIONS` and `CONTEXT_CHECKPOINT_MAX_DELTA_BYTES`).
* Enabling automatic summaries or the [Context Mode adapter](plugins/context-checkpoint/integrations/context-mode) passes relevant data to configured models or search tools. Treat restored notes as historical context and verify live files and permissions before acting.

## Footprint and benchmarks

| Setup | Extra disk | Median prompt hook |
|---|---:|---:|
| Codex alone | 0 B | — |
| Checkpoint v0.7.1 | 144 KiB | 74.76 ms |
| Checkpoint v0.7.2 | 176 KiB | 64.00 ms |
| Checkpoint v0.7.3 | 176 KiB | 64.33 ms |
| Context Mode 2.2.20 | 6.89 MiB | 65.06 ms |
| v0.7.3 with adapter dependencies | 33.54 MiB | 63.82 ms |

On one Mac, we rotated the slim releases and Context Mode through one warm-up and 21 timed prompts each in an idle Git project with no pending recovery or automatic summaries. Times include Node startup and exclude model responses and MCP startup. Disk usage counts allocated plugin files. A separate probe counted two `git rev-parse` calls per prompt in v0.7.1 and zero in v0.7.2 and v0.7.3. [Samples](bench/footprint-0.7.3.json) · [Script](scripts/footprint.py)

![Synthetic tests reduced transcript bytes by 79.27%, summary input bytes by 54.67% and repeat log reads by 50%](assets/readme/bytes.png)

Each row compares bytes processed against its own baseline and does not measure end-to-end task token savings. See [`bench/benchmark.cjs`](plugins/context-checkpoint/bench/benchmark.cjs).

## Repository layout

```text
.agents/plugins/marketplace.json   Marketplace manifest
assets/readme/                    README images
plugins/context-checkpoint/
├── .codex-plugin/plugin.json     Plugin manifest
├── hooks/                        Capture, validation and restore
├── skills/context-checkpoint/    Manual summaries
├── integrations/context-mode/    Optional log search adapter
└── bench/                        Byte and summary quality tests
scripts/footprint.py              Footprint and timing script
```

[MIT license](LICENSE) · [Report a security issue](SECURITY.md) · [Open an issue](https://github.com/wcf778/codex-checkpoint/issues/new)
