# context-checkpoint

[English](./README.md) | 简体中文

![Codex Checkpoint](assets/readme/banner.png)

在 Codex 压缩上下文前保存本地检查点。压缩后，在同一线程恢复一次你保存的目标、约束和下一步。

默认只在本地记录会话增量，不额外调用模型。自动摘要需单独配置，可能消耗模型额度。

## 安装

需要支持插件与命令钩子的 Codex、Git 和 Node.js 18+。

```sh
codex plugin marketplace add wcf778/codex-checkpoint
codex plugin add context-checkpoint@context-checkpoint
codex plugin list --marketplace context-checkpoint
```

确认显示 `installed, enabled`。重启 Codex，审阅并信任[四个钩子](plugins/context-checkpoint/hooks/hooks.json)，然后打开新线程。

本地安装时，把第一条命令的仓库名换成仓库绝对路径，或下载 [v0.7.3 精简包](https://github.com/wcf778/codex-checkpoint/releases/download/v0.7.3/context-checkpoint-0.7.3.zip)（附带 [SHA256SUMS](https://github.com/wcf778/codex-checkpoint/releases/download/v0.7.3/SHA256SUMS)）解压后使用。保留所用本地目录。

更新与卸载：
* **更新（GitHub）**：运行 `codex plugin marketplace upgrade context-checkpoint` 后重新 `codex plugin add context-checkpoint@context-checkpoint`，并重新确认钩子信任。
* **卸载**：运行 `codex plugin remove context-checkpoint@context-checkpoint` 和 `codex plugin marketplace remove context-checkpoint`。卸载不会自动删除历史检查点数据。

## 第一次使用

在**同一线程**按顺序操作：

1. 发送一条普通消息，再执行一次 `/compact`，建立首个检查点。
2. 用 [`$context-checkpoint`](plugins/context-checkpoint/skills/context-checkpoint/SKILL.md) 保存交接摘要：

```text
$context-checkpoint 保存任务进度。公共 API 不能改。
outputs/run.log 的结果是 -0.00420。Windows 尚未验证。
下一步运行 npm test。现在只保存，不执行。
```

3. 保存成功后，**在下一条普通消息前执行 `/compact`**。新的普通消息会让待恢复的手动记录失效。
4. 让 Codex 复述路径、数值、未验证平台和下一步（先不执行），核对是否准确。

## 工作原理

![保存检查点、核对来源、恢复一次](assets/readme/restore.png)

* `PreCompact` 记录未保存的会话增量（指定项目模式下记录引用）；会话源替换时重置游标。
* `PostCompact` 在原生压缩后提交本代检查点；匹配的主会话 `SessionStart` 可补完中断的提交。
* `SessionStart(compact)` 核对工作区与线程后交付一次待恢复记录；`UserPromptSubmit` 提供兜底并处理默认模式下符合条件的子任务恢复。
* 本地写入成功即记为已交付，不会在后续普通轮次重复注入；跨线程或普通重启不会自动带入旧手动摘要。

## 常用命令

在目标工作区运行脚本查看状态或手动更新摘要：

```sh
runner="/absolute/path/to/plugins/context-checkpoint/hooks/context-checkpoint.cjs"
node "$runner" --help
node "$runner" doctor
node "$runner" sessions --storage
node "$runner" status --thread-id "<selector>"
node "$runner" show-context --thread-id "<selector>"
```

| 命令 | 用途 |
|---|---|
| `sessions --storage` / `--discover` | 查看本地存储占用，或查找同一工作区的线程身份 |
| `status` / `history` | 查看游标、缺口、恢复状态与保留代次 |
| `show` / `show --generation 1` | 查看当前报告或指定代次记录 |
| `show-context` | 预览准备注入宿主的文本 |
| `refresh --schema` / `refresh` | 查看摘要格式，从标准输入写入 JSON 并读回校验 |
| `init --root .` | 预览当前项目的自动摘要配置。加 `--apply` 创建用户配置，已有文件不会被覆盖 |
| `doctor` | 检查 Node、钩子清单、配置、Codex 路径和 SQLite 支持 |
| `prune --thread-id ID --keep 12` | 预览可清理的旧记录，保留最近 12 代及未覆盖的原始增量 |
| `gc` / `gc --orphan-workspace 完整ID` | 列出原目录已消失的工作区，或预览删除其中一个工作区的全部检查点 |

清理默认只预览。确认磁盘已挂载且记录不再需要后，才在指定线程或工作区的命令末尾加 `--apply`。

## 自动摘要与可选组件

### 指定项目自动摘要（可选，消耗额度）

在目标目录运行 `node "$runner" init --root .` 预览配置，可重复使用 `--root` 指定多个项目。确认范围和额度后再加 `--apply`。已有配置请直接编辑 `$CODEX_HOME/context-checkpoint.json`（默认 `~/.codex/context-checkpoint.json`），再运行 `doctor` 检查。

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

* 仅匹配目录及子目录下的主会话会在第 **1、4、7…** 次压缩时尝试生成摘要；手动摘要优先。
* `model`（兼容旧名 `summaryModel`）默认使用 `gpt-6.3-astra`。省略或显式填写模型均使用低推理强度和[同一份指令](plugins/context-checkpoint/hooks/summary.txt)。已测试两种配置路径，包括 `gpt-6.2-sol`。其他模型 ID 须为 1–64 位英文字母、数字或 `._:-`，首位为字母或数字。格式检查无法确认账号是否支持该模型。
* `timeoutMs` 为 1–150000 的整数，默认 90000。`adaptive` 策略和 `record`、`events` 命令需要 `node:sqlite`。
* `fallback: "local"` 让范围外的目录只保存本地引用。自适应模式优先识别明确纠偏和约束，普通讨论仍参与后续的定期刷新。

### 存储与隐私

* 默认仅读写本地文件与 Git，不主动联网或调用模型。数据位于 `PLUGIN_DATA/workspaces/<id>/context-checkpoint` 或 `$CODEX_HOME/plugin-data/context-checkpoint/workspaces/<id>`（可用 `CONTEXT_CHECKPOINT_DATA_DIR` 指定）。
* 默认保留最近 50 代及更早未被摘要覆盖的数据；单次增量超过 64 MiB 会记录缺口（可通过 `CONTEXT_CHECKPOINT_RETENTION_GENERATIONS` 和 `CONTEXT_CHECKPOINT_MAX_DELTA_BYTES` 调整）。
* 启用自动摘要或 [Context Mode 检索适配器](plugins/context-checkpoint/integrations/context-mode) 时，相应内容会进入模型或索引流程；恢复内容属于历史记录，执行前仍需核对当前代码与权限。

## 占用与基准测试

| 配置 | 额外磁盘占用 | 提示钩子中位耗时 |
|---|---:|---:|
| 原生 Codex | 0 B | — |
| Checkpoint v0.7.1 | 144 KiB | 74.76 ms |
| Checkpoint v0.7.2 | 176 KiB | 64.00 ms |
| Checkpoint v0.7.3 | 176 KiB | 64.33 ms |
| Context Mode 2.2.20 | 6.89 MiB | 65.06 ms |
| v0.7.3 加检索适配器依赖 | 33.54 MiB | 63.82 ms |

macOS 同机交替运行各版本精简包和 Context Mode，每组预热 1 次、计时 21 次。使用空闲的 Git 项目，关闭自动摘要，无待恢复项。计时包含 Node 启动，排除模型响应和 MCP 启动。磁盘占用为安装目录的分配空间。独立探测显示每次提示的 `git rev-parse` 调用从 v0.7.1 的 2 次降至 v0.7.2 和 v0.7.3 的 0 次。[原始样本](bench/footprint-0.7.3.json) · [复测脚本](scripts/footprint.py)

![合成测试中，会话增量、摘要输入和重复日志查询的字节数分别减少 79.27%、54.67% 和 50%](assets/readme/bytes-zh.png)

各行按各自基线统计处理字节数，不能直接等同于整项任务节省的 Token。测试脚本见 [`bench/benchmark.cjs`](plugins/context-checkpoint/bench/benchmark.cjs)。

## 仓库结构

```text
.agents/plugins/marketplace.json   插件市场清单
assets/readme/                    说明配图
plugins/context-checkpoint/
├── .codex-plugin/plugin.json     插件元数据
├── hooks/                        保存、校验与恢复
├── skills/context-checkpoint/    手动保存摘要
├── integrations/context-mode/    可选的日志检索适配器
└── bench/                        字节数与摘要质量测试
scripts/footprint.py              磁盘与耗时测量脚本
```

[MIT 许可证](LICENSE) · [安全报告](SECURITY.md) · [提交 Issue](https://github.com/wcf778/codex-checkpoint/issues/new)
