/**
 * dsh-cross-workspace-recall — 跨工作区搜索与读取历史 DSH 会话。
 *
 * 数据来源：`<DSH_HOME>/sessions/<工作区编码>/<sessionId>/session.v4.jsonl.zstd`
 * - 每个文件是「多帧 zstd 拼接」（每次追加一个 frame），必须按 zstd magic 切帧逐帧解压，
 *   否则 zlib 只解出第一帧（也就是只有 session 头）。
 * - 只提取 user/message 与 assistant/message 里的 text 块，跳过 reasoning、工具调用与内部注入。
 *
 * 索引：`<DSH_HOME>/cache/session-recall/index.json`。按文件 mtime/size 增量重建，
 * 首次全量扫描约 4–6 秒（291 个会话），之后每次只重扫变化的会话。
 *
 * 只读：不写任何会话文件；缓存目录由本插件自己创建。
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const SESSIONS_ROOT = join(DSH_HOME, 'sessions')
const CACHE_DIR = join(DSH_HOME, 'cache', 'session-recall')
const INDEX_FILE = join(CACHE_DIR, 'index.json')
const INDEX_VERSION = 2
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** DSH 每轮注入的内部上下文，不算真人说的话。 */
const INTERNAL_PREFIXES = [
  '<system-reminder>',
  'Time sampled while preparing turn',
  '<user_instructions>',
  '<available_skills>',
  'The following information describes your current session',
  'Current runtime context',
  'The user changed the approval policy',
  '[model changed:',
]

function isInternalText(text) {
  const s = String(text || '').trimStart()
  return INTERNAL_PREFIXES.some((p) => s.startsWith(p))
}

/** 多帧 zstd：按 magic 切帧，逐帧解压；尾部不完整帧（会话正在写）跳过。 */
export function decompressFrames(file) {
  const buf = readFileSync(file)
  const starts = []
  let i = 0
  while (i <= buf.length - 4) {
    const idx = buf.indexOf(MAGIC, i)
    if (idx < 0) break
    starts.push(idx)
    i = idx + 1
  }
  const chunks = []
  for (let k = 0; k < starts.length; k++) {
    const s = starts[k]
    const e = k + 1 < starts.length ? starts[k + 1] : buf.length
    try {
      chunks.push(zstdDecompressSync(buf.subarray(s, e)))
    } catch {
      // 正在写入的会话尾部帧可能不完整，跳过即可
    }
  }
  return Buffer.concat(chunks).toString('utf8')
}

function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((c) => c && (c.type === 'text' || c.type === 'input_text'))
    .map((c) => c.text || '')
    .join('\n')
    .trim()
}

export function parseSession(text) {
  const lines = text.split('\n').filter((l) => l.trim())
  const meta = { id: '', cwd: '', title: '', createdAt: null, updatedAt: null, turns: [] }
  let cur = null
  let assistantBuf = []

  function flushAssistant() {
    if (!cur) return
    const t = assistantBuf.join('\n').trim()
    if (t) cur.assistant.push(t)
    assistantBuf = []
  }

  for (const line of lines) {
    let ev
    try {
      ev = JSON.parse(line)
    } catch {
      continue
    }
    const t = ev.type
    if (t === 'session') {
      meta.id = ev.id || meta.id
      meta.cwd = ev.cwd || meta.cwd
      meta.createdAt = ev.createdAt || meta.createdAt
    } else if (t === 'user/message') {
      flushAssistant()
      const d = ev.data || {}
      const txt = textOf(d.content)
      if (txt && !isInternalText(txt)) {
        cur = { time: ev.time || 0, user: txt, assistant: [] }
        meta.turns.push(cur)
      }
    } else if (t === 'assistant/message') {
      const d = ev.data || {}
      const msg = d.message || {}
      const txt = textOf(msg.content)
      if (txt) assistantBuf.push(txt)
      if (ev.time) meta.updatedAt = ev.time
    } else if (t === 'session/title') {
      const ti = (ev.data || {}).title
      if (ti) meta.title = ti
    } else if (t === 'session/title-llm-request' || t === 'turn/start') {
      if (ev.time) meta.updatedAt = ev.time
    }
  }
  flushAssistant()
  return meta
}

