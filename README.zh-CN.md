# context-checkpoint

[English](README.md) · 简体中文

![Codex Checkpoint](assets/readme/banner.png)

在 Codex 压缩上下文前保存本地检查点。压缩后，在同一线程恢复一次你保存的目标、约束和下一步。

## 安装

需要支持插件和命令钩子的 Codex、Git 和 Node.js 18+。

```sh
codex plugin marketplace add wcf778/codex-checkpoint
codex plugin add context-checkpoint@context-checkpoint
codex plugin list --marketplace context-checkpoint
```

确认显示 `installed, enabled`。重启 Codex，审阅并信任[四个钩子](plugins/context-checkpoint/hooks/hooks.json)，再打开新线程。

已有本地仓库时，把第一条命令的仓库名换成仓库根目录的绝对路径。也可以下载 [v0.7.1 精简包](https://github.com/wcf778/codex-checkpoint/releases/tag/v0.7.1)，使用解压后的目录。安装来源任选其一。本地安装后请保留该目录。

## 第一次使用

默认只在本地记录会话增量，不额外调用模型。要让压缩后的 Codex 收到任务摘要，请在同一线程操作。

1. 发送一条普通消息，再执行一次 `/compact`，建立首个检查点。
2. 用 [`$context-checkpoint`](plugins/context-checkpoint/skills/context-checkpoint/SKILL.md) 保存摘要。

   ```text
   $context-checkpoint 保存任务进度。公共 API 不能改。
   outputs/run.log 的结果是 -0.00420。Windows 尚未验证。
   下一步运行 npm test。现在只保存，不执行。
   ```

3. 保存成功后，**在下一条普通消息前执行 `/compact`**。再让 Codex 复述路径、数值、未验证的平台和下一步。

![保存检查点、核对来源、恢复一次](assets/readme/restore.png)

`PreCompact` 记录变化，`PostCompact` 完成保存。`SessionStart(compact)` 核对来源后交付摘要，必要时由 `UserPromptSubmit` 补发。普通重启或新建线程不会自动载入旧摘要。

## 自动摘要（可选）

在 `$CODEX_HOME/context-checkpoint.json`（默认是 `~/.codex/context-checkpoint.json`）中填写获准的项目绝对路径。以下示例适用于 `main` 的 `0.7.1+global.2`。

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

- 指定目录和子目录中的主会话，在第 **1、4、7…** 次压缩时尝试生成摘要。有效的手动摘要优先。
- `summaryModel` 可选 `gpt-6.3-astra` 或 `gpt-6.2-sol`，均使用低推理强度和[精简指令](plugins/context-checkpoint/hooks/summary.txt)。近期对话和有效旧摘要会发送给模型，消耗额度。
- `fallback: "local"` 让其他目录只保存本地引用。**v0.7.1 精简包不支持 `summaryModel` 和 `fallback`**，启用该配置后会跳过范围外的目录。

## 占用与开销

| 配置 | 额外磁盘占用 | 单次提示钩子中位耗时 |
|---|---:|---:|
| 原生 Codex | 0 B | — |
| Checkpoint v0.7.1 精简包 | 144 KiB | 115.8 ms |
| Context Mode 2.2.20 | 6.89 MiB | 97.9 ms |
| 精简包加检索适配器依赖 | 33.51 MiB | 117.8 ms |

macOS 上测量已安装插件目录，每组钩子执行 11 次，含 Node 启动，不含模型响应和 MCP 启动。[原始数据](bench/footprint-0.7.1.json) · [测量脚本](scripts/footprint.py)

![合成测试中，会话增量、摘要输入和重复日志查询的字节数分别减少 79.27%、54.67% 和 50%](assets/readme/bytes-zh.png)

图中每行有各自的基线，衡量的是处理字节数，不能直接换算为整项任务节省的 Token。

## 仓库结构

```text
.agents/plugins/marketplace.json   插件市场清单
assets/readme/                    说明配图
plugins/context-checkpoint/
├── .codex-plugin/plugin.json     插件清单
├── hooks/                        保存、校验与恢复
├── skills/context-checkpoint/    手动保存摘要
├── integrations/context-mode/    可选的日志检索适配器
└── bench/                        字节数与摘要质量测试
```

[MIT 许可证](LICENSE) · [安全报告](SECURITY.md)
