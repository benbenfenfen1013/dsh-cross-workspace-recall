# 跨工作区回想（dsh-cross-workspace-recall）

## 它解决什么

DSH 的历史会话默认只能靠手动切换会话查看，agent 没有跨会话检索能力。本插件把本机所有工作区的会话变成可搜索、可按轮次读取的数据源，让 agent 在用户说「去另一个对话/另一个工作区把之前聊的拿过来」时直接查。

## 工具

### session_search

| 参数 | 说明 |
|---|---|
| `query` | 必填，关键词或短语，按原样子串匹配（不要加引号/通配符） |
| `workspace` | 可选，只搜工作区路径包含该子串的会话 |
| `limit` | 可选，最多返回几个会话，默认 15，最大 50 |

返回：命中会话列表（标题、session id、工作区、最后活动时间、轮数），每个会话最多 3 条命中轮次，含用户消息与助手回复片段。

### session_read

| 参数 | 说明 |
|---|---|
| `session_id` | 会话 id，与 `title` 二选一 |
| `title` | 会话标题关键词；匹配多个时返回候选列表 |
| `last` | 只看最后 N 轮 |
| `query` | 只显示包含关键词的轮次 |

返回：会话标题、工作区、轮数、每轮的 `[时间] 用户: ...` 与 `助手: ...`。

## 实现要点

- 会话文件是**多帧 zstd 拼接**（每次追加一个 frame），必须按 zstd magic `28 B5 2F FD` 切帧后逐帧解压；普通 `zstdDecompress` 只出第一帧。
- 解压后解析 JSONL：`user/message`、`assistant/message`（content 里的 `text` 块）、`session/title`。
- 过滤 DSH 每轮注入的内部上下文（system-reminder、runtime-context、model-selected 提示等），只保留真人消息。
- 索引按文件 `mtime`/`size` 增量更新：只有变化的会话才重新解压解析。
- 索引缓存在 `~/.dsh/cache/session-recall/index.json`，属于派生数据，可随时删除重建。

## 性能

| 操作 | 实测（291 个会话） |
|---|---|
| 首次全量构建索引 | ≈ 3.4 s |
| 增量更新（1 个会话变化） | ≈ 0.2–0.5 s |
| session_search | ≈ 5 ms |
| session_read | ≈ 1 ms |

## 限制与边界

- 只读：不写任何会话文件，不改变 DSH 的会话状态。
- 不返回思考过程（reasoning）、工具调用与工具输出。
- 助手回复默认截断到 1500 字（`maxAssistantChars` 可配）。
- 片段截断按 UTF-16 码元计数，但不会拆分代理对（emoji 等）；工具输出统一经 `toWellFormed()` 清理，
  避免孤立代理项进入工具结果/请求体（会弄坏下游 JSON 解析，且写入会话历史后会话会持续失败）。
- 会话文件正在写入时尾部帧可能不完整；已提交内容不受影响。
- 缓存包含会话正文，只存在本机，不上传。

## 配置（cordis.patch.yml）

```yaml
- insert:
    - id: session-recall
      name: dsh-cross-workspace-recall
      config:
        maxSearchResults: 15
        maxAssistantChars: 1500
        maxReadTurns: 12
```
