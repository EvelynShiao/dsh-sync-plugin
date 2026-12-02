import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const { DIRECTORY, sessionIdForPayload, readGuard, checkCandidate } = require('../src/session-excision-guard.js')
const { buildSessionZstd } = require('../src/sessions-jsonl.js')
const { applyRemotePullPlan, BROWSE_REF, pruneLocalOnlySessions } = require('../src/index.js').__internals
const sid = 'session-abc12345'
const otherSid = 'session-xyz12345'
const rawFile = 'session.v4.jsonl.zstd'
const textFile = 'session.v4.jsonl'
const user = { seq: 0, time: 100, type: 'user/message', surfaceOp: 'append', data: { id: 'user-synthetic-id' } }
const assistant = { seq: 1, time: 200, type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, stream: [], message: { id: 'assistant-synthetic-id' } } }
const cleaned = { ...user, time: 250, data: { id: 'keep-synthetic-id' } }
const marker = { version: 1, removed: [
  { type: user.type, time: user.time, id: user.data.id },
  { type: assistant.type, time: assistant.time, id: assistant.data.message.id },
] }
const header = { type: 'session', cwd: '/synthetic/Fixture' }
const linesOf = (...events) => [header, ...events].map(e => JSON.stringify(e))
const zstd = (...events) => buildSessionZstd(linesOf(...events))
const put = async (path, value) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, value) }
const saveGuard = (home, id = sid, doc = marker) => put(join(home, DIRECTORY, id + '.json'), JSON.stringify(doc))
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-excision-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = root
  t.after(async () => {
    if (prev === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev
    await rm(root, { recursive: true, force: true })
  })
  await saveGuard(root)
  return root
}

test('identity uses type/time/id, never seq or merely similar text', async t => {
  const home = await fixture(t)
  const guard = await readGuard(home, sid)
  assert.match(await checkCandidate(guard, () => linesOf({ ...user, seq: 26 }), 'jsonl'), /含本机已删消息/)
  assert.match(await checkCandidate(guard, () => zstd({ ...assistant, seq: 43 }), 'zstd'), /含本机已删消息/)
  const sameTimeOtherId = { ...user, data: { id: 'different' } }
  const sameIdOtherTime = { ...user, time: 101 }
  const legacy = { ...user, data: { content: 'synthetic fixture' } }
  const replacement = { ...assistant, surfaceOp: { op: 'replace' } }
  const otherType = { ...user, type: 'assistant/message', data: { message: { id: user.data.id } } }
  assert.equal(await checkCandidate(guard, () => linesOf(sameTimeOtherId, sameIdOtherTime, legacy, replacement, otherType), 'jsonl'), null)
  assert.equal(await checkCandidate(guard, () => zstd(cleaned), 'zstd'), null)
  assert.equal(await checkCandidate(await readGuard(home, otherSid), () => assert.fail('unguarded copy decoded'), 'jsonl'), null)
  assert.equal(await readGuard(home, '../session-abc12345'), null)
  assert.equal(await readGuard(home, sid + '\n'), null)
  assert.equal(sessionIdForPayload(join(home, sid, rawFile)), sid)
  assert.equal(sessionIdForPayload(join(home, sid, `${rawFile}.bak`)), null)
})

test('malformed local marker or undecodable guarded candidate retains live bytes', async t => {
  const home = await fixture(t)
  const guard = await readGuard(home, sid)
  const garbage = Buffer.concat([zstd(cleaned), Buffer.from('invalid tail')])
  assert.match(await checkCandidate(guard, () => garbage, 'zstd'), /候选不可读/)
  assert.match(await checkCandidate(guard, () => '{bad json', 'jsonl'), /候选不可读/)
  await saveGuard(home, sid, { version: 2, removed: marker.removed })
  assert.match(await checkCandidate(await readGuard(home, sid), () => assert.fail('invalid marker'), 'jsonl'), /保护记录不可读/)
})