function scanSessionFiles() {
  const out = []
  if (!existsSync(SESSIONS_ROOT)) return out
  for (const ws of readdirSync(SESSIONS_ROOT, { withFileTypes: true })) {
    if (!ws.isDirectory()) continue
    const wsDir = join(SESSIONS_ROOT, ws.name)
    let subs
    try {
      subs = readdirSync(wsDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const sd of subs) {
      if (!sd.isDirectory()) continue
      const file = join(wsDir, sd.name, 'session.v4.jsonl.zstd')
      if (!existsSync(file)) continue
      try {
        const st = statSync(file)
        out.push({ id: sd.name, file, mtimeMs: st.mtimeMs, size: st.size, workspaceDir: ws.name })
      } catch {
        // 文件正在被替换/删除，跳过
      }
    }
  }
  return out
}

function fmtTime(ms) {
  if (!ms) return '-'
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 去掉孤立代理项（lone surrogate）：UTF-16 切片可能把 emoji 从中间切开，
 *  这种字符进入工具输出后会让下游严格 JSON 解析器直接拒收整条请求。 */
function wellFormed(s) {
  const t = String(s ?? '')
  if (typeof t.toWellFormed === 'function') return t.toWellFormed()
  return t.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')
}

function clip(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  if (t.length <= n) return t
  let end = n
  // 不要把代理对（emoji 等）从中间切开
  if (end > 0) {
    const code = t.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end--
  }
  return wellFormed(t.slice(0, end) + '…')
}

function shortId(id) {
  return String(id || '').replace(/^session-/, '').slice(0, 8)
}

let indexPromise = null

/** 读取旧索引（版本不符或损坏返回 null）。 */
async function loadIndexFile() {
  try {
    if (!existsSync(INDEX_FILE)) return null
    const raw = await readFile(INDEX_FILE, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || parsed.version !== INDEX_VERSION || !Array.isArray(parsed.sessions)) return null
    return parsed
  } catch {
    return null
  }
}

async function saveIndexFile(index) {
  await mkdir(CACHE_DIR, { recursive: true })
  const tmp = INDEX_FILE + '.tmp'
  await writeFile(tmp, JSON.stringify(index), 'utf8')
  await rename(tmp, INDEX_FILE)
  // 索引里有会话正文，尽量别让同机其他用户读到（Windows 上 chmod 基本无效，静默忽略）
  try {
    await chmod(INDEX_FILE, 0o600)
  } catch {
    /* 不支持 chmod 的文件系统忽略 */
  }
}

/** 增量重建：只重扫 mtime/size 变化的会话。 */
async function rebuildIndex() {
  const old = await loadIndexFile()
  const oldMap = new Map((old?.sessions || []).map((s) => [s.id, s]))
  const files = scanSessionFiles()
  const sessions = []
  let parsed = 0

  for (const f of files) {
    const existing = oldMap.get(f.id)
    if (existing && existing.mtimeMs === f.mtimeMs && existing.size === f.size) {
      sessions.push(existing)
      continue
    }
    try {
      const text = decompressFrames(f.file)
      const meta = parseSession(text)
      sessions.push({
        id: f.id,
        file: f.file,
        cwd: meta.cwd,
        title: meta.title,
        createdAt: meta.createdAt,
        updatedAt: meta.updatedAt,
        mtimeMs: f.mtimeMs,
        size: f.size,
        turns: meta.turns,
      })
      parsed++
    } catch (error) {
      // 单个会话解析失败不影响其余会话
      sessions.push({
        id: f.id,
        file: f.file,
        cwd: '',
        title: '',
        createdAt: null,
        updatedAt: null,
        mtimeMs: f.mtimeMs,
        size: f.size,
        turns: [],
        error: String(error && error.message ? error.message : error),
      })
    }
  }

  sessions.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
  const index = { version: INDEX_VERSION, builtAt: Date.now(), sessions }
  await saveIndexFile(index)
  return { index, parsed, total: sessions.length }
}

/** 获取索引（并发调用共享同一次构建）。 */
export function ensureIndex() {
  if (!indexPromise) {
    indexPromise = rebuildIndex().finally(() => {
      indexPromise = null
    })
  }
  return indexPromise
}

/** 搜索：返回结构化命中。 */
export function searchSessions(index, query, options = {}) {
  const needle = String(query || '').trim().toLowerCase()
  if (!needle) throw new Error('query 不能为空：给一个关键词或短语（中文任意子串可命中）。')
  const limit = Math.min(50, Math.max(1, Number(options.limit) || 15))
  const workspace = options.workspace ? String(options.workspace).trim().toLowerCase() : ''
  const hits = []

  for (const session of index.sessions || []) {
    if (workspace && !String(session.cwd || '').toLowerCase().includes(workspace)) continue
    const turns = (session.turns || []).filter((t) => {
      const hay = t.user + '\n' + (t.assistant || []).join('\n')
      return hay.toLowerCase().includes(needle)
    })
    if (turns.length === 0) continue
    hits.push({ session, turns })
  }

  return { hits: hits.slice(0, limit), totalMatched: hits.length }
}

export function renderSearch(result, query) {
  const { hits, totalMatched } = result
  if (hits.length === 0) return `没有找到包含「${query}」的会话。可以换关键词，或用更短的词（中文两字词也能命中）。`
  const lines = [`找到 ${totalMatched} 个会话包含「${query}」${hits.length < totalMatched ? `（显示前 ${hits.length} 个）` : ''}：`]
  hits.forEach((hit, i) => {
    const s = hit.session
    const title = s.title || '(无标题)'
    lines.push('')
    lines.push(`${i + 1}. ${title}`)
    lines.push(`   会话: ${s.id}`)
    lines.push(`   工作区: ${s.cwd || '未知'}`)
    lines.push(`   最后活动: ${fmtTime(s.updatedAt || s.createdAt)} · ${(s.turns || []).length} 轮`)
    const shown = hit.turns.slice(0, 3)
    for (const t of shown) {
      lines.push(`   命中 [${fmtTime(t.time)}] 用户: ${clip(t.user, 260)}`)
      const a = (t.assistant || []).join(' ')
      if (a) lines.push(`        助手: ${clip(a, 300)}`)
    }
    if (hit.turns.length > 3) lines.push(`   （还有 ${hit.turns.length - 3} 条命中未显示，用 session_read 展开）`)
  })
  lines.push('')
  lines.push('用 session_read { session_id } 读取某个会话的轮次时间线；可加 last 或 query 限定范围。')
  return lines.join('\n')
}

/** 解析目标会话：session_id 优先，其次标题关键词。 */
export function resolveSession(index, { sessionId, title }) {
  const id = sessionId ? String(sessionId).trim() : ''
  if (id) {
    const exact = (index.sessions || []).find((s) => s.id === id)
    if (exact) return { session: exact }
    const partial = (index.sessions || []).filter((s) => s.id.includes(id))
    if (partial.length === 1) return { session: partial[0] }
    if (partial.length > 1) return { candidates: partial }
    return { missing: id }
  }
  const keyword = title ? String(title).trim() : ''
  if (!keyword) throw new Error('给 session_id 或 title 之一。')
  const matches = (index.sessions || []).filter((s) => (s.title || '').includes(keyword))
  if (matches.length === 1) return { session: matches[0] }
  if (matches.length > 1) return { candidates: matches }
  return { missing: keyword }
}

function renderCandidates(keyword, candidates) {
  const lines = [`「${keyword}」匹配到 ${candidates.length} 个会话，请用 session_id 或更完整的标题指定：`]
  candidates.slice(0, 12).forEach((s, i) => {
    lines.push(`${i + 1}. ${s.title || '(无标题)'} · ${s.id} · ${fmtTime(s.updatedAt || s.createdAt)} · ${s.cwd || '未知'}`)
  })
  if (candidates.length > 12) lines.push(`（还有 ${candidates.length - 12} 个未列出）`)
  return lines.join('\n')
}

/** 读取：返回文本时间线。 */
export function renderSession(index, { sessionId, title, last, query, maxChars, maxTurns }) {
  const resolved = resolveSession(index, { sessionId, title })
  if (resolved.missing !== undefined) {
    return `没有找到会话「${resolved.missing}」。先用 session_search 找关键词，或改用更完整的标题。`
  }
  if (resolved.candidates) return renderCandidates(sessionId || title, resolved.candidates)

  const s = resolved.session
  const assistantCap = Math.min(6000, Math.max(200, Number(maxChars) || 1500))
  const turnCap = Math.min(50, Math.max(1, Number(maxTurns) || 12))
  let turns = s.turns || []
  if (query) {
    const needle = String(query).toLowerCase()
    turns = turns.filter((t) => (t.user + '\n' + (t.assistant || []).join('\n')).toLowerCase().includes(needle))
  }
  const total = turns.length
  if (turns.length === 0) {
    return `会话「${s.title || s.id}」没有可显示的内容${query ? `（没有包含「${query}」的轮次）` : ''}。`
  }
  if (turns.length > turnCap) turns = turns.slice(-turnCap)

  const lines = [
    `# ${s.title || '(无标题)'}`,
    `会话: ${s.id}`,
    `工作区: ${s.cwd || '未知'}`,
    `共 ${(s.turns || []).length} 轮，显示 ${turns.length} 轮${total > turnCap ? `（最多 ${turnCap} 轮，用 last 调整；当前为最后 ${turnCap} 轮）` : ''} | 最后活动 ${fmtTime(s.updatedAt || s.createdAt)}`,
  ]
  for (const t of turns) {
    lines.push('')
    lines.push(`--- [${fmtTime(t.time)}] 用户: ${clip(t.user, 1200)}`)
    for (const a of t.assistant || []) {
      lines.push(`    助手: ${clip(a, assistantCap)}`)
    }
  }
  return lines.join('\n')
}

export const name = 'dsh-cross-workspace-recall'

/** 只依赖 tools 服务；工作目录不需要（数据源固定在 DSH_HOME）。 */
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const settings = {
    maxSearchResults: 15,
    maxAssistantChars: 1500,
    maxReadTurns: 12,
    ...(config && typeof config === 'object' ? config : {}),
  }
  const log = (text) => {
    try {
      ctx.logger?.info?.('[session-recall] ' + text)
    } catch {
      /* 日志失败不影响功能 */
    }
  }

  // 后台预热索引，首次约 4–6 秒，不阻塞 DSH 启动。
  ensureIndex()
    .then((r) => log(`索引就绪：${r.total} 个会话（本次解析 ${r.parsed} 个）`))
    .catch((e) => log('索引预建失败：' + (e && e.message ? e.message : e)))

  const searchTool = {
    name: 'session_search',
    description:
      '搜索本机所有工作区的历史会话（包括「另一个对话」「另一个工作区」）。返回命中会话的标题、工作区、最后活动时间与命中轮次片段。'
      + '按子串匹配，中文两字词也能命中；结果按最近活动倒序。只读，不修改任何会话。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词或短语，按原样子串匹配（不要加引号或通配符）。' },
        workspace: { type: 'string', description: '可选：只搜工作区路径包含该子串的会话，例如「插件安装」或「Gemini」。' },
        limit: { type: 'integer', description: '最多返回几个会话，默认 15，最大 50。' },
      },
      required: ['query'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: wellFormed(typeof value === 'string' ? value : JSON.stringify(value, null, 2)) }],
    },
    async execute(args) {
      const { index } = await ensureIndex()
      // 工具参数优先；没给就用配置默认值
      const limit = args?.limit !== undefined && args?.limit !== null ? args.limit : settings.maxSearchResults
      const result = searchSessions(index, args?.query, { workspace: args?.workspace, limit })
      return renderSearch(result, String(args?.query || '').trim())
    },
  }

  const readTool = {
    name: 'session_read',
    description:
      '读取一个历史会话的轮次时间线（用户消息 + 助手回复）。先 session_search 找到目标，再用它展开。'
      + '支持只读最后 N 轮或用关键词过滤；不返回思考过程与工具调用。',
    parameters: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: '会话 id（session_search 结果里有）。与 title 二选一。' },
        title: { type: 'string', description: '会话标题关键词。匹配多个时会返回候选列表让你再指定。' },
        last: { type: 'integer', description: '只看最后 N 轮，默认取配置的 maxReadTurns（12）。' },
        query: { type: 'string', description: '只显示包含该关键词的轮次。' },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: wellFormed(typeof value === 'string' ? value : JSON.stringify(value, null, 2)) }],
    },
    async execute(args) {
      const hasTarget =
        (args?.session_id !== undefined && String(args.session_id).trim() !== '') ||
        (args?.title !== undefined && String(args.title).trim() !== '')
      if (!hasTarget) {
        return '请给 session_id 或 title 之一。不知道是哪个会话时，先用 session_search 搜关键词（中文两字词也能命中）。'
      }
      const { index } = await ensureIndex()
      return renderSession(index, {
        sessionId: args?.session_id,
        title: args?.title,
        last: args?.last,
        query: args?.query,
        maxChars: settings.maxAssistantChars,
        maxTurns: args?.last || settings.maxReadTurns,
      })
    },
  }

  ctx.effect(() => {
    const disposers = [searchTool, readTool].map((tool) => ctx.tools.register(tool))
    log('工具 session_search / session_read 已注册')
    return () => {
      for (const dispose of disposers) {
        try {
          dispose?.()
        } catch {
          /* ignore */
        }
      }
    }
  }, 'dsh-cross-workspace-recall: tools')
}
