![Codex Checkpoint · Keep your place across compaction](assets/readme/banner.png)

**Pick up a long Codex task after compaction with the exact file path, the decisions that still hold, and the next command to run.**

[![CI](https://github.com/wcf778/codex-checkpoint/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/wcf778/codex-checkpoint/actions/workflows/ci.yml) [![Release](https://img.shields.io/github/v/release/wcf778/codex-checkpoint?color=367b80)](https://github.com/wcf778/codex-checkpoint/releases/latest) [![GitHub stars](https://img.shields.io/github/stars/wcf778/codex-checkpoint?style=flat&color=927ebd)](https://github.com/wcf778/codex-checkpoint/stargazers) [![License](https://img.shields.io/badge/license-MIT-5b83ac)](LICENSE)

[简体中文](README.zh-CN.md) · [Download the slim plugin](https://github.com/wcf778/codex-checkpoint/releases/download/v0.7.1/context-checkpoint-0.7.1.zip) · [Release notes](https://github.com/wcf778/codex-checkpoint/releases/tag/v0.7.1)

> **Local by default.** The plugin records what changed while Codex handles compaction. Save a task note explicitly for one-time recovery. Automatic summaries are optional and can use your model quota.

**Contents** · [Why](#why) · [Footprint](#footprint) · [Install](#install) · [Try it](#try-it) · [Use cases](#use-cases) · [Benchmarks](#benchmarks) · [How it works](#how-it-works) · [Tools](#tools) · [Security and privacy](#security-and-privacy) · [Automatic summaries](#automatic-summaries) · [Context Mode](#context-mode) · [License](#license) · [Community](#community)

## Why

A test finished on Linux. Windows is still unverified. Your next step is to reproduce the failure with one specific input. After compaction, the distinction between *finished* and *verified* matters more than the last thousand lines of output.

- **Keep a local record.** The default hooks capture new transcript bytes and track each compaction by workspace and thread.
- **Choose what comes back.** Save the goal, constraints, decisions, failed attempts, evidence and next steps in a bounded [task note](plugins/context-checkpoint/schemas/semantic-checkpoint.schema.json).
- **Skip stale notes.** The plugin checks the workspace, thread, file identity and sampled transcript boundaries before delivery. A successful local delivery consumes the pending restore.
- **Inspect the handoff.** Preview the text Codex would receive, inspect prior generations and measure storage from the [CLI](#tools).

## Footprint

Start with native Codex if its summary is enough. Add Checkpoint for inspectable history and one-time restores. Choose [Context Mode](https://github.com/mksglu/context-mode) for broader tool-output handling. The optional adapter connects Checkpoint to its search tools.

| Setup | Extra disk | Prompt hook¹ | What runs |
|---|---:|---:|---|
| Codex alone | 0 B | — | No additional plugin |
| **Checkpoint 0.7.1 slim** | **144 KiB** | 115.8 ms | Local lifecycle hooks |
| Context Mode 2.2.20 | 6.89 MiB | 97.9 ms | Its own hooks and MCP server |
| Checkpoint slim + adapter dependencies | 33.51 MiB | 117.8 ms | Same Checkpoint hooks, MCP on demand |

¹ Median wall time of a single `UserPromptSubmit` command, including Node startup. The dash means there is no plugin command to time. Native Codex itself uses resources. These figures exclude model responses and MCP server startup. Both Checkpoint rows use the same hook. The timing difference between them reflects run-to-run variability.

<details>
<summary><b>Measurement method, samples and package sizes</b></summary>

On macOS with Codex CLI 0.177.4 and Node 26.13.1, each setup used a separate temporary home. We measured allocated files in the installed plugin directory before the first prompt, excluding Codex, marketplace snapshots, caches outside that directory and user history. The Context Mode arm uses its pinned npm distribution as a local Codex plugin. The adapter arm includes npm dependencies, with no second set of global hooks.

After one warm-up per plugin we rotated the order for 11 direct hook invocations in the same Git fixture. The test covers a single event, with no model request. The plugins perform different work. [Raw measurements](bench/footprint-0.7.1.json) · [Harness](scripts/footprint.py)

The slim plugin contains 98,791 file bytes. Its allocated space was 144 KiB versus 332 KiB for the 0.6.0 source install on this Mac. The source install includes development files. To reproduce from the repository root on macOS with Python 3, Node 24.15+, Git and Codex on PATH, choose a fresh build directory.

```sh
npm --prefix plugins/context-checkpoint ci --ignore-scripts
npm --prefix plugins/context-checkpoint/integrations/context-mode ci --ignore-scripts
npm --prefix plugins/context-checkpoint run package -- work/footprint
python3 scripts/footprint.py plugins/context-checkpoint/work/footprint
```

</details>

## Install

Use Codex with command hooks and plugin support, plus Node.js 18 or later on PATH. The commands below were checked with Codex CLI 0.177.4. Git is needed for the GitHub install. Choose **one** marketplace source.

### Slim ZIP

Download [context-checkpoint-0.7.1.zip](https://github.com/wcf778/codex-checkpoint/releases/download/v0.7.1/context-checkpoint-0.7.1.zip) and [SHA256SUMS](https://github.com/wcf778/codex-checkpoint/releases/download/v0.7.1/SHA256SUMS) into the same directory. On macOS or Linux, run these commands there and keep the extracted folder in place.

```sh
shasum -a 256 -c SHA256SUMS &&
unzip context-checkpoint-0.7.1.zip &&
codex plugin marketplace add "$PWD/context-checkpoint-0.7.1" &&
codex plugin add context-checkpoint@context-checkpoint
```

<details>
<summary><b>Windows PowerShell</b></summary>

Compare the SHA-256 with the downloaded checksum before extracting.

```powershell
$hash = (Get-FileHash .\context-checkpoint-0.7.1.zip -Algorithm SHA256).Hash
if ($hash -ne ((Get-Content .\SHA256SUMS -Raw) -split '\s+')[0]) { throw "SHA-256 mismatch" }
Expand-Archive .\context-checkpoint-0.7.1.zip -DestinationPath .
codex plugin marketplace add (Resolve-Path .\context-checkpoint-0.7.1).Path
codex plugin add context-checkpoint@context-checkpoint
```

</details>

<details>
<summary><b>GitHub installation · tracks main</b></summary>

```sh
codex plugin marketplace add wcf778/codex-checkpoint
codex plugin add context-checkpoint@context-checkpoint
```

</details>

Restart Codex, review the four [hook commands](plugins/context-checkpoint/hooks/hooks.json) when prompted and open a new task. Check for `installed, enabled` with `codex plugin list --marketplace context-checkpoint`. Recheck hook trust after an update.

<details>
<summary><b>Update, switch sources or uninstall</b></summary>

For a **GitHub** installation, refresh the marketplace and reinstall the plugin.

```sh
codex plugin marketplace upgrade context-checkpoint
codex plugin add context-checkpoint@context-checkpoint
```

For a **local ZIP**, remove the old registration with the commands below and register the new extracted directory. The same removal steps uninstall either version.

```sh
codex plugin remove context-checkpoint@context-checkpoint
codex plugin marketplace remove context-checkpoint
```

Uninstalling is separate from deleting saved task data. Inspect storage first with [`sessions --storage`](#tools).

</details>

## Try it

1. Open a disposable Codex task. With the default settings, send a normal prompt and run `/compact` once to create a completed checkpoint. The [Astra profile](#automatic-summaries) also accepts a manual seed before the first compaction.
2. Paste this example into the **same thread**. The path and result are fictional.

```text
$context-checkpoint Save this handoff for TASK817.
Keep the public API unchanged. The example result in outputs/run.log
is -0.00420. Windows is unverified. Next run npm test.
Show the saved note. Do not run the tests yet.
```

3. After the save succeeds, run `/compact` **before another ordinary prompt**. A new prompt invalidates the pending manual handoff.
4. Ask Codex to repeat the path, signed value, unverified platform and next command without running it. Check the fields against the example. A correct answer alone cannot tell you which context source supplied it.

<details>
<summary><b>Check the receipt or troubleshoot an empty restore</b></summary>

Use [`status`](#tools) to inspect `manual_pending`, `semantic_generation`, `restore_reason` and `recovery_state`. A manual seed becomes eligible only after compaction. `show-context` previews text even when delivery is ineligible. An empty semantic checkpoint is normal in default mode. If the skill is missing, invoke it explicitly in a new session and confirm the hooks are trusted.

</details>

## Use cases

| Situation | What to use | What to check |
|---|---|---|
| A long refactor spans several compactions | Default hooks and `history` | Which generation captured the change |
| Hand off a failing test | `$context-checkpoint` | Exact command, failure and next action |
| Work on several branches or threads | `sessions --discover` and `--thread-id` | The intended workspace and thread |
| Recheck a large local log | [Context Mode adapter](#context-mode) | Version, path, file hash and original line |
| Refresh notes only in selected projects | [Astra profile](#automatic-summaries) | Allowed roots, model access and cadence |

## Benchmarks

![Transcript bytes fell 79.27%, sidecar input 54.67% and repeat log reads 50%.](assets/readme/bytes.png)

The [six-generation fixture](plugins/context-checkpoint/bench/benchmark.cjs) grows one transcript by five appends. A second test masks explicit binary envelopes and folds oversized exact duplicates in a temporary sidecar view. It checks that the original SHA-256 stays unchanged.

| Fixture | Baseline | Plugin | Fewer bytes |
|---|---:|---:|---:|
| Full reread vs. new transcript ranges | 1,015,521 B | 210,506 B | **79.27%** |
| Raw deltas vs. sidecar view | 179,274 B | 81,263 B | **54.67%** |
| Repeat log lookup, 0.7.0 vs. 0.7.1 | 2,097,234 B | 1,048,617 B | **50.00%** |

The third row measures source bytes requested by a repeated [adapter lookup](plugins/context-checkpoint/integrations/context-mode/reproduce.test.mjs). A separate explicit read verifies the file again. All three tests use synthetic data. They do not establish token savings, lower cost, faster model responses or fewer compactions.

<details>
<summary><b>How much task state survived? Historical host test</b></summary>

In a [three-fixture comparison](https://github.com/wcf778/codex-checkpoint/blob/v0.4.2/README.md) on plugin 0.4.0 and Codex 0.150.0-alpha.8, native compaction retained 24/25 items and 13/14 exact literals. Adding prewritten notes retained 25/25 and 14/14. Both retained 6/6 constraint and negative-knowledge fields. Each arm ran once per fixture. This measured delivery of known notes on an older host. It says little about the quality of newly generated summaries.

</details>

<details>
<summary><b>Reproduce the tests and build the slim marketplace</b></summary>

From a fresh source checkout, run the following with Node.js and Git. The build uses a new output directory.

```sh
cd plugins/context-checkpoint
npm ci --ignore-scripts
npm run check
npm run package -- work/marketplace
```

[CI](.github/workflows/ci.yml) exercises both the source and packaged hooks. `npm run benchmark:semantic` is a separate **live model** probe that may incur charges.

</details>

## How it works

![Save the checkpoint, verify its source, deliver the note once.](assets/readme/restore.png)

1. `PreCompact` saves unseen bytes or records a reference in scoped mode. A replaced transcript resets the cursor.
2. Codex performs native compaction. `PostCompact` commits the generation. A matching root `SessionStart` can finish an interrupted commit.
3. `SessionStart(compact)` checks the pending note. `UserPromptSubmit` provides a fallback and handles eligible subtask restores in default mode.
4. Successful local output records delivery. A local write failure leaves a retry pending. A source mismatch retires the note. A receipt confirms hook output, not that the model acted on it.

## Tools

Run the CLI **from the target workspace**. Point `runner` at the installed plugin or a source checkout. For the slim package the file is inside `context-checkpoint-0.7.1/plugins/context-checkpoint/hooks/`.

```sh
runner="/absolute/path/to/plugins/context-checkpoint/hooks/context-checkpoint.cjs"
node "$runner" sessions --storage
thread="replace-with-selector"
node "$runner" status --thread-id "$thread"
node "$runner" show-context --thread-id "$thread"
```

| Command | Purpose |
|---|---|
| `sessions --storage` / `sessions --discover` | Measure local state or find alternate identities for the same workspace. |
| `status` / `history` | Inspect the cursor, gaps, restore eligibility and retained generations. |
| `show` / `show --generation 1` | Read a retained report, including generation 0 when listed as registered. |
| `show-context` | Preview the note prepared for the host. |
| `refresh --schema` / `refresh` | Inspect the format, then save JSON from stdin and verify it by reading it back. |
| `record --schema` / `record` / `events` | Inspect, write and list structured events in experimental adaptive mode. |

Use the `selector` from `sessions`. `refresh` accepts `CODEX_THREAD_ID` or a matching explicit ID. Notes require a goal and at least one next action. The [validator](plugins/context-checkpoint/hooks/contract.cjs) caps the goal at 200 characters, each item at 512 and the combined unique content at 2,000.

## Security and privacy

- Default hooks use local files and Git. They do not start a model or send network requests. Raw deltas can include sensitive text.
- Data lives under `PLUGIN_DATA/workspaces/<id>/context-checkpoint` or `$CODEX_HOME/plugin-data/context-checkpoint/workspaces/<id>`. The latter also serves scoped mode. The usual Codex home is `~/.codex`. If a shell lacks `PLUGIN_DATA`, select the correct thread store with `CONTEXT_CHECKPOINT_DATA_DIR` for that command.
- Default retention covers the newest 50 generations and older uncovered data. A delta over 64 MiB creates a recorded gap. Later ranges resume, but automatic sidecar coverage waits for a manual baseline. The controls are `CONTEXT_CHECKPOINT_RETENTION_GENERATIONS` and `CONTEXT_CHECKPOINT_MAX_DELTA_BYTES`.
- The optional modes below can send chat text or derived transcript data to the configured model. Treat restored notes as unreviewed history. Check live permissions and source files before acting.

## Automatic summaries

**Optional and potentially billable.** Pick one approach. Native compaction continues if a summary fails.

### Scoped GPT-6.3 Astra

Create `$CODEX_HOME/context-checkpoint.json` using your own absolute project paths. Only root conversations under those directories qualify.

```json
{
  "mode": "astra",
  "roots": ["/absolute/path/to/project"],
  "every": 3,
  "strategy": "fixed"
}
```

With `every` set to 3, the plugin attempts a low-effort `gpt-6.3-astra` call on compactions **1, 4, 7, …** per thread when there is enough evidence. A fresh manual note takes precedence. The call has a 90-second timeout and uses up to 24 KiB of recent whole chat messages plus an eligible prior note. Raw tool calls and attachments are excluded. Text pasted into chat can still reach the model.

The plugin retains 12 compaction references plus the initial registration when present. It leaves prior raw files intact. Removing the profile returns to global mechanical capture. Disable the plugin to stop capture.

<details>
<summary><b>Experimental adaptive strategy · Node.js 24.15+</b></summary>

Set `"strategy": "adaptive"` in the same file. Use `record` to save material changes against the active thread. The [local policy](plugins/context-checkpoint/hooks/policy.cjs) considers corrections, version changes, validation and the age of pending information. [Events](plugins/context-checkpoint/schemas/event.schema.json) live in SQLite. A verified event requires an evidence field. The model must explicitly record changes. Switch back to `fixed` to resume the predictable cadence.

**Why fixed remains the default for automatic summaries.** In two scripted seven-compaction replays with real model calls, adaptive picked up both corrections at step 3. Including two extra calls for event recording, both strategies made six requests. Adaptive used 69,301 input plus output tokens in 299.282 seconds of cumulative request time. Fixed used 69,457 in 296.153 seconds. Adaptive missed the time criterion and included temporary folder names in the project labels. The plugin now keeps those labels out of the event data sent for summarization. That fix has an offline regression test only. These replays do not measure natural compaction frequency.

</details>

<details>
<summary><b>Alternative for raw-delta mode · optional sidecar</b></summary>

Without the Astra profile, this example checks every third compaction with at least 32 KiB of unseen data.

```sh
export CONTEXT_CHECKPOINT_SIDECAR_EVERY=3
export CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES=32768
```

The plugin checks raw hashes before and after a read-only Codex run, then removes the derived view. A read-only sandbox can still read files. Unset the variables to disable the sidecar.

</details>

## Context Mode

The optional adapter uses [Context Mode](https://github.com/mksglu/context-mode) 2.2.20 through `ctx_index` and `ctx_search`. It needs Node.js 24.15+ and no second set of global hooks. From `plugins/context-checkpoint/integrations/context-mode` in a **source checkout**, run the isolated example.

```sh
npm ci --ignore-scripts
npm test
```

The 1,048,617-byte example indexes two unique blocks, adds zero on repeat and one after an append. After simulated compaction the saved reference retrieves `TASK817 status=unverified value=-0.00420`. The core works without this dependency.

<details>
<summary><b>Look up an approved project output</b></summary>

Install the adapter dependencies with `npm ci --ignore-scripts` in its directory. From an exact root listed in the profile above, replace the example path with a non-sensitive local output.

```sh
adapter="/absolute/path/to/plugins/context-checkpoint/integrations/context-mode/evidence.mjs"
node "$adapter" find outputs/run.log v1 TASK817 | node "$adapter" read
```

The lookup returns the first literal match and a reference. `read` verifies project, file and row hashes. A repeated find uses the indexed block as a hint, then validates the first literal match and the full SHA-256 in one scan. Index only approved files in `outputs/` or `outputs_*/`. Exclude secrets, transcripts and checkpoint data.

</details>

## License

[MIT](LICENSE). The optional Context Mode dependency retains its [own license](https://github.com/mksglu/context-mode/blob/main/LICENSE).

## Community

<img src="assets/context-checkpoint-logo.png" width="72" alt="Codex Checkpoint">

[Report a bug](https://github.com/wcf778/codex-checkpoint/issues/new) · [Contribute a change](https://github.com/wcf778/codex-checkpoint/pulls) · [Report a security issue privately](SECURITY.md)

Include the Codex, plugin and Node.js versions and a minimal redacted reproduction. Keep private paths, credentials and transcripts out of public issues.
