# dsh-cross-workspace-recall — 项目介绍（供外部评审）

> 这份文档是给外部模型/人做评审用的，想听的是「该不该发、哪里有问题」，不是宣传稿。
> 如果你只想知道怎么装，看 [README](../README.md)。

## 一句话

给 DeepSeek Harness（下称 DSH）加两个只读工具，让 agent 能跨**所有工作区**搜索并读取本机的历史会话。
中文按原样子串匹配，装完即用，不依赖数据库。

## 背景：为什么需要它

DSH 的会话历史保存在 `~/.dsh/sessions/<工作区编码>/<sessionId>/session.v4.jsonl.zstd`，
是**多帧 zstd 拼接**的 JSONL：每追加一段内容就写一个 zstd frame。直接用 `zstdDecompress` 解只出第一帧
（也就是只有会话头），所以任何「跨会话取内容」的动作都得先切帧再逐帧解压。

DSH 官方自带的检索能力有限：

- `@deepseek-ai/dsh-experimental-session-search`：只搜**当前工作区**。
- `@deepseek-ai/dsh-session-query-sqlite`：本机 profile 里 `openAt: never` + 内存库，进程结束索引就没了。
- npm 上另有一个第三方 `dsh-session-recall`（作者 kittimzhe，最新 0.10.0）：功能同类，
  走官方 `ctx.sessionQuery` 接缝 + FTS5，默认**只搜当前 cwd**，要 `all_projects: true` 显式放宽。

也就是说：「用户说『去另一个工作区把之前聊的拿过来』，agent 直接就能查」这件事，默认是缺的。

## 它做什么

注册两个工具：

| 工具 | 作用 |
|---|---|
| `session_search` | 在本机**全部工作区**里搜关键词，返回命中会话的标题、session id、工作区、最后活动时间，每个会话最多 3 条命中轮次片段 |
| `session_read` | 按 `session_id` 或标题关键词读一个会话的轮次时间线（用户消息 + 助手回复），支持 `last`（只取最后 N 轮）、`query`（只看含关键词的轮次） |

只读：不写任何会话文件，不改 DSH 状态。

## 实现要点

1. **扫描**：遍历 `~/.dsh/sessions/*/*/session.v4.jsonl.zstd`，记录 mtime/size。
2. **解压**：按 zstd magic `28 B5 2F FD` 切帧，逐帧 `zstdDecompressSync`；尾部不完整帧（会话正在写）跳过。
3. **解析**：只取 `user/message` 与 `assistant/message` 里的 `text` 块，跳过 reasoning、工具调用、工具输出；
   过滤 DSH 每轮注入的内部上下文（`<system-reminder>`、runtime context 等），只留真人说的话。
4. **索引**：`~/.dsh/cache/session-recall/index.json`，按 mtime/size 增量更新——只有变化的会话才重新解压解析。
5. **检索**：对索引里的 turns 做子串匹配（`includes`），中文不分词，两字词也能命中。

代码约 470 行，零运行时依赖，只用 Node 内置 `fs / zlib / os / path`。

## 实测数据（本机，Windows 桌面版 DSH 2.0.24-next）

| 指标 | 数值 |
|---|---|
| 会话数 / 轮次 | 340 / 2210 |
| 解析失败 | 0 |
| 首次全量建索引 | ≈ 3.4 s |
| 增量更新（1 个会话变化） | 76–140 ms |
| `session_search` | ≈ 7 ms |
| `session_read` | < 1 ms |
| 索引体积 | 4.4 MB（其中正文 1.93 MB） |

连续自用 7 天，日常「去另一个对话拿东西」的调用没有失败过。

## 已知问题与风险

1. **依赖内部文件格式**：`session.v4.jsonl.zstd` 是 DSH 的实现细节，不是公开 API。DSH 换格式（v5）或换事件字段，
   插件会静默返回空结果，必须跟着改。官方 `sessionQuery` 接缝更稳，但那要求宿主挂载服务、且本机 profile 的
   SQLite 后端是 `openAt: never`。
2. **索引线性膨胀**：全量 JSON，340 会话 4.4 MB。按每天约 8 个新会话推，一年后 20 MB+，每次搜索整份读入并
   `JSON.parse`，几百毫秒量级，内存峰值也高。会话上万时需要分片或换存储。
3. **隐私**：缓存里是会话正文明文。已尽量设成 0600（Windows 上无效），但默认**跨全机可读**这件事本身
   意味着：任何人都能通过 agent 读到你所有工作区的历史对话，包括别的项目里的密钥、私聊。
   目前没有脱敏、没有按工作区白名单、没有「敏感会话排除」。
4. **只读不会改**，但也没有权限分级：agent 能读到的范围=本机全部会话。
5. **命名**：曾用名 `dsh-session-recall` 与 npm 上他人的同功能插件撞名，已改为 `dsh-cross-workspace-recall`
   （npm 上未被占用）。改名的动机是「跨工作区」才是这个插件真正的差异点，「跨会话」是所有同类共有的。

## 想请你评的问题

1. 这东西值得公开发布吗？还是上面那两个方案已经够了，再发一个只会分裂生态、增加维护负担？
2. 直接解析 `session.v4.jsonl.zstd` 是不是坏主意？为了「默认跨全部工作区」这个卖点，值不值得承担格式漂移的风险？
   还是应该改走官方 `sessionQuery`（代价：失去跨工作区的默认能力，或要等宿主支持）？
3. 索引方案（全量 JSON + mtime 增量）在几千到上万会话时的真实表现会怎样？值得现在就换 SQLite/FTS5，
   还是等有人抱怨再说？
4. 「默认跨全机可读 + 明文缓存」的隐私设计，发布前必须补什么？（脱敏？白名单？首次使用确认？）
5. 如果要发，形态怎么选：GitHub 只开源 / 发 npm / 提 PR 进插件市场？考虑到同名包已存在且市场同类很多，
   期望收益有多大？
6. README 和工具命名有没有明显坑？

## 当前状态

- 代码、README、LICENSE(MIT)、`docs/DETAIL.md` 已就绪；单测 9 条全过（纯造数据，不依赖本机真实会话）。
- 未发布：本机没装 git，也没有确定 GitHub 仓库归属，所以仓库只存在于本地目录。
- 作者是个人开发者，与 DSH 官方无关。
