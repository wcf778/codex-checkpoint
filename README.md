# context-checkpoint

English · [简体中文](README.zh-CN.md)

![Codex Checkpoint](assets/readme/banner.png)

Save a local checkpoint before Codex compacts a conversation. After compaction, Codex gets your saved goal, constraints and next step once, in the same thread.

## Install

Requires Codex with plugins and command hooks, Git and Node.js 18+.

```sh
codex plugin marketplace add wcf778/codex-checkpoint
codex plugin add context-checkpoint@context-checkpoint
codex plugin list --marketplace context-checkpoint
```

Look for `installed, enabled`. Restart Codex, review and trust the [four hooks](plugins/context-checkpoint/hooks/hooks.json), then start a new thread.

For a local install, replace the repository name in the first command with the absolute path to a checkout or the extracted [v0.7.1 slim package](https://github.com/wcf778/codex-checkpoint/releases/tag/v0.7.1). Choose one source and keep the local directory in place.

## First checkpoint

By default, the plugin records transcript changes locally without an extra model call. To restore a task summary, follow these steps in one thread.

1. Send a message, then run `/compact` once to create the first checkpoint.
2. Save a note with [`$context-checkpoint`](plugins/context-checkpoint/skills/context-checkpoint/SKILL.md).

   ```text
   $context-checkpoint Save my progress. Keep the public API unchanged.
   The result in outputs/run.log is -0.00420. Windows is unverified.
   The next step is npm test. Save this note without running tests.
   ```

3. Once saved, **run `/compact` before sending another message**. Ask Codex to repeat the path, value, unverified platform and next step.

![Save a checkpoint, verify its source and restore once](assets/readme/restore.png)

`PreCompact` records changes and `PostCompact` commits the checkpoint. `SessionStart(compact)` checks the source and delivers the note. `UserPromptSubmit` handles missed delivery. Restarting Codex or opening another thread does not automatically restore an old note.

## Automatic summaries (optional)

Add an approved absolute project path to `$CODEX_HOME/context-checkpoint.json` (normally `~/.codex/context-checkpoint.json`). This example targets `0.7.1+global.2` on `main`.

```json
{
  "mode": "astra",
  "roots": ["/absolute/path/to/project"],
  "every": 3,
  "strategy": "fixed",
  "summaryModel": "gpt-6.3-astra",
  "fallback": "local"
}
```

- Main threads under the listed roots attempt a summary on compactions **1, 4, 7, …**. A fresh manual note takes priority.
- Set `summaryModel` to `gpt-6.3-astra` or `gpt-6.2-sol`. Both use low reasoning effort and [short instructions](plugins/context-checkpoint/hooks/summary.txt). These calls send recent chat and any eligible prior note to the model and count toward usage.
- `fallback: "local"` saves local references elsewhere. **The v0.7.1 slim package ignores `summaryModel` and `fallback`** and skips unlisted directories with this profile enabled.

## Footprint and overhead

| Setup | Extra disk | Median prompt hook |
|---|---:|---:|
| Codex alone | 0 B | — |
| Checkpoint v0.7.1 slim | 144 KiB | 115.8 ms |
| Context Mode 2.2.20 | 6.89 MiB | 97.9 ms |
| Slim with search adapter dependencies | 33.51 MiB | 117.8 ms |

Measured installed plugin files on macOS and timed each hook 11 times, including Node startup and excluding model responses and MCP startup. [Samples](bench/footprint-0.7.1.json) · [Script](scripts/footprint.py)

![Synthetic tests reduced transcript bytes by 79.27%, summary input bytes by 54.67% and repeat log reads by 50%](assets/readme/bytes.png)

Each row compares bytes processed against its own baseline. These percentages do not measure token savings across a task.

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
```

[MIT license](LICENSE) · [Report a security issue](SECURITY.md)