test('selective remote pulls protect raw, text and the whole split chain', async t => {
  const home = await fixture(t)
  const repo = join(home, 'synthetic-shadow')
  const live = join(home, 'sessions')
  await mkdir(repo, { recursive: true })
  const git = args => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: {
    ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test',
  } }).trim()
  git(['init', '-q'])
  const sources = [
    [`sessions/raw/${sid}/${rawFile}`, zstd(user)],
    [`sessions/text/${sid}/${textFile}`, linesOf(user).join('\n')],
    [`sessions/clean/${sid}/${rawFile}`, zstd(cleaned)],
    [`sessions/other/${otherSid}/${rawFile}`, zstd(user)],
  ]
  const binary = zstd(user, assistant)
  const split = 17
  sources.push([`sessions/parts/${sid}/${rawFile}.part0000`, binary.subarray(0, split)])
  sources.push([`sessions/parts/${sid}/${rawFile}.part0001`, binary.subarray(split)])
  for (const [name, bytes] of sources) await put(join(repo, name), bytes)
  const existing = zstd(cleaned)
  const localRaw = join(live, 'raw', sid, rawFile)
  await put(localRaw, existing)
  git(['add', '.'])
  const tree = git(['write-tree'])
  const rev = git(['commit-tree', tree, '-m', 'synthetic regression fixture'])
  git(['update-ref', BROWSE_REF, rev])
  const roots = { sessions: live, dshSkills: join(home, 'skills'), agentsSkills: join(home, 'agents'), agentsLock: join(home, 'agent-lock'), settingsFile: join(home, 'settings'), profiles: join(home, 'profiles') }
  const plan = sources.map(([remotePath]) => ({ action: 'apply', remotePath, logicalPath: remotePath }))
  const result = await applyRemotePullPlan('git', {}, { repoDir: repo, state: {}, roots }, plan)
  assert.equal(result.applied, 2)
  assert.equal(result.failed.length, 4)
  assert(result.failed.every(f => /含本机已删消息/.test(f.error)))
  assert.deepEqual(await readFile(localRaw), existing)
  assert.deepEqual(await readFile(join(live, 'clean', sid, rawFile)), zstd(cleaned))
  assert.deepEqual(await readFile(join(live, 'other', otherSid, rawFile)), zstd(user))
  await assert.rejects(readFile(join(live, 'parts', sid, rawFile + '.part0000')), { code: 'ENOENT' })
  await assert.rejects(readFile(join(live, 'text', sid, textFile)), { code: 'ENOENT' })
})

test('force mode does not prune guarded local-only sessions', async t => {
  const home = await fixture(t)
  const targetWs = { path: join(home, 'Fixture') }
  const targetDirName = 'fixture-live-dir'
  const live = join(home, 'sessions', targetDirName)
  const repo = join(home, 'synthetic-shadow')
  const guardPath = join(home, DIRECTORY, sid + '.json')
  const oldBytes = await readFile(guardPath)
  await put(join(home, 'storages', 'workspace.json'), JSON.stringify({ tables: { workspaces: { fixture: targetWs } } }))
  await mkdir(join(repo, 'sessions', 'ws', 'Fixture'), { recursive: true })
  await put(join(live, sid, rawFile), zstd(cleaned))
  await put(join(live, otherSid, rawFile), zstd(cleaned))
  const groups = new Map([['Fixture', { targetWs, targetDirName }]])
  const result = await pruneLocalOnlySessions(repo, groups, { eff: { sessionsDeleteSync: true }, ctx: {}, state: {}, force: true })
  assert.deepEqual(result.prunedIds, [otherSid])
  assert.match(result.guarded[0], /删轮保护/)
  assert.deepEqual(await readFile(join(live, sid, rawFile)), zstd(cleaned))
  assert.deepEqual(await readFile(guardPath), oldBytes)
})

