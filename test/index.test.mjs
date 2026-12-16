/**
 * 纯造数据的单测：不读真实 ~/.dsh/sessions，在任何机器上都能跑。
 *
 *   node --test test/
 *   # 本机没有独立 node 时：
 *   $env:ELECTRON_RUN_AS_NODE=1; & "C:\Program Files\DSH NEXT\DSH NEXT.exe" --test test/
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

// index.js 在模块加载时读取 DSH_HOME，必须先设好再动态 import
const home = mkdtempSync(join(tmpdir(), 'dsh-session-recall-test-'))
process.env.DSH_HOME = home

const {
  decompressFrames,
  ensureIndex,
  parseSession,
  renderSearch,
  renderSession,
  resolveSession,
  searchSessions,
} = await import('../index.js')

after(() => rmSync(home, { recursive: true, force: true }))

const SESSIONS = join(home, 'sessions')

const header = (id, cwd) => JSON.stringify({ type: 'session', id, cwd, createdAt: 1700000000000 })
const user = (time, text) => JSON.stringify({ type: 'user/message', time, data: { content: [{ type: 'text', text }] } })
const assistant = (time, text) =>
  JSON.stringify({ type: 'assistant/message', time, data: { message: { content: [{ type: 'text', text }] } } })
const title = (text) => JSON.stringify({ type: 'session/title', data: { title: text } })

/** 每帧压成独立 zstd frame 再拼接，和 DSH 的追加写一致。 */
function writeSession(workspace, sessionId, frames) {
  const dir = join(SESSIONS, workspace, sessionId)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl.zstd')
  const bufs = frames.map((lines) => zstdCompressSync(Buffer.from(lines.join('\n') + '\n', 'utf8')))
  writeFileSync(file, Buffer.concat(bufs))
  return file
}

const alphaA = writeSession('alpha', 'session-aaa', [
  [header('session-aaa', 'C:\\work\\alpha'), user(1700000001000, '帮我看下桌宠的眨眼缩头'), assistant(1700000002000, '根因是整块头部贴回')],
  [user(1700000003000, '那索引会不会膨胀'), assistant(1700000004000, '会随会话线性增长'), title('眨眼修复')],
])
const alphaB = writeSession('alpha', 'session-bbb', [
  [header('session-bbb', 'C:\\work\\alpha'), user(1700000010000, '桌宠今天的日志整理一下'), assistant(1700000011000, '已按天归档'), title('桌宠日志')],
])
const betaC = writeSession('beta', 'session-ccc', [
  [header('session-ccc', 'C:\\work\\beta'), user(1700000020000, '桌宠配置怎么改'), assistant(1700000021000, '改 cordis.patch.yml'), title('桌宠配置')],
])

// 尾部半截帧：会话正在写时可能出现
const truncFile = writeSession('beta', 'session-trunc', [
  [header('session-trunc', 'C:\\work\\beta'), user(1700000030000, '截断测试前半段')],
])
{
  const full = zstdCompressSync(Buffer.from(user(1700000031000, '截断测试后半段') + '\n', 'utf8'))
  const { appendFileSync } = await import('node:fs')
  appendFileSync(truncFile, full.subarray(0, Math.floor(full.length / 2)))
}

// 内部注入的 user 消息不算真人发言
const internalPrefix = writeSession('alpha', 'session-internal', [
  [
    header('session-internal', 'C:\\work\\alpha'),
    user(1700000040000, '<system-reminder>\nCurrent working directory: C:\\work\\alpha'),
    user(1700000041000, '这条才是真人说的'),
    assistant(1700000042000, '收到'),
    title('内部前缀过滤'),
  ],
])

test('decompressFrames 逐帧解压多帧 zstd，并跳过尾部半截帧', () => {
  const text = decompressFrames(truncFile)
  assert.match(text, /截断测试前半段/)
  assert.doesNotMatch(text, /截断测试后半段/)
})

test('parseSession 过滤内部注入、提取标题与轮次', () => {
  const meta = parseSession(decompressFrames(internalPrefix))
  assert.equal(meta.title, '内部前缀过滤')
  assert.equal(meta.turns.length, 1)
  assert.equal(meta.turns[0].user, '这条才是真人说的')
  assert.deepEqual(meta.turns[0].assistant, ['收到'])
})

test('parseSession 合并跨帧的轮次与标题', () => {
  const meta = parseSession(decompressFrames(alphaA))
  assert.equal(meta.title, '眨眼修复')
  assert.equal(meta.turns.length, 2)
  assert.equal(meta.turns[0].user, '帮我看下桌宠的眨眼缩头')
})

