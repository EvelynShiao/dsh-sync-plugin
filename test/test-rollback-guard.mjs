'use strict'
/* [2026-11-29 事故修复] 防回滚守卫测试：
 * ① writeProfileFileSync 现在写 <当前 profile>/cordis.patch.yml（不再硬编码 web）
 * ② DEFAULT_SYNC_SETTINGS 含 rollbackGuard:true（持久键存在）
 * ③ schema 有 rollbackGuard 布尔键
 * runDownload 的 allowRollback 逻辑在插件闭包内、依赖宿主 ctx，无法单测——
 * 用源码断言兜底（守卫条件必须用 allowRollback，不得再引用 force）。
 */
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

let pass = 0, fail = 0
const ok = (cond, name, detail) => { if (cond) { pass++; console.log('  ✓ ' + name + (detail ? ' — ' + detail : '')) } else { fail++; console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')) } }

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1'))
const SRC = path.resolve(here, '..', 'src', 'index.js')
const src = fs.readFileSync(SRC, 'utf8')

// 加载 __internals（CommonJS module.exports 模式，用 require）
let internals = null
try {
  const mod = require(SRC)
  internals = mod.__internals || null
  ok(!!internals, '插件模块可加载且导出 __internals')
} catch (e) {
  ok(false, '插件模块加载', e.message)
}

if (internals) {
  const D = internals.DEFAULT_SYNC_SETTINGS || {}
  ok(D.rollbackGuard === true, 'DEFAULT_SYNC_SETTINGS.rollbackGuard 默认 true（安全方向）')
  ok(typeof internals.writeProfileFileSync === 'function', 'writeProfileFileSync 已导出')
}

// ── ① writeProfileFileSync 落点：隔离 HOME 里造 desktop profile，断言写的是它不是 web ──
{
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rollback-guard-'))
  const dshHome = path.join(TMP, '.dsh')
  const profDesktop = path.join(dshHome, 'profiles', 'desktop')
  const profWeb = path.join(dshHome, 'profiles', 'web')
  fs.mkdirSync(profDesktop, { recursive: true })
  fs.mkdirSync(profWeb, { recursive: true })
  const ymlDesktop = path.join(profDesktop, 'cordis.patch.yml')
  const ymlWeb = path.join(profWeb, 'cordis.patch.yml')
  // 写完整骨架：writeProfileFileSync 回读校验要求 sessionsStrategy、knowledgeStrategy、repoUrl 在文件里
  fs.writeFileSync(ymlDesktop, [
    '- id: dsh-sync',
    "  name: '@weibaohui/dsh-sync'",
    '  config:',
    '    sync:',
    '      repoUrl: https://example.com/x.git',
    '      sessionsStrategy: merge',
    '      knowledgeStrategy: merge',
    '      sessionsDeleteSync: true',
    '',
  ].join('\n'), 'utf8')
  fs.writeFileSync(ymlWeb, 'placeholder\n', 'utf8')

  const prevHome = process.env.DSH_HOME
  const prevProf = process.env.DSH_PROFILE
  const prevDir = process.env.DSH_PROFILE_DIR
  process.env.DSH_HOME = dshHome
  process.env.DSH_PROFILE = 'desktop'
  delete process.env.DSH_PROFILE_DIR
  try {
    internals.writeProfileFileSync({ repoUrl: 'https://example.com/x.git', sessionsDeleteSync: false, rollbackGuard: false, intervalMinutes: 30, sessionsStrategy: 'merge', knowledgeStrategy: 'merge' }, false)
    const d = fs.readFileSync(ymlDesktop, 'utf8')
    const w = fs.readFileSync(ymlWeb, 'utf8')
    console.log('  desktop content:', d.slice(0, 500))
    ok(d.includes('rollbackGuard: false'), 'desktop patch.yml 被写入 rollbackGuard')
    ok(d.includes('sessionsDeleteSync: false'), 'desktop patch.yml 被写入 sessionsDeleteSync')
    ok(w === 'placeholder\n', 'web patch.yml 未被误写（11-29 事故：desktop 会话保存落到 web）')
  } catch (e) {
    ok(false, 'writeProfileFileSync 执行', e.message + '\n  desktop=' + fs.readFileSync(ymlDesktop, 'utf8').slice(0, 500))
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome
    if (prevProf === undefined) delete process.env.DSH_PROFILE; else process.env.DSH_PROFILE = prevProf
    if (prevDir === undefined) delete process.env.DSH_PROFILE_DIR; else process.env.DSH_PROFILE_DIR = prevDir
    fs.rmSync(TMP, { recursive: true, force: true })
  }
}

// ── ③ 源码断言：两道 seq 守卫条件必须由 allowRollback 决定 ──
{
  ok(/if \(!allowRollback && liveMaxSeq > cloudMaxSeq\)/.test(src), 'jsonl 车道守卫条件 = !allowRollback（非 !force）')
  ok(/if \(!allowRollback && liveMaxSeq2 > candMaxSeq/.test(src), 'raw 车道守卫条件 = !allowRollback（非 !force）')
  ok(/const allowRollback = eff\.rollbackGuard === false/.test(src), 'allowRollback 由持久设置 rollbackGuard 决定')
  ok(/rollbackGuard: S\.boolean\(\)\.default\(true\)/.test(src), 'schema 含 rollbackGuard 布尔键且默认 true')
  ok(/for \(const key of \[.*'sessionsDeleteSync', 'rollbackGuard'\]\)/.test(src), 'PUT /settings 接收 rollbackGuard')
  ok(/rollbackGuard: eff\.rollbackGuard !== false,/.test(src), 'GET /status 回填 rollbackGuard')
  ok(!/const cpPath = join\(dshHome\(\), 'profiles', 'web', 'cordis\.patch\.yml'\)/.test(src), 'profile 写入不再硬编码 web')
}

console.log(`\n${fail === 0 ? '全部通过' : '存在失败'}：pass=${pass} fail=${fail}`)
process.exit(fail === 0 ? 0 : 1)