test('active force download rejects stale JSONL, raw and parts while landing clean alternates', async t => {
  const home = await fixture(t)
  const repo = join(home, 'fixture-origin')
  const wsPath = '/synthetic/Fixture'
  const alternate = 'session-abc12346'
  const raw = 'session-abc12347'
  const parts = 'session-abc12348'
  for (const id of [alternate, raw, parts]) await saveGuard(home, id)
  await mkdir(repo)
  const git = args => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: {
    ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test',
  } }).trim()
  git(['init', '-q', '-b', 'main'])
  const live = join(home, 'sessions', '--synthetic-Fixture--')
  await put(join(home, 'storages', 'workspace.json'), JSON.stringify({ global: { workspaceIds: ['fixture'] }, tables: {
    workspaces: { fixture: { path: wsPath, title: 'Fixture', sessionIds: [sid, alternate, raw, parts] } },
  } }))
  await put(join(home, 'dsh-sync', 'state.json'), JSON.stringify({ instanceId: 'fixture-instance' }))
  const oldBytes = zstd(cleaned)
  for (const id of [sid, alternate, raw, parts]) await put(join(live, id, rawFile), oldBytes)
  const landing = { ...cleaned, time: 500 }
  const staleMax = { ...assistant, time: 1000 } // exact user match, but newer than clean alternate
  await put(join(repo, 'sessions', 'ws', 'Fixture', sid, textFile), linesOf(user).join('\n'))
  await put(join(repo, 'sessions', 'ws', 'Fixture', raw, rawFile), zstd(user))
  const partBytes = zstd(user, assistant)
  await put(join(repo, 'sessions', 'ws', 'Fixture', parts, rawFile + '.part0000'), partBytes.subarray(0, 17))
  await put(join(repo, 'sessions', 'ws', 'Fixture', parts, rawFile + '.part0001'), partBytes.subarray(17))
  await put(join(repo, 'sessions', 'ws', 'Fixture', alternate, textFile), linesOf(landing).join('\n'))
  await put(join(repo, 'sessions', '--remote-Fixture--', alternate, rawFile), zstd(user, staleMax))
  await put(join(repo, 'sessions', 'ws', 'Fixture', otherSid, textFile), linesOf(user).join('\n'))
  git(['add', '.'])
  const rev = git(['commit-tree', git(['write-tree']), '-m', 'synthetic download fixture'])
  git(['update-ref', 'refs/heads/main', rev])

  const plugin = require('../src/index.js')
  let handler
  const registry = { resolveByPath: async () => ({ detachSession: async () => {}, attachSession: async () => {} }) }
  plugin.apply({
    effect: (fn, label) => { if (label === 'dsh-sync: api route') fn() },
    webServer: { register: route => { handler = route.handler } },
    logger: { warn() {}, info() {} },
    inject: (keys, fn) => fn({ workspaceRegistry: registry }),
  }, { sync: {
    repoUrl: pathToFileURL(repo).href, token: 'synthetic-token', branch: 'main',
    gitBinary: 'git', syncOnStartup: false, autoSync: false, rollbackGuard: false, sessionsDeleteSync: true,
    syncSessions: true, sessionsParts: true, syncSkills: false, syncMemory: false, syncOrder: false,
    syncKnowledge: false, syncSettings: false, syncPlugins: false,
  } })
  const req = Readable.from([Buffer.from('{"force":true}')])
  req.method = 'POST'
  req.url = '/dsh-sync/api/download'
  let status, result
  await handler(req, { writeHead(code) { status = code }, end(text) { result = JSON.parse(text) } })
  assert.equal(status, 200, JSON.stringify(result))
  assert.equal(result.skipped.filter(s => /含本机已删消息/.test(s)).length, 4)
  for (const id of [sid, raw, parts]) assert.deepEqual(await readFile(join(live, id, rawFile)), oldBytes)
  assert.deepEqual(await readFile(join(live, alternate, rawFile)), zstd(landing))
  assert.deepEqual(await readFile(join(live, otherSid, rawFile)), zstd(user))
  assert.deepEqual(await readFile(join(home, 'dsh-sync', 'repo', 'sessions', '--remote-Fixture--', alternate, rawFile)), zstd(user, staleMax))
})
