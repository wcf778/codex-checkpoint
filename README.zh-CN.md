![Codex Checkpoint · 压缩后接着做](assets/readme/banner.png)

**让 Codex 在压缩后接着做。保存准确路径、仍然有效的决定，以及下一条要运行的命令。**

[![CI](https://github.com/wcf778/codex-checkpoint/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/wcf778/codex-checkpoint/actions/workflows/ci.yml) [![Release](https://img.shields.io/github/v/release/wcf778/codex-checkpoint?color=367b80)](https://github.com/wcf778/codex-checkpoint/releases/latest) [![GitHub stars](https://img.shields.io/github/stars/wcf778/codex-checkpoint?style=flat&color=927ebd)](https://github.com/wcf778/codex-checkpoint/stargazers) [![License](https://img.shields.io/badge/license-MIT-5b83ac)](LICENSE)

[English](README.md) · [下载精简版](https://github.com/wcf778/codex-checkpoint/releases/download/v0.7.1/context-checkpoint-0.7.1.zip) · [更新记录](https://github.com/wcf778/codex-checkpoint/releases/tag/v0.7.1)

> **默认在本地运行。** Codex 负责压缩，插件记录变化。需要恢复任务时，主动保存一份任务摘要，压缩后只恢复一次。自动摘要需单独启用，可能消耗模型额度。

**目录** · [为什么用](#为什么用) · [安装占用](#安装占用) · [安装](#安装) · [试一试](#试一试) · [使用场景](#使用场景) · [基准测试](#基准测试) · [工作原理](#工作原理) · [命令](#命令) · [安全与隐私](#安全与隐私) · [自动摘要](#自动摘要) · [Context Mode](#context-mode) · [许可证](#许可证) · [参与项目](#参与项目)

## 为什么用

Linux 测试已经跑完，Windows 还没验证。下一步是拿指定的输入文件复现失败。压缩后，最需要保留的可能只有文件路径、复现命令和那句“还没验证”。

- **留下本地记录。** 默认钩子捕获会话新增字节，按工作区和线程记录每次压缩。
- **选择恢复内容。** 把目标、约束、决定、失败经验、证据和下一步写进有长度上限的[任务摘要](plugins/context-checkpoint/schemas/semantic-checkpoint.schema.json)。
- **跳过过期内容。** 恢复前核对工作区、线程、文件身份和会话采样边界。钩子成功输出后，同一份待恢复记录不再重复注入。
- **核对交接。** 用[命令行](#命令)预览 Codex 将收到的文字、查看历史和统计磁盘占用。

## 安装占用

原生摘要够用时，可以直接用 Codex。想查看历史、在压缩后恢复一次任务状态，可以装 Checkpoint。需要处理多种工具输出时，可选 [Context Mode](https://github.com/mksglu/context-mode)。也可以只给 Checkpoint 加装检索适配器。

| 配置 | 额外磁盘占用 | 提示钩子耗时¹ | 运行内容 |
|---|---:|---:|---|
| 原生 Codex | 0 B | — | 无额外插件 |
| **Checkpoint 0.7.1 精简版** | **144 KiB** | 115.8 ms | 本地生命周期钩子 |
| Context Mode 2.2.20 | 6.89 MiB | 97.9 ms | 自带钩子与 MCP 服务 |
| 精简版 + 适配器依赖 | 33.51 MiB | 117.8 ms | 原有 Checkpoint 钩子，按需调用 MCP |

¹ 单独执行一次 `UserPromptSubmit` 的耗时中位数，含 Node 启动。横线表示没有插件命令可测。0 B 仅指额外插件占用，Codex 本身仍消耗资源。未计入模型响应和 MCP 服务启动。两个 Checkpoint 配置执行相同的提示钩子，耗时差异属于本次测量波动。

<details>
<summary><b>测量方法、原始样本与安装包大小</b></summary>

在 macOS、Codex CLI 0.177.4、Node 26.13.1 上，每组使用独立临时主目录。首次提示前统计已安装插件目录内文件的磁盘分配空间，排除 Codex 本体、市场快照、目录外缓存和用户历史。Context Mode 组使用锁定的 npm 发行包作为本地 Codex 插件。适配器组包含 npm 依赖，不额外启用第二套全局钩子。

各插件先预热一次，再在同一个 Git 测试仓库中轮换顺序，各直接执行 11 次提示钩子。各插件处理的工作不同，测试仅覆盖单一事件，未调用模型。[原始样本](bench/footprint-0.7.1.json) · [测量脚本](scripts/footprint.py)

精简版插件文件合计 98,791 字节，在这台 Mac 上占 144 KiB。0.6.0 源码安装版占 332 KiB，包含开发文件。在 macOS 上准备 Python 3、Node 24.15+、Git 和 Codex，从仓库根目录执行以下命令，使用尚不存在的构建目录。

```sh
npm --prefix plugins/context-checkpoint ci --ignore-scripts
npm --prefix plugins/context-checkpoint/integrations/context-mode ci --ignore-scripts
npm --prefix plugins/context-checkpoint run package -- work/footprint
python3 scripts/footprint.py plugins/context-checkpoint/work/footprint
```

</details>

## 安装

需要支持插件与命令钩子的 Codex，且能从 PATH 找到 Node.js 18 或更高版本。以下命令已在 Codex CLI 0.177.4 核对。从 GitHub 安装还需要 Git。两种来源**任选一种**。

### 精简 ZIP

把 [context-checkpoint-0.7.1.zip](https://github.com/wcf778/codex-checkpoint/releases/download/v0.7.1/context-checkpoint-0.7.1.zip) 与 [SHA256SUMS](https://github.com/wcf778/codex-checkpoint/releases/download/v0.7.1/SHA256SUMS) 下载到同一目录。macOS 或 Linux 用户在该目录执行下列命令。安装后保留解压目录。

```sh
shasum -a 256 -c SHA256SUMS &&
unzip context-checkpoint-0.7.1.zip &&
codex plugin marketplace add "$PWD/context-checkpoint-0.7.1" &&
codex plugin add context-checkpoint@context-checkpoint
```

<details>
<summary><b>Windows PowerShell</b></summary>

先确认 SHA-256 与下载的校验文件一致，再解压安装。

```powershell
$hash = (Get-FileHash .\context-checkpoint-0.7.1.zip -Algorithm SHA256).Hash
if ($hash -ne ((Get-Content .\SHA256SUMS -Raw) -split '\s+')[0]) { throw "SHA-256 mismatch" }
Expand-Archive .\context-checkpoint-0.7.1.zip -DestinationPath .
codex plugin marketplace add (Resolve-Path .\context-checkpoint-0.7.1).Path
codex plugin add context-checkpoint@context-checkpoint
```

</details>

<details>
<summary><b>从 GitHub 安装，跟随 main</b></summary>

```sh
codex plugin marketplace add wcf778/codex-checkpoint
codex plugin add context-checkpoint@context-checkpoint
```

</details>

重启 Codex，按提示审阅[四个钩子](plugins/context-checkpoint/hooks/hooks.json)，再打开新任务。运行 `codex plugin list --marketplace context-checkpoint`，确认显示 `installed, enabled`。更新后重新核对钩子信任状态。

<details>
<summary><b>更新、切换来源或卸载</b></summary>

从 **GitHub** 安装的用户可以刷新来源，再安装新版本。

```sh
codex plugin marketplace upgrade context-checkpoint
codex plugin add context-checkpoint@context-checkpoint
```

使用**本地 ZIP** 时，先用下列命令移除旧注册，然后添加新版本的解压目录。这两条命令也适用于卸载 GitHub 版。

```sh
codex plugin remove context-checkpoint@context-checkpoint
codex plugin marketplace remove context-checkpoint
```

卸载插件与清理历史记录分开处理。清理前可以用 [`sessions --storage`](#命令) 查看占用。

</details>

## 试一试

1. 新建一个测试任务。使用默认设置时，先发送一条普通提示，再执行一次 `/compact`，让插件生成首个完整检查点。[Astra 模式](#自动摘要)还支持在首次压缩前保存。
2. 在**同一线程**粘贴下面的示例。路径和数值都是测试数据。

```text
$context-checkpoint 请为 TASK817 保存交接记录。
公共 API 保持不变。示例文件 outputs/run.log 中的结果为 -0.00420。
Windows 尚未验证。下一步运行 npm test。展示保存内容，先不要执行测试。
```

3. 保存成功后，**在下一条普通提示之前执行 `/compact`**。新的普通提示会让待交接的手动记录失效。
4. 请 Codex 复述原路径、带符号数值、未验证的平台和下一条命令，不执行操作。逐项核对结果。仅凭回答正确，无法判断内容来自原生压缩还是插件恢复。

<details>
<summary><b>核对回执或排查空恢复</b></summary>

用 [`status`](#命令) 查看 `manual_pending`、`semantic_generation`、`restore_reason` 和 `recovery_state`。首次压缩前保存的摘要要等压缩后才能恢复。`show-context` 可以预览内容，即使当前还不满足注入条件。默认模式下语义字段为空属于正常情况。技能未显示时，请在新会话中显式调用，并确认钩子已受信。

</details>

## 使用场景

| 遇到的情况 | 使用方式 | 核对重点 |
|---|---|---|
| 长时间重构，多次压缩 | 默认钩子与 `history` | 变更发生在哪一代 |
| 移交失败测试 | `$context-checkpoint` | 原始命令、失败原因和下一步 |
| 多个分支或会话同时工作 | `sessions --discover` 与 `--thread-id` | 工作区和线程是否对应 |
| 反复查询大型本地日志 | [Context Mode 适配器](#context-mode) | 版本、路径、文件哈希与原始行 |
| 仅指定项目自动刷新 | [Astra 模式](#自动摘要) | 授权目录、模型权限和频率 |

## 基准测试

![会话增量、摘要输入和重复查日志的读取字节分别减少 79.27%、54.67% 和 50%。](assets/readme/bytes-zh.png)

[六轮测试](plugins/context-checkpoint/bench/benchmark.cjs)从一份会话文件开始，连续追加五次。另一项测试在临时视图中遮蔽明确标识的二进制内容，折叠大段完全重复的字符串，并核对原始文件的 SHA-256 保持不变。

| 测试 | 基线 | 处理后 | 字节减少 |
|---|---:|---:|---:|
| 全量重读与新增范围捕获 | 1,015,521 B | 210,506 B | **79.27%** |
| 原始增量与临时摘要视图 | 179,274 B | 81,263 B | **54.67%** |
| 日志复查，0.7.0 与 0.7.1 | 2,097,234 B | 1,048,617 B | **50.00%** |

第三行统计[适配器重复查询](plugins/context-checkpoint/integrations/context-mode/reproduce.test.mjs)请求读取的原文字节。单独执行 read 会再次验证文件。三项均为合成测试。仅凭这些结果，无法推算整项任务的 Token、费用、响应时间或压缩次数。

<details>
<summary><b>压缩后保住了多少任务信息？历史宿主测试</b></summary>

在插件 0.4.0 和 Codex 0.150.0-alpha.8 的[三组对照](https://github.com/wcf778/codex-checkpoint/blob/v0.4.2/README.zh-CN.md)中，原生压缩保留 24/25 个要点和 13/14 个精确字面值，加上预先写好的摘要后分别为 25/25 和 14/14。两组约束与否定字段均为 6/6。每个样例每组只运行一次。该结果反映旧版宿主恢复已有摘要的表现，不能据此判断新摘要生成质量。

</details>

<details>
<summary><b>复跑测试与构建精简版</b></summary>

在全新源码仓库根目录执行以下命令，需要 Node.js 与 Git。构建时使用尚不存在的输出目录。

```sh
cd plugins/context-checkpoint
npm ci --ignore-scripts
npm run check
npm run package -- work/marketplace
```

[CI](.github/workflows/ci.yml) 会分别测试源码和打包后的钩子。`npm run benchmark:semantic` 会另行调用真实模型，可能产生费用。

</details>

## 工作原理

![保存检查点、核对来源、单次恢复。](assets/readme/restore.png)

1. `PreCompact` 保存新增字节，指定项目模式下记录引用。会话源被替换时重置游标。
2. Codex 执行原生压缩，`PostCompact` 提交本代记录。匹配的主会话 `SessionStart` 可以补完中断的提交。
3. `SessionStart(compact)` 核查待恢复摘要。`UserPromptSubmit` 提供兜底路径，并处理默认模式下符合条件的子任务恢复。
4. 本地输出成功后写入回执。输出失败时保留重试机会，来源不匹配则停用该记录。回执只证明钩子完成输出，模型是否采纳还需核对。

## 命令

请在**目标工作区**执行命令。把 `runner` 指向安装目录或源码中的脚本。精简版脚本位于 `context-checkpoint-0.7.1/plugins/context-checkpoint/hooks/`。

```sh
runner="/absolute/path/to/plugins/context-checkpoint/hooks/context-checkpoint.cjs"
node "$runner" sessions --storage
thread="replace-with-selector"
node "$runner" status --thread-id "$thread"
node "$runner" show-context --thread-id "$thread"
```

| 命令 | 用途 |
|---|---|
| `sessions --storage` / `sessions --discover` | 统计存储，或查找同一工作区的其他身份 |
| `status` / `history` | 核对游标、缺口、恢复资格与保留的代次 |
| `show` / `show --generation 1` | 查看当前报告或历史记录，支持列出的第 0 代注册记录 |
| `show-context` | 预览准备交给宿主的摘要 |
| `refresh --schema` / `refresh` | 查看格式，从标准输入保存 JSON 并读回核验 |
| `record --schema` / `record` / `events` | 在实验性自适应模式检查、写入和列出事件 |

线程标识取自 `sessions` 返回的 `selector`。`refresh` 读取 `CODEX_THREAD_ID` 或匹配的显式 ID。摘要必须包含目标和至少一个下一步。[校验器](plugins/context-checkpoint/hooks/contract.cjs)限制目标最长 200 字符，单项最长 512 字符，去重后合计最多 2,000 字符。

## 安全与隐私

- 默认钩子只操作本地文件和 Git，不额外启动模型或发起网络请求。原始增量可能包含敏感对话。
- 存储目录为 `PLUGIN_DATA/workspaces/<id>/context-checkpoint` 或 `$CODEX_HOME/plugin-data/context-checkpoint/workspaces/<id>`。指定项目模式使用后者。Codex 主目录通常为 `~/.codex`。若终端缺少 `PLUGIN_DATA`，可仅为本次命令设置 `CONTEXT_CHECKPOINT_DATA_DIR`，指向正确的线程存储根目录。
- 默认保留最近 50 代及更早未被摘要覆盖的数据。单次增量超过 64 MiB 时记录缺口，后续继续捕获。此时自动 sidecar 需等待手动保存新基线。可配置 `CONTEXT_CHECKPOINT_RETENTION_GENERATIONS` 与 `CONTEXT_CHECKPOINT_MAX_DELTA_BYTES`。
- 以下可选模式会把聊天文本或处理后的增量交给所配置的模型。恢复内容属于未经复核的历史记录，执行前要核对最新授权和原始文件。

## 自动摘要

**按需启用，可能消耗模型额度。** 以下两种方式任选一种。生成失败时，Codex 继续原生压缩。

### 指定项目使用 GPT-6.3 Astra

在 `$CODEX_HOME/context-checkpoint.json` 写入获准的项目绝对路径。只有这些目录下的主会话会触发。

```json
{
  "mode": "astra",
  "roots": ["/absolute/path/to/project"],
  "every": 3,
  "strategy": "fixed"
}
```

设为 `every: 3` 时，每个线程在第 **1、4、7…** 次压缩时，证据足够才尝试调用低推理强度的 `gpt-6.3-astra`。新鲜的手动摘要优先。调用超时设为 90 秒，输入包括最多 24 KiB 的近期完整消息以及有效的上一份摘要。原始工具记录与附件排除在外，粘贴到聊天里的文字仍可能发送。

该模式保留 12 代压缩引用及可能存在的首次注册记录，旧原始文件保持原样。删除配置会恢复全局机械记录。需要彻底停止时，请停用插件。

<details>
<summary><b>实验性自适应策略 · Node.js 24.15+</b></summary>

在同一配置文件设置 `"strategy": "adaptive"`，用 `record` 为当前线程保存关键变化。[本地规则](plugins/context-checkpoint/hooks/policy.cjs)考虑用户纠正、版本切换、验证状态与待处理信息的新鲜度。[结构化事件](plugins/context-checkpoint/schemas/event.schema.json)保存在 SQLite，标为已验证时必须提供证据字段。模型需要显式记录变化。改回 `fixed` 即恢复固定频率。

**为什么自动摘要仍默认采用固定策略？** 两个脚本场景各压缩七次，实际调用模型。动态策略在第 3 次就采纳了两次换版。计入维护事件的两次额外请求后，两组各调用 6 次。动态组输入与输出共 69,301 Token，累计耗时 299.282 秒。固定组共 69,457 Token，耗时 296.153 秒。动态组耗时未达标，还把临时目录名带入了项目名。现已从发给摘要模型的事件中移除目录标签，该修复仅通过离线回归测试。脚本回放无法衡量真实任务的压缩频率。

</details>

<details>
<summary><b>原始增量模式的另一种选择 · 可选 sidecar</b></summary>

未配置 Astra 时，以下示例每三次压缩检查一次，未处理的增量至少达到 32 KiB 才尝试生成摘要。

```sh
export CONTEXT_CHECKPOINT_SIDECAR_EVERY=3
export CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES=32768
```

插件在 Codex 只读执行前后检查原始哈希，随后删除临时视图。只读沙箱仍有读取文件的能力。取消设置上述变量即可停用。

</details>

## Context Mode

可选适配器通过 `ctx_index` 和 `ctx_search` 调用独立依赖 [Context Mode](https://github.com/mksglu/context-mode) 2.2.20。需要 Node.js 24.15+，无需再启用一套全局钩子。在**源码仓库**的 `plugins/context-checkpoint/integrations/context-mode` 目录执行以下独立样例。

```sh
npm ci --ignore-scripts
npm test
```

样例文件为 1,048,617 字节。首次写入两个唯一数据块，重复查询新增零块，追加后新增一块。模拟压缩后，凭保存的引用能查回 `TASK817 status=unverified value=-0.00420`。核心检查点不依赖此组件。

<details>
<summary><b>查询已授权的项目输出</b></summary>

在适配器目录用 `npm ci --ignore-scripts` 安装依赖。从配置中精确列出的项目根目录执行，将示例路径换成获准索引的非敏感本地输出。

```sh
adapter="/absolute/path/to/plugins/context-checkpoint/integrations/context-mode/evidence.mjs"
node "$adapter" find outputs/run.log v1 TASK817 | node "$adapter" read
```

查询返回第一处字面匹配与证据引用。`read` 会核对项目、原件及行哈希。重复查询先用索引定位候选块，再一次扫描原文，核对首处字面匹配与全文件 SHA-256。仅索引 `outputs/` 或 `outputs_*/` 下获准的文件，排除密钥、会话与检查点。

</details>

## 许可证

本仓库采用 [MIT](LICENSE)。独立依赖 Context Mode 适用其[原有许可证](https://github.com/mksglu/context-mode/blob/main/LICENSE)。

## 参与项目

<img src="assets/context-checkpoint-logo.png" width="72" alt="Codex Checkpoint">

[反馈问题](https://github.com/wcf778/codex-checkpoint/issues/new) · [贡献代码](https://github.com/wcf778/codex-checkpoint/pulls) · [私下报告安全问题](SECURITY.md)

请提供 Codex、插件和 Node.js 版本，以及最小脱敏复现步骤。公开内容请勿包含私人路径、凭据或会话记录。
