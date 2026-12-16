# dsh-cross-workspace-recall

让 agent 跨工作区翻你自己的历史会话：`session_search` 搜关键词，`session_read` 把某个会话按轮次读回来。
中文按原样子串匹配（两个字的词也能命中），只读，不改任何会话数据。

> **分发方式**：只发 GitHub 源码（`package.json` 里 `private: true`），不上 npm。
> npm 上有一个旧名字 `dsh-session-recall`，那是别人（kittimzhe）的插件，与本仓库无关，别把它当成这里的分发包。

## 它解决什么

DSH 的历史会话只能靠手动切换去看，agent 没有跨会话检索能力。当你说「去另一个对话/另一个工作区把之前聊的拿过来」，
agent 只能现猜路径、现试解压，经常取不到。这个插件把本机所有工作区的会话变成可搜索的数据源，让 agent 直接查。

## 安装

DSH 里直接用插件管理器装这个目录：

```text
plugin_manager install_bundle target: <本仓库的绝对路径>
```

或者用链接方式（改代码即时生效，适合自己长期用）：

```text
plugin_manager install_bundle target: link:<本仓库的绝对路径>
```

装完**完全重启 DSH**，新会话的工具列表里就会出现 `session_search` / `session_read`。

## 使用

```text
session_search { "query": "桌宠" }
session_search { "query": "闭眼", "workspace": "插件安装" }
session_read   { "session_id": "session-a2633cc2-...", "last": 3 }
session_read   { "title": "参考Gemini", "query": "眨眼" }
```

- `session_search`：返回命中会话的标题、session id、工作区、最后活动时间，以及每个会话最多 3 条命中轮次片段。
- `session_read`：按 `session_id` 或 `title` 关键词读一个会话的轮次时间线；`last` 只取最后 N 轮，`query` 只保留包含关键词的轮次。

## 和其他方案的差别

| | 本插件 | 官方 `dsh-experimental-session-search` | npm `dsh-session-recall`（他人作品） |
|---|---|---|---|
| 检索范围 | **默认全部工作区** | 当前工作区 | 当前 cwd，需显式 `all_projects` 放宽 |
| 依赖 | 无（直接读会话文件） | `sessionQuery` + SQLite | `sessionQuery` + FTS5 索引 |
| 中文 | 任意子串，不分词 | 取决于后端 | 有 CJK fallback |
| 界面 | 纯文本结果 | Web UI 搜索卡片 | Web UI 搜索卡片 |

想「默认跨全机、装完就能用、不依赖数据库」时用这个；需要原生搜索卡片或权限分级时用上面两个。

## 配置

在 bundle 的 `cordis.patch.yml` 里改：

```yaml
- insert:
    - id: session-recall
      name: dsh-cross-workspace-recall
      config:
        maxSearchResults: 15   # session_search 默认返回几个会话（1–50）
        maxAssistantChars: 1500 # 单条助手回复截断长度（200–6000）
        maxReadTurns: 12       # session_read 默认读最后几轮（1–50）
```

工具参数优先于这里的默认值。

## 数据与缓存

- 数据源：`~/.dsh/sessions/<工作区编码>/<sessionId>/session.v4.jsonl.zstd`
  每个文件是多帧 zstd 拼接（每次追加一个 frame），插件按 zstd magic 切帧后逐帧解压。
- 索引缓存：`~/.dsh/cache/session-recall/index.json`，按文件 mtime/size 增量重建。
  首次全量扫描约 3–6 秒（300 个会话），之后单次搜索几毫秒。
- 缓存可以随时删掉重建。
- **隐私**：插件自身**不联网**，但有两层要清楚——
  1. 缓存里存的是会话正文（明文）。它只在本机，但意味着这个文件不要提交进仓库、也不建议跟着同步盘到处跑。
     插件会尽量把缓存文件权限设成仅本人可读（Windows 上基本无效）。
  2. **检索结果会进入当前会话上下文**：用云端模型时，命中的对话原文会随上下文发给模型服务商。
     默认检索范围是当前用户**全部工作区**的历史会话，没有白名单、没有脱敏。

## 兼容性

| 项目 | 状态 |
|---|---|
| DSH 桌面 2.0.24-next（Windows） | 实测 340 个会话、2210 轮，0 条解析失败 |
| 会话文件格式 | 依赖 `session.v4.jsonl.zstd` 的多帧结构与事件字段；DSH 改格式后需要更新插件 |
| Node | >= 22.15.0（用到 `zlib.zstdDecompressSync`，该 API 从 22.15.0 起提供）；DSH 自带的 Node 24 已实测 |

版本策略：DSH 的小版本升级一般不影响；如果升级后搜索突然全是空结果，先看会话文件是不是换格式了。

## 限制

- 只读用户消息和助手正文；不返回思考过程（reasoning）、工具调用与工具输出。
- 助手回复按 `maxAssistantChars` 截断；超长会话按 `maxReadTurns` 只取最后几轮。
- 会话文件正在写入时，尾部那一帧可能不完整，会被跳过（已写入的内容不受影响）。
  解压失败是静默跳过的，所以「解析失败 0 条」只统计到会话级别，不代表每一帧都被完整解出来。
- 索引随会话数量线性增长（340 个会话约 4.4 MB），每次搜索会整份读入；会话上万后需要做分片。

## 开发与测试

单测是纯造数据的，不读你本机的真实会话：

```powershell
node --test test/index.test.mjs

# 本机没有独立 node 时（用 DSH 自带的 Node）：
$env:ELECTRON_RUN_AS_NODE=1; & "C:\Program Files\DSH NEXT\DSH NEXT.exe" --test test/index.test.mjs
```

还有两个手动脚本：

- `tools/selftest.mjs`：对真实会话跑一遍索引 + 搜索 + 读取，用来测性能。
- `docs/DETAIL.md`：实现细节与实测数据。

## 更新日志

- 0.1.1：修复片段按 UTF-16 长度截断时可能把 emoji 从中间劈开、留下孤立代理项（lone surrogate）的问题。
  这类字符进入工具结果后，严格 JSON 解析的服务端（如 DeepSeek 网关）会报
  `unexpected end of hex escape` 并拒收整条请求；坏片段还会随工具结果留在会话历史里，
  导致该会话之后每条消息都失败。现在截断不拆分代理对，工具输出统一经 `toWellFormed()` 清理。

## License

MIT，见 [LICENSE](LICENSE)。
