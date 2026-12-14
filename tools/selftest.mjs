/**
 * 自测：不经过 DSH，直接构建索引并渲染一遍。
 *   & "C:\Program Files\DSH NEXT\DSH NEXT.exe" tools/selftest.mjs "桌宠"
 * 需要 ELECTRON_RUN_AS_NODE=1（DSH 自带 Node 24 才有 zstdDecompressSync）。
 */
import { ensureIndex, searchSessions, renderSearch, renderSession } from '../index.js'

const query = process.argv[2] || '桌宠'
const started = Date.now()
const { index, parsed, total } = await ensureIndex()
const buildMs = Date.now() - started
console.log(`索引: ${total} 个会话（本次解析 ${parsed} 个）· 构建 ${buildMs} ms`)

const searchStart = Date.now()
const result = searchSessions(index, query, { limit: 3 })
console.log(`搜索「${query}」: ${result.totalMatched} 个会话 · ${Date.now() - searchStart} ms`)
console.log(renderSearch(result, query))

console.log('\n================ read 测试 ================')
const readStart = Date.now()
console.log(renderSession(index, { title: '参考Gemini', maxTurns: 2 }))
console.log(`read 耗时 ${Date.now() - readStart} ms`)
