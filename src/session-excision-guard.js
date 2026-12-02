'use strict'

// 2026-11-30: SK rewrites seq after an excision. A device-local guard records
// only stable native message identities, never content or seq. Do not mirror it.
const fs = require('node:fs/promises')
const { join, basename, dirname } = require('node:path')
const { zstdDecompressSync } = require('node:zlib')
const { zstdFrameEnd } = require('./sessions-jsonl.js')

const SESSION_ID = /^session-[A-Za-z0-9][A-Za-z0-9_-]{0,127}(?![\s\S])/
const SESSION_PAYLOAD = /^session\.v4\.jsonl(?:\.zstd(?:\.part\d{4})?)?(?![\s\S])/
const DIRECTORY = 'session-excision-guards'
const REMOVED = '删轮保护：候选含本机已删消息，保留本机会话'
const INVALID_GUARD = '删轮保护：本机保护记录不可读或格式无效，未覆盖'
const INVALID_CANDIDATE = '删轮保护：候选不可读或格式无效，未覆盖'

function identityKey(type, time, id) {
  if ((type !== 'user/message' && type !== 'assistant/message') ||
      !Number.isSafeInteger(time) || time < 0 || typeof id !== 'string' || !id.length) return null
  return JSON.stringify([type, time, id])
}

function eventKey(event) {
  if (event?.surfaceOp !== 'append') return null
  return identityKey(event.type, event.time,
    event.type === 'user/message' ? event.data?.id : event.data?.message?.id)
}

function sessionIdForPayload(path) {
  if (!SESSION_PAYLOAD.test(basename(path))) return null
  const id = basename(dirname(path))
  return SESSION_ID.test(id) ? id : null
}

async function readGuard(home, id) {
  if (typeof id !== 'string' || !SESSION_ID.test(id)) return null
  let text
  try { text = await fs.readFile(join(home, DIRECTORY, id + '.json'), 'utf8') }
  catch (e) { return e?.code === 'ENOENT' ? null : { error: INVALID_GUARD } }
  try {
    const doc = JSON.parse(text)
    if (doc?.version !== 1 || !Array.isArray(doc.removed) || !doc.removed.length) return { error: INVALID_GUARD }
    const keys = new Set(doc.removed.map(e => identityKey(e?.type, e?.time, e?.id)))
    return keys.has(null) ? { error: INVALID_GUARD } : { keys }
  } catch { return { error: INVALID_GUARD } }
}

function checkLines(lines, guard) {
  for (const line of lines) {
    if (!line.trim()) continue
    const event = JSON.parse(line)
    if (guard.keys.has(eventKey(event))) return REMOVED
  }
  return null
}

// Parse contiguous native frames instead of silently skipping bad regions or
// matching magic bytes inside a compressed block. Part chains must be joined first.
function checkZstd(buf, guard) {
  if (!Buffer.isBuffer(buf) || !buf.length) return INVALID_CANDIDATE
  for (let offset = 0; offset < buf.length;) {
    if (offset + 4 > buf.length || buf.readUInt32LE(offset) !== 0xfd2fb528) return INVALID_CANDIDATE
    const end = zstdFrameEnd(buf, offset)
    if (end <= offset) return INVALID_CANDIDATE
    const reason = checkLines(zstdDecompressSync(buf.subarray(offset, end)).toString('utf8').split('\n'), guard)
    if (reason) return reason
    offset = end
  }
  return null
}

// The loader is invoked only for a guarded session. It must supply exactly the
// bytes (or lines) used by the caller, including all components of a split file.
async function checkCandidate(guard, load, format) {
  if (!guard) return null
  if (guard.error) return guard.error
  try {
    const payload = await load()
    if (format === 'zstd') return checkZstd(payload, guard)
    const lines = Array.isArray(payload) ? payload : Buffer.isBuffer(payload) ? payload.toString('utf8').split('\n') : null
    return lines?.some(line => line.trim()) ? checkLines(lines, guard) : INVALID_CANDIDATE
  } catch { return INVALID_CANDIDATE }
}

module.exports = { DIRECTORY, sessionIdForPayload, readGuard, checkCandidate, INVALID_CANDIDATE }
