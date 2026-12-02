import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import guard from '../src/session-workspace-guard.js'

const paths = [
  'sessions/ws/Evelyn/session-a/session.v4.jsonl',
  'sessions/ws/Evelyn/session-b/session.v4.jsonl.zstd',
  'sessions/ws/Evelyn/session-c/session.v4.jsonl.zstd.part0001',
  'sessions/ws/Evelyn/skill/file.md',
  'sessions/ws/Evelyn/session-d/session.lock',
]
const owners = guard.cloudOwners(paths)
assert.equal(owners.size, 3)
assert.equal(owners.get('session-a').has('Evelyn'), true)
assert.equal(guard.downloadConflict('session-a', 'Evelyn', new Map(), owners, new Map()), null)
assert.equal(guard.downloadConflict('session-a', '作文', new Map(), owners, new Map()), null)

const both = guard.cloudOwners([
  'sessions/ws/Evelyn/session-a/session.v4.jsonl',
  'sessions/ws/~4F5C~6587/session-a/session.v4.jsonl',
])
assert.match(guard.downloadConflict('session-a', 'Evelyn', new Map(), both, new Map()), /同一会话出现在多个工作区/)
assert.throws(() => guard.assertUniqueCloudOwners(both), /拒绝上传/)

const local = new Map([['session-a', new Set(['作文'])]])
assert.match(guard.downloadConflict('session-a', 'Evelyn', local, owners, new Map()), /本机会话已在其他工作区/)
assert.equal(guard.downloadConflict('session-b', '作文', local, owners, new Map()), null)

const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-session-owner-'))
try {
  await mkdir(path.join(root, 'Evelyn', 'session-a'), { recursive: true })
  await writeFile(path.join(root, 'Evelyn', 'session-a', 'session.v4.jsonl'), '{}\n')
  await mkdir(path.join(root, '~4F5C~6587', 'session-a'), { recursive: true })
  await writeFile(path.join(root, '~4F5C~6587', 'session-a', 'session.v4.jsonl.zstd'), Buffer.from([1]))
  const scanned = await guard.localOwners(root)
  assert.equal(scanned.get('session-a').size, 2)
  assert.match(guard.downloadConflict('session-a', '作文', scanned, new Map(), new Map()), /本机会话已在其他工作区/)
} finally { await rm(root, { recursive: true, force: true }) }
console.log('session workspace guard: PASS (8 assertions)')