test('ensureIndex 建索引并统计到全部会话', async () => {
  const { index, total } = await ensureIndex()
  assert.equal(total, 5)
  assert.equal(index.sessions.length, 5)
})

test('搜索：中文子串、工作区过滤、无命中', async () => {
  const { index } = await ensureIndex()

  const all = searchSessions(index, '桌宠')
  assert.equal(all.totalMatched, 3)

  const scoped = searchSessions(index, '桌宠', { workspace: 'alpha' })
  assert.equal(scoped.totalMatched, 2)
  assert.ok(scoped.hits.every((hit) => hit.session.cwd.includes('alpha')))

  const none = searchSessions(index, '这个词根本不存在')
  assert.equal(none.totalMatched, 0)
  assert.match(renderSearch(none, '这个词根本不存在'), /没有找到/)
})

test('搜索：空 query 直接报错', async () => {
  const { index } = await ensureIndex()
  assert.throws(() => searchSessions(index, '   '), /query 不能为空/)
})

test('resolveSession：唯一标题、多个候选、找不到', async () => {
  const { index } = await ensureIndex()

  const one = resolveSession(index, { title: '桌宠日志' })
  assert.equal(one.session.id, 'session-bbb')

  const many = resolveSession(index, { title: '桌宠' })
  assert.equal(many.candidates.length, 2)

  const missing = resolveSession(index, { title: '没有这个会话' })
  assert.equal(missing.missing, '没有这个会话')

  assert.throws(() => resolveSession(index, {}), /给 session_id 或 title 之一/)
})

test('renderSession：按标题读出时间线，last 截断，query 过滤', async () => {
  const { index } = await ensureIndex()

  const full = renderSession(index, { title: '眨眼修复' })
  assert.match(full, /# 眨眼修复/)
  assert.match(full, /帮我看下桌宠的眨眼缩头/)
  assert.match(full, /根因是整块头部贴回/)

  const lastOne = renderSession(index, { sessionId: 'session-aaa', maxTurns: 1 })
  assert.match(lastOne, /索引会不会膨胀/)
  assert.doesNotMatch(lastOne, /眨眼缩头/)

  const filtered = renderSession(index, { sessionId: 'session-aaa', query: '根因' })
  assert.equal(filtered.split('--- [').length, 2)
  assert.match(filtered, /根因是整块头部贴回/)

  const readById = renderSession(index, { sessionId: 'session-aaa' })
  assert.match(readById, /共 2 轮/)
})

test('索引缓存可复用：第二次构建时没有文件变化就不重新解析', async () => {
  const first = await ensureIndex()
  assert.equal(first.parsed, 0)
})

function hasLoneSurrogate(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i++
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true
    }
  }
  return false
}

test('截断时不把 emoji 劈成孤立代理项（否则下游 JSON 解析会整条拒收）', () => {
  const emoji = '😋'

  // 用户片段截断点 260（搜索）/ 1200（读取）正好落在 emoji 的高代理项上
  const userText = 'u'.repeat(259) + emoji + 'mid' + 'q'.repeat(1199 - 264) + emoji + 'user-tail'
  // 助手片段截断点 300（搜索）/ 1500（读取）正好落在 emoji 的高代理项上
  const assistantText = 'a'.repeat(299) + emoji + 'mid' + 'z'.repeat(1499 - 304) + emoji + 'asst-tail'

  const fake = {
    sessions: [
      {
        id: 'session-emoji',
        cwd: 'C:\\work\\emoji',
        title: 'emoji 边界',
        updatedAt: 1700000000000,
        turns: [
          { time: 1700000000000, user: userText, assistant: [assistantText] },
          { time: 1700000001000, user: '你好😋世界', assistant: ['收到😋'] },
        ],
      },
    ],
  }

  const searchOut = renderSearch(searchSessions(fake, 'tail', { limit: 5 }), 'tail')
  assert.equal(hasLoneSurrogate(searchOut), false, 'session_search 输出含孤立代理项')

  const readOut = renderSession(fake, { sessionId: 'session-emoji' })
  assert.equal(hasLoneSurrogate(readOut), false, 'session_read 输出含孤立代理项')

  // 不在截断边界上的 emoji 必须原样保留
  assert.match(readOut, /你好😋世界/)
  assert.match(readOut, /收到😋/)
})
