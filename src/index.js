'use strict'

/**
 * dsh-plugin-dsh-sync — Host half
 *
 * ── 同步策略现状总纲（2026-10-31 定稿；2026-11-01 增补 sqlite 下载门）──────────
 * 多个 AI 曾按下方旧 Architecture 注释把整个插件误读成「旧的 Merge 策略」，在此钉死：
 *
 * ① 配置类组（skills/settings/plugins/prompts）：overwriteOnDownload: true，
 *    云端为真源，下载即整组覆盖本地（2026-10-09 用户定案，不是 bug）。
 *    事故：10-31 深夜手机端点下载 → 云端 backup 覆盖 →「旧设置盖新设置」。
 *    该设计手机事故后是否重审【由用户拍板】，改前先问，别替他决定。
 * ② 数据类组（sessions/knowledge/memory）：strategy 名义 merge，
 *    但 knowledge/memory 实质是【文件级 apply 整文件覆盖】（memory.sqlite /
 *    knowledge.sqlite 整文件搬）；sessions 走专用对账（stat+copyFile）。
 * ③ 上传侧：各组走 size-skip（treeSignature 字节签名；NaN bug 已修，a8257ba）
 *    + 小组 contentSignature hash 复核；无变化极速短路（秒级）。日常直推 main
 *    并周期性 auto-squash 单提交基线；branch→PR→merge 仅在 bothModified 冲突时启用。
 * ④ 下载侧两道完整性门（事故驱动，别删）：
 *    - sessions：gateSessionPayload——zstd 多帧/seq 断口/settlement 校验，
 *      坏文件进 sessions/--quarantine--/，本机权威分毫不动。
 *    - knowledge/memory 的 .sqlite：gateSqlitePayload（2026-11-01 新增）——
 *      云端副本 integrity_check 不 ok → 进 dsh-sync/quarantine/ 拒绝覆盖；
 *      本地 -wal 非空（宿主正在写库）→ 拒绝覆盖并提示退出 DSH；
 *      放行前本地三件套快照进 dsh-sync/pre-apply-backup/<时间戳>/。
 *    为什么：PC memory.sqlite 于 10-22~10-26 间二次损坏并被多次上传，10-31 深夜
 *    手机下载即中招；且 WAL 未合并时覆盖主库 = 新旧页错位（10-22/10-26 两次 PC
 *    坏库同款配方）。「名义 merge 实为文件覆盖」的名实相符改造是独立课题，未做。
 * ⑤ 冲突：conflictMode=ai 时 bothModified 文件由 in-process agent 语义合并。
 *
 * Architecture（仍然真实的部分）：shadow working tree at $DSH_HOME/dsh-sync/repo
 * mirrors selected live roots. Push = fetch origin/main → reset shadow → overlay
 * live snapshot → commit → push. Pull = fetch → for files remote changed since
 * lastSyncedCommit, write remote version back to live only when the local copy
 * is untouched (three-way)——外加上面两道完整性门。Token is write-only through
 * the host settings service and never travels to the client in cleartext.
 *
 * 【注释维护铁律】每处改动必须带日期 + 一句「为什么」。注释与行为不同步比没注释更害人
 * （本文件头部就是受害者）。
 */

const { execFile } = require('node:child_process')
const { randomUUID, createHash } = require('node:crypto')
const fsP = require('node:fs/promises')
const { cloudOwners, localOwners, downloadConflict, assertUniqueCloudOwners } = require('./session-workspace-guard.js')
const { basename, dirname, join, relative, resolve, sep } = require('node:path')
const { homedir, hostname } = require('node:os')
const { sessionIdForPayload, readGuard, checkCandidate } = require('./session-excision-guard.js')
// settings 服务要求 schemastery schema（可调用 + toJSON；zod 不兼容，register 会抛错被吞）。
// 宿主沙箱内解析打包依赖可能抛 ERR_INTERNAL_ASSERTION（.pnpm 软链），因此优先沿
// dsh 全局安装取 settings 服务自用的那份副本，本地开发/测试再退回标准 require。
function loadSchemastery() {
  const errors = []
  const { createRequire } = require('node:module')
  for (const prefix of [process.env.DSH_GLOBAL_PREFIX, join(homedir(), '.local')].filter(Boolean)) {
    const hostCopy = join(prefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.cjs')
    try { return createRequire(hostCopy)(hostCopy) } catch (e) { errors.push(String(e && e.code || e)) }
  }
  try { return require('@deepseek-ai/schemastery') } catch (e) { errors.push(String(e && e.code || e)) }
  if (process.env.DSHSYNC_DEBUG) console.warn(`[dsh-sync] schemastery unavailable: ${errors.join(' | ')}`)
  return null
}
let Schema = loadSchemastery()
// ── Schema 自救：loadSchemastery 在宿主加载环境里常返回 null（其内部 require 解析不到），
// 一旦为 null，下面的 Config 三元表达式会静默得到 null，settings.update 随后抛
// "Cannot use 'in' operator to search for 'toJSON' in null"，设置只进内存、重启即丢。
// 这里用 createRequire(绝对路径) 强制加载 profile 自带的 schemastery（lib/index.cjs）。
let schemaLoadError = null
if (!Schema) {
  try {
    const cr = require('node:module').createRequire
    const pth = require('node:path')
    const abs = pth.join(dshHome(), 'profiles', 'web', 'node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.cjs')
    Schema = cr(abs)(abs)
  } catch (e) { schemaLoadError = String((e && e.message) || e) }
}

const GITCODE_API_BASE = 'https://api.gitcode.com/api/v5'
const MAX_BODY_BYTES = 64 * 1024
const SYNC_TIMEOUT_MS = 10 * 60 * 1000
const CONFLICT_RUN_TIMEOUT_MS = 30 * 60 * 1000
const CONFLICT_RUN_OUTPUT_CAP = 256 * 1024

const DEFAULT_SYNC_SETTINGS = {
  repoUrl: '',
  branch: 'main',
  downloadWorkspacePath: '~/.dsh/work/Evelyn',   // 2026-11-05 修：原字面单反斜杠被 JS 转义吃成 'C:UsersEvelyn...'（坏值）；expandTilde 支持 ~
  gitBinary: 'git',
  token: '',                  // 写入 baseSettings 供 cordis.patch.yml config.sync.token 传入
  autoSync: false,
  syncOnStartup: false,
  intervalMinutes: 30,
  conflictMode: 'ai',   // 'ai' (action button → in-process agent) | 'manual'
  syncSkills: true,    // 原版策略不变；体积由 [size-skip] 的 treeSignature 把关
  syncSessions: false,
  // [2026-11-03 parts 增量] true = 影子仓会话按 part 链存储（part0000 基底 + partNNNN
  // 追加段），追加只传增量 blob，服务端垃圾降 3-4 个数量级。前提：所有端插件 ≥9999.9.20
  // （旧端读不懂 parts，会话会停止更新但不会坏）。本机/落地形态恒为单文件 zstd。
  // [2026-11-04 用户钦定：默认开 + 上设置面板] 从「默认关、改 patch.yml 手动开」改为
  // 默认 true，并在同步设置页给出开关（sessionsPartsLabel）。两端插件均 ≥9999.9.20
  // 之后此默认才安全——旧端读不懂 part 链，会把分片会话当不存在（不坏但停更）。
  sessionsParts: true,
  // [2026-11-05 覆盖·9999.9.26] true = 上传删云端多余会话 + 下载删本机多余会话
  // （纯机械集合镜像，用户钦定）；false = 上传只增不减、下载不删本机（旧行为）。
  // [2026-11-19 用户再次拍板：保持默认开，勿再动] 覆盖/镜像是会话同步的根基语义
  // （用户零容忍两份并存）；本地独有会话靠「先上传再下载」的使用纪律保命。
  sessionsDeleteSync: true,
  syncSettings: true,
  syncPlugins: true,
  syncKnowledge: true,   // 跨机共享知识库（knowledge.sqlite，单文件、journal_mode=delete 可安全拷贝）
  syncMemory: true,             // session-kit 长期记忆库
  // 每组独立策略：'backup' 各机云上独立备份（写 backup/<instanceId>/，本地永不被
  // 覆盖）| 'union' 并集同步（新增都收、逐文件三方、双方改动交 AI）| 'remote'
  // 覆盖·远端为准（本地只读镜像，远端删本地也删）| 'local' 覆盖·本地为准（远端只是回显）
  skillsStrategy: 'standalone',
  sessionsStrategy: 'merge',
  settingsStrategy: 'standalone',
  pluginsStrategy: 'standalone',
  knowledgeStrategy: 'merge',   // merge = 顶层共享路径（手机端才能读到）；standalone = 每机各存各的
  memoryStrategy: 'merge',      // 记忆与知识库同理：顶层共享路径，两端可读
  // 上传语义：true(默认)=完全覆盖。影子仓库先按 live 重建镜像，共享组远端多余
  // 的文件会被真正删除（这就是 UI 上「上传=覆盖」的字面含义）；只保护别的实例的
  // backup/<otherInstance>/ 备份与 settings.yaml，避免多机互相删数据。
  // false = 旧行为：首次并集加入 + 双方改动文件保留远端版本。
  uploadOverwrite: true,
  snapshotSkills: false,      // 快照是否包含技能（体积大，默认只含 设置+插件清单）
  snapshotAuto: false,           // [用户设定] 不要每天自动快照         // 每天首个同步自动打一份本地快照（auto-<日期>）
  snapshotLocalKeep: 10,           // [用户设定] 只保留 5 份      // 本地快照滚动保留份数（勾了云端的随时可从云端恢复）
  // [2026-11-09 体积自愈] 单文件上传门阈值（MB）：超限跳过+报错，防止异常大文件卡配额/推送失败。
  // 会话 zstd 实测 ≤6MB，knowledge/memory.sqlite ≤30MB，GitCode 单文件硬限 ~100MB。
  // 默认 64MB：只挡离谱异常，不误杀正常会话/库。
  maxUploadFileMB: 64,
  // [2026-11-09 体积自愈] 推送前置体积巡检阈值（MB）：git count-objects size-pack 超过此值
  // 自动执行 git gc --aggressive --prune=now（本地瘦身，降低推送包体积）。
  // GitCode 仓库配额 1GiB，默认 500MB 留足安全裕度。
  repoGcThresholdMB: 500,
  // [2026-11-11 UI 化] 孤儿占比触发线（0-1）：refs 不可达对象占 pack 总数比例 ≥ 此值且
  // pack ≥ gcOrphanMinPackMB 时自动 gc（9999.9.29 起写死 0.5，2026-11-11 实测 49.6% 卡线
  // 不清的盲区后开放为配置）。默认 0.5 维持原行为。
  gcOrphanRatio: 0.5,
  // [2026-11-11 UI 化] 孤儿 gc 的 pack 体积下限（MB）：太小不值得 gc（防小仓空转）。默认 64。
  gcOrphanMinPackMB: 64,
  // [2026-11-11 UI 化] 自动删仓重建总闸：push 时远端报体积超限横幅（exceeds limit）是否自动
  // 执行「Compact 探测 → 删仓重建 → 基线重推」。关闭后仅 gc 重试 + 报错留人工处置；
  // 设置页手动「删仓重建」按钮不受此开关限制。默认 true 维持原行为。
  rebuildAutoEnabled: false,   /* [2026-11-17 用户拍板] 自动删仓重建默认关（自动压缩类行为默认关，UI 可开） */
  rebuildEveryUploads: 0,      /* [exp.7] 攒 N 轮上传自动删仓重建（0=关；用户 11-16 方向+11-17 UI 落地，重建紧跟上传成功=云端已拉平零数据损失） */
  /* [9999.9.47 转正补完] C 车道默认开（用户 11-17 拍板「所有同步组都用确定序 JSONL」）。
     【事故根源】exp 时代「实验默认关」遗留：这两键不在 DEFAULT 里 → baseSettings() 的
     拷贝循环只遍历 DEFAULT 已有键 → cordis.patch.yml 里写的 true 永远拷不进运行时；
     schema 也无 default → 宿主重启后 settings 文档重建时键丢失 → 运行时 false →
     上传走旧 raw 车道并触发互斥清理删光云端 jsonl（11-18 00:40 e1bf8e2 与 01:55
     7d0b4f8 两次毁容，手机 9.45 下载因此拉不到——转正只换了分支名没换默认值的学费）。 */
  sqliteJsonlLane: true,
  sessionsJsonlLane: true,
  /* [2026-11-29 事故修复] 防回滚保护从「面板里的临时复选框」升级为持久设置。
     事故：11-29 15:30 一次 body.force=true 的下载，把 8 个本机领先云端的会话
     整份覆盖成云端旧版（seq 断口）+ 删掉 1 个本机独有会话。根因两层：
       ① rollbackGuard 只是 client 的 useState(true)，refresh 不回填、PUT 不接收、
          也不落盘 —— 页面一刷新就回默认，用户勾没勾根本无从保证；
       ② 服务端 `if (!force && liveMaxSeq > cloudMaxSeq)` —— force 一票否决整条
          防回滚守卫，勾选状态再怎么对也没用。
     现在：本键持久化（默认 true=守卫生效）；force 单独不再能绕过守卫，
     只有「force 且本键显式为 false」才允许云端旧版覆盖本机。 */
  rollbackGuard: true,
}

const STRATEGY_VALUES = ['standalone', 'merge']

// ── 0.1.7 settings 接线 ──────────────────────────────────────────────────
// settings 服务不再支持 ctx.settings.register：改为模块顶层导出 volatile
// Config（宿主自动发现 + 自动生成设置页），读走 describe() 投影，写走
// ctx.settings.update()（持久化进 profile patch，重启不丢）。
// dsh-sync 的设置挂在插件 config 的 sync: 子对象下（与 cordis.patch.yml
// config.sync.token 传入形态一致），整个子对象标 volatile。

// 设置文档里的平铺字段（与旧版 settings.yaml 的 dsh-sync: 节同形）
function syncSettingsSchema(S) {
  return S.object({
    repoUrl: S.string(),
    branch: S.string(),
    downloadWorkspacePath: S.string(),
    gitBinary: S.string(),
    autoSync: S.boolean(),
    syncOnStartup: S.boolean(),
    intervalMinutes: S.number(),
    conflictMode: S.string(),
    syncSkills: S.boolean(),
    syncSessions: S.boolean(),
    syncSettings: S.boolean(),
    syncPlugins: S.boolean(),
    syncKnowledge: S.boolean(),
    syncMemory: S.boolean(),
    skillsStrategy: S.string(),
    sessionsStrategy: S.string(),
    settingsStrategy: S.string(),
    pluginsStrategy: S.string(),
    knowledgeStrategy: S.string(),
    memoryStrategy: S.string(),
    sessionsParts: S.boolean(),
    // [9999.9.47 转正补完] C 车道转正默认开（用户 11-17 拍板「所有同步组都用确定序 JSONL」）。
    // exp 时代「实验默认关」+无 default：重启后 settings 文档重建键丢失 → 运行时 false →
    // 上传走 raw 并互斥清理删光云端 jsonl（11-18 两次毁容事故根源，详见 DEFAULT_SYNC_SETTINGS 注释）。
    sqliteJsonlLane: S.boolean().default(true),
    // true=会话上传走「解多帧 .zstd → 确定序 jsonl 文本」（git 行级 delta，不再堆二进制 blob 历史），
    // 下载走「jsonl → 重建单帧 .zstd（自证逐行一致）→ 完整性门 → 落地」
    sessionsJsonlLane: S.boolean().default(true),
    // [2026-11-19] 保持无 default：settings 文档重建键丢失 → 运行时 undefined →
    // `!== false` 全部放行 = 删除同步照开，与用户钦定的镜像语义同向，不会翻车反向。
    sessionsDeleteSync: S.boolean(),
    // [2026-11-29 事故修复] 防回滚保护：true（默认）=本机 seq 领先云端的会话绝不被
    // 云端旧版覆盖；false = 允许回滚（下载可把会话倒回云端版本，仍需 force + 确认）。
    // 显式 default 是为了宿主重建 settings 文档时键不丢（丢了就回落 true，安全方向）。
    rollbackGuard: S.boolean().default(true),
    uploadOverwrite: S.boolean(),
    snapshotSkills: S.boolean(),
    snapshotAuto: S.boolean(),
    snapshotLocalKeep: S.number(),
    token: S.string(),
    // [2026-11-09 体积自愈] 单文件上传门阈值（MB），默认 64，最小 1
    maxUploadFileMB: S.number().default(64).min(1),
    // [2026-11-09 体积自愈] 推送前置体积巡检阈值（MB），默认 500，最小 10
    repoGcThresholdMB: S.number().default(500).min(10),
    // [2026-11-11 UI 化] 孤儿占比触发线（0-1），默认 0.5；pack ≥ gcOrphanMinPackMB 且占比 ≥ 此值自动 gc
    gcOrphanRatio: S.number().default(0.5).min(0.05).max(1),
    // [2026-11-11 UI 化] 孤儿 gc 的 pack 体积下限（MB），默认 64，最小 8
    gcOrphanMinPackMB: S.number().default(64).min(8),
    // [2026-11-11 UI 化] 自动删仓重建总闸（push 超限横幅触发），默认 true；手动按钮不受限
    rebuildAutoEnabled: S.boolean().default(false),
    rebuildEveryUploads: S.number().default(0),
  })
}
let Config = undefined
let configError = null
try {
  Config = Schema
    ? Schema.object({
      sync: syncSettingsSchema(Schema).volatile(),
    })
    : undefined
} catch (e) { configError = String((e && e.message) || e) }
// 兜底链：主路径失败不能让 Config 停在 null —— null 会让 settings.update 抛
// "Cannot use 'in' operator to search for 'toJSON' in null"，设置只进内存、重启即丢。
if (!Config && Schema) {
  try { Config = Schema.object({ sync: syncSettingsSchema(Schema) }) }
  catch (e) { configError = (configError ? configError + " | " : "") + "no-volatile: " + String((e && e.message) || e) }
}
if (!Config && Schema) {
  try { Config = Schema.object({ sync: Schema.any() }) }
  catch (e) { configError = (configError ? configError + " | " : "") + "any: " + String((e && e.message) || e) }
}
// 无论成败都落一行日志，方便定位（原来是空 catch，问题永远看不见）
try {
  const fsx = require('node:fs')
  const pj = typeof dshHome === 'function' ? dshHome() : null
  if (pj) { fsx.mkdirSync(join(pj, 'logs'), { recursive: true })
    fsx.appendFileSync(join(pj, 'logs', 'dsh-sync-init.log'), `${new Date().toISOString()}  Schema=${Schema ? 'ok' : 'NULL'}  Config=${Config ? 'ok' : 'NULL'}  schemaLoad=${schemaLoadError || "-"}  err=${configError || '-'}\n`) }
} catch {}

// ── Config 延后构建 ───────────────────────────────────────────────────────
// 顶层同步 require(schemastery) 会撞上 cosmokit 正在进行的动态 import：
//   Cannot require() ES Module ... cosmokit/lib/index.js because it is not yet fully loaded
// 这是启动期竞态，晚一点（用户点保存时）再构建必然成功。
// 因此把构建挪到这里，带重试；Config 建成后 settings.update 才能写进 profile。
let configBuilding = null
async function ensureConfig(retries = 40) {
  if (Config) return Config
  if (configBuilding) return configBuilding
  configBuilding = (async () => {
    for (let i = 0; i < retries; i++) {
      try {
        if (!Schema) {
          const cr = require('node:module').createRequire
          const pth = require('node:path')
          const abs = pth.join(dshHome(), 'profiles', 'web', 'node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.cjs')
          Schema = cr(abs)(abs)
        }
        if (Schema) {
          Config = Schema.object({ sync: syncSettingsSchema(Schema).volatile() })
          break
        }
      } catch (e) { configError = String((e && e.message) || e) }
      await new Promise((r) => setTimeout(r, 150))
    }
    try {
      const fsx = require('node:fs')
      const dir = typeof dshHome === 'function' ? dshHome() : null
      if (dir) { fsx.mkdirSync(join(dir, 'logs'), { recursive: true })
        fsx.appendFileSync(join(dir, 'logs', 'dsh-sync-init.log'), `${new Date().toISOString()}  ensureConfig -> Schema=${Schema ? 'ok' : 'NULL'} Config=${Config ? 'ok' : 'NULL'} err=${configError || '-'}\n`) }
    } catch {}
    return Config
  })()
  return configBuilding
}

// ── 绕开 settings 服务直写 profile ───────────────────────────────────────
// cordis 在插件加载期就把 module.exports.Config 读走固化了（那一刻是 null —— 竞态），
// 之后即使 ensureConfig 把 Config 建好，ctx.settings.update 用的仍是它手里的 null，
// 于是抛 Cannot use 'in' operator to search for 'toJSON' in null，设置只进内存。
// 这里直接把生效值写回 <当前 profile>/cordis.patch.yml —— 与 settings 服务写的是同一个文件。
// [2026-11-29 事故修复] 原实现硬编码 profiles/web：desktop profile 运行时会话里保存设置，
// 回退路径把值写进了 web 的 patch.yml，本 profile 读不到 → 用户「关了开关但下次还是开着」。
function activeProfileDir() {
  try {
    if (process.env.DSH_PROFILE_DIR) return process.env.DSH_PROFILE_DIR
  } catch {}
  const name = (() => { try { return process.env.DSH_PROFILE || '' } catch { return '' } })()
  const candidates = []
  if (name) candidates.push(join(dshHome(), 'profiles', name))
  candidates.push(join(dshHome(), 'profiles', 'web'))
  const fsx = require('node:fs')
  for (const c of candidates) {
    try { if (fsx.existsSync(join(c, 'cordis.patch.yml')) || fsx.existsSync(c)) return c } catch {}
  }
  return candidates[candidates.length - 1]
}
function writeProfileFileSync(effIn, clearToken) {
  const fsx = require('node:fs')
  const cpPath = join(activeProfileDir(), 'cordis.patch.yml')
  let raw
  try { raw = fsx.readFileSync(cpPath, "utf8") }
  catch (e) { throw new Error('读不到 cordis.patch.yml: ' + String((e && e.message) || e)) }
  const eol = raw.indexOf('\r\n') >= 0 ? '\r\n' : '\n'
  let lines = raw.split(/\r?\n/)
  let start = -1
  for (let i = 0; i < lines.length; i++) if (/^-\s+id:\s*dsh-sync\s*$/.test(lines[i])) { start = i; break }
  // [自愈 2026-10-20] profile patch 里从来没有过 dsh-sync 条目（插件靠 bundle patch
  // 的 - insert: 进组合），旧实现在这里直接抛「找不到条目」→ 设置保存两层全断
  // （settings.update 被 host 侧 Config=null 竞态挡死，直写又找不到锚点）。
  // 改为：缺条目就在文件末尾追加完整骨架（id/name/config/sync），宿主按 id 应用，
  // 多出的条目无害；下次保存复用同一路径正常改写。
  if (start < 0) {
    const tail = []
    if (lines.length && lines[lines.length - 1].trim() !== '') tail.push('')
    tail.push('# dsh-sync settings persistence (auto-appended by plugin, 2026-10-20)')
    tail.push('- id: dsh-sync')
    tail.push("  name: '@weibaohui/dsh-sync'")
    tail.push('  config:')
    tail.push('    sync:')
    tail.push('      repoUrl: null')
    lines = lines.concat(tail)
    start = lines.length - 6   // 指向刚追加的 '- id: dsh-sync' 行
  }
  let end = start + 1
  while (end < lines.length && !/^-\s+id:/.test(lines[end])) end++
  let syncIdx = -1
  for (let i = start; i < end; i++) if (/^\s*sync:\s*$/.test(lines[i])) { syncIdx = i; break }
  // [自愈②] 有条目但没有 config.sync 段 → 在 config: 下补插（连 config: 都缺则一并
  // 补 config:+sync:），否则同样会抛「找不到 config.sync 段」。
  if (syncIdx < 0) {
    let configIdx = -1
    for (let i = start; i < end; i++) if (/^\s*config:\s*$/.test(lines[i])) { configIdx = i; break }
    if (configIdx < 0) {
      lines.splice(end, 0, '  config:', '    sync:')
      syncIdx = end + 1
    } else {
      const cfgIndent = (lines[configIdx].match(/^ */) || [''])[0]
      lines.splice(configIdx + 1, 0, cfgIndent + '  sync:')
      syncIdx = configIdx + 1
    }
    end += 2
  }
  const baseIndent = (lines[syncIdx].match(/^ */) || [''])[0]
  let blockEnd = syncIdx + 1
  while (blockEnd < end) {
    const l = lines[blockEnd]
    if (!l.trim()) { blockEnd++; continue }
    const ind = (l.match(/^ */) || [''])[0].length
    if (ind <= baseIndent.length) break
    blockEnd++
  }
  // 现有 token（除非本次明确清空），避免被新块覆盖掉
  let keptToken = null
  if (!clearToken) {
    for (let i = syncIdx + 1; i < blockEnd; i++) {
      const m = lines[i].match(/^\s+token:\s*(.+?)\s*$/)
      if (m && m[1] && m[1] !== "null" && m[1] !== "~") { keptToken = m[1]; break }
    }
  }
  const eff = effIn
  const vals = {}
  for (const k of ['repoUrl','branch','downloadWorkspacePath','gitBinary','conflictMode','token','skillsStrategy','sessionsStrategy','settingsStrategy','pluginsStrategy','knowledgeStrategy','memoryStrategy','sessionsParts','sessionsDeleteSync','rollbackGuard','maxUploadFileMB','repoGcThresholdMB','gcOrphanRatio','gcOrphanMinPackMB','rebuildAutoEnabled','rebuildEveryUploads','sqliteJsonlLane','sessionsJsonlLane']) vals[k] = eff[k]
  for (const k of ['autoSync','syncOnStartup','syncSkills','syncSessions','syncSettings','syncPlugins','syncKnowledge','syncMemory','snapshotSkills','snapshotAuto']) vals[k] = eff[k]
  for (const k of ['intervalMinutes','snapshotLocalKeep']) vals[k] = eff[k]
  if (keptToken && !vals.token) vals.token = keptToken
  const fmt = (v) => {
    if (v === undefined || v === null) return null
    if (typeof v === "boolean" || typeof v === "number") return String(v)
    const s = String(v)
    if (s === '' || /[:#{}\[\],&*?|>'"%@`]/.test(s) || s !== s.trim() || s.indexOf(': ') >= 0) return JSON.stringify(s)
    return s
  }
  const newBlock = []
  for (const k of Object.keys(vals)) {
    const s = fmt(vals[k])
    if (s === null) continue
    newBlock.push(baseIndent + '  ' + k + ': ' + s)
  }
  const out = lines.slice(0, syncIdx + 1).concat(newBlock, [""]).concat(lines.slice(blockEnd))
  fsx.writeFileSync(cpPath, out.join(eol))
  // 回读校验：关键字段必须在
  const chk = fsx.readFileSync(cpPath, "utf8")
  for (const k of ['repoUrl', 'sessionsStrategy', 'knowledgeStrategy']) {
    if (chk.indexOf(k) < 0) throw new Error('回读校验失败，' + k + ' 不在文件里')
  }
  return true
}

// legacy settings.yaml.imported 读取（dsh 0.1.7 迁移残留；只支持平铺 key: value）
function legacySettingsPath() {
  return process.env.DSH_HOME ? join(resolve(process.env.DSH_HOME), 'settings.yaml.imported') : join(homedir(), '.dsh', 'settings.yaml.imported')
}
let __legacyYamlOverride
function __seedLegacyYaml(text) { __legacyYamlOverride = text === undefined ? undefined : text === null ? null : String(text) }
function readLegacyYaml() {
  if (__legacyYamlOverride !== undefined) return __legacyYamlOverride
  try { return require('node:fs').readFileSync(legacySettingsPath(), 'utf8') } catch { return null }
}
function parseLegacySettingsYaml(text) {
  try {
    const lines = String(text || '').split(/\r?\n/)
    const start = lines.findIndex((line) => /^dsh-sync:/.test(line))
    if (start === -1) return null
    const out = {}
    for (let i = start + 1; i < lines.length; i++) {
      const line = lines[i]
      if (!line.trim()) continue
      if (!/^\s/.test(line)) break // 下一节开始
      const m = line.match(/^\s+([A-Za-z0-9_]+):\s*(.*)$/)
      if (!m) continue
      let raw = m[2].trim()
      if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) raw = raw.slice(1, -1)
      else if (raw === 'true') raw = true
      else if (raw === 'false') raw = false
      else if (/^-?\d+(\.\d+)?$/.test(raw)) raw = Number(raw)
      out[m[1]] = raw
    }
    return out
  } catch { return null }
}

// ── Shared helpers (ported from skills-management so conventions match) ──

function encodeWorkspaceDir(workspacePath) {
  // [fix-中文目录] 与宿主 projectKey()（dsh-session-persistence-jsonl:875）逐字符一致：
  // 旧实现把中文原样留在目录名里（--...work-作文--），宿主按 cwd 重算的期望路径却是
  // 转义形态（--...work-~4F5C~6587--），下载落盘即产生双份目录 → header 身份校验必崩
  // （corrupt session log → workspace 服务整体不可用）。分隔符连跑折叠为单个 -，非安全
  // 字符（含中文、空格、~）编码为 ~XXXX，超长截断——纯 ASCII 路径输出与旧实现完全一致。
  const cwd = String(workspacePath)
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}
/* [2026-11-02 路径归一] 工作区 folder 名 → 云端 ws/ 目录 key。字符策略与
   encodeWorkspaceDir 一致（安全字符原样、其余 ~XXXX）。PC 的 work/Evelyn 与手机的
   /root/.dsh/work/Evelyn 尾段同名 → 同一 key → 云端单目录、同 id 会话单份存储。 */
function encodeName(name) {
  let out = ''
  for (const ch of String(name)) {
    const code = ch.codePointAt(0)
    if (/^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}
async function loadWorkspaceMap() {
  const out = []
  try {
    const doc = JSON.parse(await fsP.readFile(join(dshHome(), 'storages', 'workspace.json'), 'utf8'))
    for (const w of Object.values(doc?.tables?.workspaces ?? {})) {
      if (!w?.path) continue
      const folder = String(w.path).replace(/[\\/]+$/, '').split(/[\\/]/).pop()
      out.push({ dirName: encodeWorkspaceDir(w.path), folderKey: encodeName(folder), path: w.path, title: w.title })
    }
  } catch {}
  return out
}
/* zstd 会话 buffer 的最大事件时间（0=解不出）。新者赢的判据：影子仓 checkout 会刷
   mtime，mtime 不可信；事件流里的 time 才是内容真相。「后来居上」的安全形态就是
   比它——谁的内容新谁算后来，而不是谁后点上传谁赢。 */
function sessionMaxEventTimeBuf(buf) {
  try {
    const zlib = require('node:zlib')
    const positions = []
    for (let k = 0; k <= buf.length - 4; k++) {
      if (buf[k] === 0x28 && buf[k + 1] === 0xB5 && buf[k + 2] === 0x2F && buf[k + 3] === 0xFD) positions.push(k)
    }
    positions.push(buf.length)
    let mx = 0
    for (let i = 0; i < positions.length - 1; i++) {
      let text = ''
      try { text = zlib.zstdDecompressSync(buf.subarray(positions[i], positions[i + 1])).toString('utf8') } catch { continue }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        try { const ev = JSON.parse(line); if (typeof ev.time === 'number' && ev.time > mx) mx = ev.time } catch {}
      }
    }
    return mx
  } catch { return 0 }
}
function dshHome() { return process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh') }

function displayPath(p) {
  const home = homedir()
  if (p === home) return '~'
  if (p.startsWith(home + sep)) return '~' + p.slice(home.length)
  return p
}

function expandTilde(p) {
  return p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? join(homedir(), p.slice(2)) : p
}

function readJsonBody(req) {
  return new Promise((fulfil, reject) => {
    let size = 0, chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) { reject(new Error('request body too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try { fulfil(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
      catch (error) { reject(new Error(`invalid JSON body: ${error && error.message}`)) }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}

async function atomicWriteFile(file, content) {
  await fsP.mkdir(join(file, '..'), { recursive: true })
  const temp = join(join(file, '..'), `.${randomUUID()}.tmp`)
  await fsP.writeFile(temp, content)
  await fsP.rename(temp, file)
}

/* [2026-11-15 C1 sqlite zstd 车道] 影子仓里 sqlite 只存 <to>.zst + <to>.sha1（原始内容指纹）：
   knowledge 27.64MB→11.59MB(42%)、memory 8.97MB→2.77MB(31%)（2026-11-15 实测，node v24 zlib.zstd 默认级，
   压缩 148ms/52ms，回读一致）。两库占 pack 73%，是仓库体积与下载传输的膨胀主因，zstd 后同幅减负。
   规则：上传端压缩落影子仓并删除同名 raw（含 -wal/-shm 残留）；下载端 raw 优先
   （旧版本端/快照通道写回的 raw 必比本端 .zst 新），否则解压 .zst 并校验 .sha1。
   兼容：本端 zlib 无 zstd → 自动回落 raw 行为（上传拷 raw、下载认 raw），功能惰性失效不炸；
   新旧版本混跑窗口：旧端读不到 .sqlite raw 会跳过该组（不坏数据，等对端下次上传即恢复）。 */
const SQLITE_ZSTD_ENABLED = (() => { try { const z = require('node:zlib'); return typeof z.zstdCompressSync === 'function' && typeof z.zstdDecompressSync === 'function' } catch { return false } })()
/* [exp/text-export 9999.9.44-exp.1] C 车道实验模块：node:sqlite（node ≥22.5）缺失/异常时为 null，车道自动回落 raw */
let sqliteJsonl = null
try { sqliteJsonl = require('./sqlite-jsonl') } catch {}
/* [exp.3] 会话 JSONL 车道模块（RFC8878 帧解析导出 / 单帧重建自证） */
let sessionsJsonl = null
try { sessionsJsonl = require('./sessions-jsonl') } catch {}
/* [fix 2026-11-29 CRLF 归一] 云端 jsonl 一律按 LF 口径切行：Windows 宿主写出的会话帧
   行尾带 \r，若云端/本机两侧口径不一致，逐行比对与 sha1 会永久失配（下载被判「云端不同」后
   被防回滚守卫拦住 = 用户看到的「下载完成但没有新内容」）。 */
function jsonlLinesOf(text) {
  return String(text == null ? '' : text).split('\n').filter(Boolean).map(l => (l.endsWith('\r') ? l.slice(0, -1) : l))
}
function sha1HexBuf(buf) { return createHash('sha1').update(buf).digest('hex') }

// ── Git CLI (token stays out of .git/config — authed URL per command) ──

/* [2026-11-15 安全停止] 在跑 git 子进程登记表：POST /dsh-sync/api/stop → stopActiveGitJobs()。
   Windows 用 taskkill /T /F 树杀（连带 git-remote-https / index-pack），POSIX SIGTERM→3s 后 SIGKILL。
   被杀 git 令 execFile 回调报错 → runUpload/runDownload 原路抛错，.lock 在 handler finally 释放；
   半截 tmp_pack 残留由 clearStaleGitLock 扩展清理（只在持 .lock 时调用 = 必无活 git，安全）。 */
const activeGitChildren = new Set()
function stopActiveGitJobs() {
  let n = 0
  for (const ch of activeGitChildren) {
    try {
      if (process.platform === 'win32') {
        require('node:child_process').spawn('taskkill', ['/PID', String(ch.pid), '/T', '/F'], { stdio: 'ignore' })
      } else {
        ch.kill('SIGTERM')
        setTimeout(() => { try { ch.kill('SIGKILL') } catch { } }, 3000).unref?.()
      }
    } catch { }
    n++
  }
  return n
}

function gitExec(binary, args, cwd) {
  return new Promise((fulfil, reject) => {
    const child = execFile(binary, args, { cwd, timeout: 10 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      activeGitChildren.delete(child)
      if (error) {
        const tail = String(stderr || error.message || '').split(/\r?\n/).filter(Boolean).slice(-3).join(' ')
        reject(new Error(`git ${args[0]}: ${tail || error.message}`))
        return
      }
      fulfil(String(stdout))
    })
    activeGitChildren.add(child)
  })
}

/* [2026-11-10 推送取证] gitExec 只回传 stdout，而 git push 的远端警告/拒收报告全在 stderr
   （"remote: … exceeds limit" 体积横幅、"To <url> / branch 更新行" 都走 stderr）→
   9999.9.29 之前 rebuildCloudRepoIfBloated 吃到的 pushOut 永远是空 stdout，横幅正则永远匹配不上，
   「推送被拒→删仓重建」自愈从未真正触发（2026-11-10 定案，用户点名）。
   gitExecOut：成功时回传 stdout+stderr 合并文本（供横幅正则判定）；失败时错误信息带 stderr 尾部
   全量（截 4000 字符，保住 remote 横幅），供 pushWithSelfHeal 自愈阶梯匹配。 */
function gitExecOut(binary, args, cwd) {
  return new Promise((fulfil, reject) => {
    const child = execFile(binary, args, { cwd, timeout: 10 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      activeGitChildren.delete(child)
      const errText = String(stderr || '')
      if (error) {
        const flat = errText.replace(/\r/g, '').split(/\r?\n/).filter(Boolean).join(' ')
        reject(new Error(`git ${args[0]}: ${flat.slice(-4000) || error.message}`))
        return
      }
      fulfil(String(stdout || '') + (errText.trim() ? '\n' + errText : ''))
    })
    activeGitChildren.add(child)
  })
}

function gitShowBuf(binary, rev, cwd) {
  // raw bytes for binary-safe compare/copy (session logs are zstd)
  return new Promise((fulfil, reject) => {
    const child = execFile(binary, ['show', rev], { cwd, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' }, (error, stdout) => {
      activeGitChildren.delete(child)
      if (error) { reject(new Error(`git show: ${String(error.message || '')}`)); return }
      fulfil(stdout)
    })
    activeGitChildren.add(child)
  })
}

async function gitAvailable(binary) {
  try { await gitExec(binary, ['--version']); return true } catch { return false }
}

async function gitCurrentCommit(binary, repo) {
  try { return (await gitExec(binary, ['rev-parse', 'HEAD'], repo)).trim() } catch { return undefined }
}

/** Embed an access token in an https remote URL (gitcode/oauth2 style).
 *  Credentials stay out of .git/config — every remote-touching command
 *  receives the authed URL directly and nothing is persisted. */
function authedUrl(url, token) {
  if (!token) return url
  return String(url).replace(/^(https?:\/\/)([^@/]+@)?/, `$1oauth2:${encodeURIComponent(token)}@`)
}

// ── Cross-process lock: tui + web profiles run the same $DSH_HOME, so two
//    sync loops could write the shadow tree at once. O_EXCL atomic create. ──

async function acquireLock(lockFile) {
  const fs = require('node:fs')
  try {
    const handle = fs.openSync(lockFile, 'wx')
    fs.writeSync(handle, String(process.pid))
    fs.closeSync(handle)
    return () => { try { fs.unlinkSync(lockFile) } catch {} }
  } catch (e) {
    if (e.code === 'ENOENT') {
      // 首装竞态：syncDir 还没建（state 铸造的 mkdir 未跑完）——补建后重试一次
      try { fs.mkdirSync(join(lockFile, '..'), { recursive: true }); const handle = fs.openSync(lockFile, 'wx'); fs.writeSync(handle, String(process.pid)); fs.closeSync(handle); return () => { try { fs.unlinkSync(lockFile) } catch {} } } catch {}
    }
    if (e.code === 'EEXIST') {
      // stale-lock recovery: a crashed process leaves a lock; if its pid is
      // gone, steal it. Otherwise someone else is syncing.
      try {
        const pid = parseInt(String(fs.readFileSync(lockFile, 'utf8')).trim(), 10)
        if (Number.isFinite(pid)) {
          try { process.kill(pid, 0); return null } catch { /* pid dead → steal */ }
        }
        fs.unlinkSync(lockFile)
        const handle = fs.openSync(lockFile, 'wx')
        fs.writeSync(handle, String(process.pid))
        fs.closeSync(handle)
        return () => { try { fs.unlinkSync(lockFile) } catch {} }
      } catch { return null }
    }
    throw e
  }
}

// ── GitCode REST: repo privacy check + PR create / detail / merge ──

/* [2026-11-11 多平台适配] gitcode / github / gitee 三家 API 形状高度同构
   （Gitee v5 抄 GitHub v3，GitCode 抄 Gitee v5），差异只在 API base 与认证方式：
   - GitCode: PRIVATE-TOKEN 头（实测子资源端点 branches/pulls 对 Authorization: Bearer
     有 bug——带 Bearer 查 project 一律 404，匿名 / PRIVATE-TOKEN / access_token query 均正常）
   - GitHub:  Authorization: Bearer 头（fine-grained / classic 均可；删仓需 delete_repo scope）
   - Gitee:   access_token query 参数（v5 官方认证方式，DELETE/POST 同样走 query）
   日常同步/squash/gc/bundle 全是纯 git 操作（authedUrl 的 oauth2:<token>@ 凭据形式三家通用），
   平台差异只影响「云端 API 调用」：私仓校验 / compact 探测（仅 GitCode）/ 删仓重建 / 冲突 PR。 */
const PLATFORMS = {
  gitcode: { host: 'gitcode.com', apiBase: 'https://api.gitcode.com/api/v5', label: 'GitCode' },
  github: { host: 'github.com', apiBase: 'https://api.github.com', label: 'GitHub' },
  gitee: { host: 'gitee.com', apiBase: 'https://gitee.com/api/v5', label: 'Gitee' },
}
const PLATFORM_SUPPORT_RE = /(?:gitcode|github|gitee)\.com\/([^/\s]+)\/([^/?.\s]+?)(?:\.git)?(?:[/?#]|$)/i
/** Parse `https://<platform-host>/<owner>/<repo>(.git)` → { platform, label, apiBase, owner, repo } | null. */
function detectPlatform(url) {
  const m = PLATFORM_SUPPORT_RE.exec(String(url || ''))
  if (!m) return null
  const key = /gitcode/i.test(m[0]) ? 'gitcode' : /github/i.test(m[0]) ? 'github' : 'gitee'
  const p = PLATFORMS[key]
  return { platform: key, label: p.label, apiBase: p.apiBase, owner: m[1], repo: m[2] }
}
/** 兼容壳：旧调用只要 { owner, repo } 判定「可解析」。 */
function parseRepoUrl(url) {
  const d = detectPlatform(url)
  return d ? { owner: d.owner, repo: d.repo } : null
}
/** 平台化 API 请求：认证头按平台分派（见 PLATFORMS 注释）。 */
async function platformRequest(token, platform, method, path, body, { apiBase } = {}) {
  const base = apiBase || (PLATFORMS[platform] && PLATFORMS[platform].apiBase) || ''
  let url = base + path
  const init = { method, headers: { 'Content-Type': 'application/json' } }
  if (platform === 'github') init.headers['Authorization'] = 'Bearer ' + token
  else if (platform === 'gitee') url += (url.includes('?') ? '&' : '?') + 'access_token=' + encodeURIComponent(token)
  else init.headers['PRIVATE-TOKEN'] = token
  if (body !== undefined) init.body = JSON.stringify(body)
  /* [2026-11-11 真机修复] Node fetch 走内置 Mozilla CA，本机 git/curl 走系统证书库（Windows
     schannel）。本机 TLS 链被本地代理重签时（实测 fetch 报 UNABLE_TO_GET_ISSUER_CERT_LOCALLY，
     同机 git push 却通），证书类错误回退系统 curl.exe（走系统证书库）——token 用法与 git
     嵌 URL 同级别（仅本机进程可见），不落地不打印。 */
  let r
  try {
    r = await fetch(url, init)
  } catch (e) {
    const cause = e && e.cause
    const sig = String((cause && cause.code) || (cause && cause.message) || (e && e.message) || '')
    if (CERT_ERR_RE.test(sig)) r = curlJsonRequest(url, init)
    else throw e
  }
  const text = typeof r.text === 'function' ? await r.text() : String(r.text ?? '')
  let json = null
  try { json = text === '' ? null : JSON.parse(text) } catch {}
  return { ok: r.ok, status: r.status, json, text }
}
const CERT_ERR_RE = /UNABLE_TO_GET_ISSUER|UNABLE_TO_VERIFY|SELF_SIGNED|DEPTH_ZERO|CERT_HAS_EXPIRED|ERR_TLS|ERR_SSL/i
/** 系统 curl 回退（证书链被本地重签时）：-w 尾行取状态码，返回与 fetch 同构 {ok,status,json,text}。 */
function curlJsonRequest(url, init) {
  const { execFileSync } = require('node:child_process')
  const args = ['-s', '-X', init.method || 'GET', '--max-time', '30', '-w', '\n%{http_code}', url]
  for (const [k, v] of Object.entries(init.headers || {})) args.push('-H', `${k}: ${v}`)
  if (init.body !== undefined) args.push('-H', 'Content-Type: application/json', '-d', init.body)
  const out = execFileSync('curl', args, { encoding: 'utf8', timeout: 45000, maxBuffer: 32 * 1024 * 1024 })
  const nl = out.lastIndexOf('\n')
  const status = Number((out.slice(nl + 1).trim().match(/\d{3}/) || [0])[0])
  const text = nl >= 0 ? out.slice(0, nl) : out
  let json = null
  try { json = text === '' ? null : JSON.parse(text) } catch {}
  return { ok: status >= 200 && status < 300, status, json, text }
}
/** GitCode 专属薄壳（兼容保留）：PRIVATE-TOKEN 认证。 */
async function gitcodeRequest(token, method, path, body, { apiBase = PLATFORMS.gitcode.apiBase } = {}) {
  return platformRequest(token, 'gitcode', method, path, body, { apiBase })
}

/** Verify the configured repo exists AND is private. Public repos are refused
 *  because sync carries credentials (settings.yaml is mirrored wholesale). */
async function checkRepoPrivate(token, repoUrl) {
  const parsed = detectPlatform(repoUrl)
  if (!parsed) return { ok: false, error: '无法解析仓库地址（支持 https://gitcode.com | github.com | gitee.com/<owner>/<repo> 私有仓库）' }
  const r = await platformRequest(token, parsed.platform, 'GET', `/repos/${parsed.owner}/${parsed.repo}`, undefined, { apiBase: parsed.apiBase })
  if (!r.ok) return { ok: false, error: `无法访问仓库（HTTP ${r.status}）：${(r.json && r.json.message) || r.text.slice(0, 120)}` }
  const priv = r.json && (r.json.private === true || r.json.private === 'true')
  if (!priv) return { ok: false, error: '检测到公共仓库。dsh-sync 会同步含凭证的 settings.yaml，必须使用私有仓库——请到平台将仓库设为私有，或新建私有仓库后再填地址。', isPublic: true }
  return { ok: true, platform: parsed.platform, owner: parsed.owner, repo: parsed.repo, defaultBranch: r.json && (r.json.default_branch || 'main') }
}

async function createPullRequest(token, platform, owner, repo, { head, base, title, body, apiBase }) {
  return platformRequest(token, platform, 'POST', `/repos/${owner}/${repo}/pulls`, { head, base, title: title || 'dsh-sync', body: body || '' }, { apiBase })
}

async function getPullRequest(token, platform, owner, repo, number, apiBase) {
  return platformRequest(token, platform, 'GET', `/repos/${owner}/${repo}/pulls/${number}`, undefined, { apiBase })
}

async function mergePullRequest(token, platform, owner, repo, number, method, apiBase) {
  return platformRequest(token, platform, 'PUT', `/repos/${owner}/${repo}/pulls/${number}/merge`, method ? { merge_method: method } : {}, { apiBase })
}

// ── Sync spec: which live roots mirror into which shadow paths ──
//    Four toggle groups; a group's sources are only active when its switch
//    is on. Built fresh each cycle from the effective settings. `roots` is
//    injectable so tests never touch the real $HOME.

function defaultRoots() {
  const home = homedir()
  const dh = dshHome()
  return {
    dshSkills: join(dh, 'skills'),
    agentsSkills: join(home, '.agents', 'skills'),
    agentsLock: join(home, '.agents', '.skill-lock.json'),
    sessions: join(dh, 'sessions'),
    settingsFile: join(dh, 'settings.yaml'),
    profiles: join(dh, 'profiles'),
    knowledge: join(dh, 'knowledge.sqlite'),
    sessionKitMemory: join(dh, 'profiles', 'web', '.dsh-session-kit', 'memory.sqlite'),
  }
}

// ── 同步策略速查（2026-10-31 现状；详见文件头总纲）────────────────────────
// 配置类（skills/settings/plugins/prompts）：overwriteOnDownload: true，云端为真源、
//   下载即覆盖（2026-10-09 用户定案；10-31 手机事故后是否重审等用户拍板）。
// 数据类（sessions/knowledge/memory）：名义 merge；sessions 专用对账，
//   knowledge/memory 实为文件级 apply 整文件覆盖，覆盖安全由 sqlite 下载门兜底（2026-11-01）。
// 上传：size-skip（treeSignature）+ 小组 contentSignature hash 复核（a8257ba）+ 无变化短路。
function syncSpec(eff, roots = defaultRoots(), instanceId = 'instance') {
  const backup = (to) => `backup/${instanceId}/${to}`
  const groups = []
  const skillsStrategy = STRATEGY_VALUES.includes(eff.skillsStrategy) ? eff.skillsStrategy : 'standalone'
  const sessionsStrategy = STRATEGY_VALUES.includes(eff.sessionsStrategy) ? eff.sessionsStrategy : 'merge'
  const settingsStrategy = STRATEGY_VALUES.includes(eff.settingsStrategy) ? eff.settingsStrategy : 'standalone'
  const pluginsStrategy = STRATEGY_VALUES.includes(eff.pluginsStrategy) ? eff.pluginsStrategy : 'standalone'
  const knowledgeStrategy = STRATEGY_VALUES.includes(eff.knowledgeStrategy) ? eff.knowledgeStrategy : 'merge'
  const memoryStrategy = STRATEGY_VALUES.includes(eff.memoryStrategy) ? eff.memoryStrategy : 'merge'
  if (eff.syncSkills) groups.push({
    name: 'skills', strategy: skillsStrategy, overwriteOnDownload: true,
    sources: [
      { from: roots.dshSkills, to: skillsStrategy === 'standalone' ? backup('skills/dsh') : 'skills/dsh' },
      // 软链解引用成实文件：跨机不能指望同一个 link target 存在
      { from: roots.agentsSkills, to: skillsStrategy === 'standalone' ? backup('skills/agents') : 'skills/agents', followSymlinks: true },
      { from: roots.agentsLock, to: skillsStrategy === 'standalone' ? backup('skills/.skill-lock.json') : 'skills/.skill-lock.json', file: true },
    ],
  })
  if (eff.syncSessions) groups.push({
    name: 'sessions', strategy: sessionsStrategy,
    sources: [{ from: roots.sessions, to: sessionsStrategy === 'standalone' ? backup('sessions') : 'sessions', excludeNames: new Set(['session_projcache.json']) }],
  })
  if (eff.syncSettings) groups.push({
    name: 'settings', strategy: settingsStrategy, overwriteOnDownload: true,
    // 整文件同步、不脱敏——前提是私仓校验通过
    sources: [{ from: roots.settingsFile, to: settingsStrategy === 'standalone' ? backup('settings/settings.yaml') : 'settings/settings.yaml', file: true }],
  })
  if (eff.syncPlugins) {
    const pluginsTo = pluginsStrategy === 'standalone' ? backup('plugins') : 'plugins'
    groups.push({
      name: 'plugins', strategy: pluginsStrategy, overwriteOnDownload: true,
      sources: [{
        from: roots.profiles, to: pluginsTo,
        // 只存声明：package.json / patch / 锁文件。node_modules 按机重装，
        // .dsh-market 是市场缓存，cordis.yml 是 loader 产物（可重建）
        includeFiles: new Set(['package.json', 'cordis.patch.yml', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']),
        excludeDirs: new Set(['node_modules', '.dsh-market']),
        excludeNames: new Set(['cordis.yml']),
      }],
    })
  }
  // 提示词（Lite 预设 persona + workshop:extra 生成区）：**必须独立成 merge 共享组**。
  // 教训（2026-10-09）：曾挂进 plugins 组，而 pluginsStrategy=standalone（各机独立备份）
  // → 文件被存进 backup/<本机实例>/plugins/...，手机的备份路径是 backup/<手机实例>/...
  // 两个目录永不相交 → 提示词从来没到过手机。standalone 是刻意的（package.json 等确实
  // 该各机独立），所以提示词单独一组走共享路径 prompts/，谁上传谁的版本即为云端真源。
  if (eff.syncPlugins) groups.push({
    name: 'prompts', strategy: 'merge', overwriteOnDownload: true,
    sources: [{
      from: join(roots.profiles, 'web', 'node_modules', 'dsh-preset-lite', 'cordis.patch.yml'),
      to: 'prompts/preset-lite-cordis.patch.yml',
      file: true,
    }],
  })
  // 知识库：单文件、按整文件比对。SQLite 是二进制，两侧都改会走冲突流程
  // （conflictMode: ai 由对齐步骤处理，失败则人工选边）；日常单端写入不会触发。
  // 2026-11-01 注：下载侧必须过 gateSqlitePayload（integrity + WAL 配套 + 快照），
  // 否则就是 10-31 手机端坏库事故的复刻路径。
  if (eff.syncMemory) groups.push({
    name: 'memory', strategy: memoryStrategy,
    // 2026-11-01 注：memory.sqlite 名义 merge、实为文件级 apply。别把它当真 merge；
    // 整文件覆盖对 DSH 正在写的库是危险动作，安全网在 gateSqlitePayload。
    sources: [{ from: roots.sessionKitMemory, to: memoryStrategy === 'standalone' ? backup('memory/memory.sqlite') : 'memory/memory.sqlite', file: true }],
  })
  if (eff.syncKnowledge) groups.push({
    name: 'knowledge', strategy: knowledgeStrategy,
    sources: [{ from: roots.knowledge, to: knowledgeStrategy === 'standalone' ? backup('knowledge/knowledge.sqlite') : 'knowledge/knowledge.sqlite', file: true }],
  })
  return groups
}

/** shadow 相对路径所属组的策略（不在任何组内 → undefined）。 */
function strategyForPath(spec, shadowRel) {
  const norm = shadowRel.split(sep).join('/')
  for (const group of spec) {
    for (const src of group.sources) {
      const to = src.to.split(sep).join('/')
      if (norm === to || norm.startsWith(to + '/')) return group.strategy
    }
  }
  return undefined
}

/** 目录签名：递归累计字节数与文件数（尊重 include/exclude 过滤，两侧可比）。 */
async function dirSignature(dir, opts) {
  const includeFiles = opts && opts.includeFiles, excludeDirs = opts && opts.excludeDirs, excludeNames = opts && opts.excludeNames
  let entries = []
  try { entries = await fsP.readdir(dir, { withFileTypes: true }) } catch { return { size: -1, files: -1 } }
  let size = 0, files = 0
  for (const e of entries) {
    if (e.name === '.git') continue
    const full = join(dir, e.name)
    if (e.isDirectory()) {
      if (excludeDirs && excludeDirs.has(e.name)) continue
      const sub = await dirSignature(full, opts)
      if (sub.files < 0) continue
      size += sub.size; files += sub.files
    } else {
      if (includeFiles && !includeFiles.has(e.name)) continue
      if (excludeNames && excludeNames.has(e.name)) continue
      try { const st = await fsP.stat(full); size += st.size; files += 1 } catch {}
    }
  }
  return { size, files }
}

/**
 * 差量同步：
 *   1) 先比整棵签名 —— 相同则整棵跳过（「大的文件夹 size 一样就不看小的了」）
 *   2) 不同则逐级下钻，文件按字节大小比对，只有不同才拷贝
 *   3) 目标侧多余的删除（等价原 rm+全量拷，但未变部分原地不动）
 */
async function syncTreeDifferential(from, to, opts) {
  const stat = { signed: 0, copied: 0, removed: 0 }
  const a = await dirSignature(from, opts)
  if (a.files < 0) return stat
  const b = await dirSignature(to, opts)
  if (b.files >= 0 && a.size === b.size && a.files === b.files) { stat.signed = 1; return stat }
  await fsP.mkdir(to, { recursive: true })
  const includeFiles = opts && opts.includeFiles, excludeDirs = opts && opts.excludeDirs, excludeNames = opts && opts.excludeNames
  let srcEntries = [], dstEntries = []
  try { srcEntries = await fsP.readdir(from, { withFileTypes: true }) } catch { return stat }
  try { dstEntries = await fsP.readdir(to, { withFileTypes: true }) } catch {}
  for (const e of srcEntries) {
    if (e.name === '.git') continue
    const s = join(from, e.name), d = join(to, e.name)
    if (e.isDirectory()) {
      if (excludeDirs && excludeDirs.has(e.name)) continue
      const sub = await syncTreeDifferential(s, d, opts)
      stat.signed += sub.signed; stat.copied += sub.copied; stat.removed += sub.removed
    } else {
      if (includeFiles && !includeFiles.has(e.name)) continue
      if (excludeNames && excludeNames.has(e.name)) continue
      let ss = null, ds = null
      try { ss = await fsP.stat(s) } catch { continue }
      try { ds = await fsP.stat(d) } catch {}
      if (ds && ds.size === ss.size) continue
      try { await fsP.copyFile(s, d); stat.copied += 1 } catch {}
    }
  }
  for (const e of dstEntries) {
    if (e.name === '.git') continue
    const s = join(from, e.name), d = join(to, e.name)
    let exists = false
    try { await fsP.access(s); exists = true } catch {}
    if (exists) continue
    if (e.isDirectory()) { if (excludeDirs && excludeDirs.has(e.name)) continue }
    else { if (includeFiles && !includeFiles.has(e.name)) continue; if (excludeNames && excludeNames.has(e.name)) continue }
    try { await fsP.rm(d, { recursive: true, force: true }); stat.removed += 1 } catch {}
  }
  return stat
}

/** 目录规模签名：总字节数 + 文件数（可带 include/exclude 过滤）。用于「体积未变即跳过」。 */
async function treeSignature(dir, opts) {
    const { includeFiles, excludeDirs, excludeNames, followSymlinks } = opts || {}
    let bytes = 0, files = 0, exists = false
    const walk = async (d) => {
        let entries
        try { entries = await fsP.readdir(d, { withFileTypes: true }) } catch { return }
        if (!exists) exists = true
        for (const ent of entries) {
            if (ent.name === '.git') continue
            const p = join(d, ent.name)
            if (ent.isDirectory()) {
                if (excludeDirs && excludeDirs.has(ent.name)) continue
                await walk(p)
            } else {
                if (excludeNames && excludeNames.has(ent.name)) continue
                if (includeFiles && !includeFiles.has(ent.name)) continue
                try {
                    /* [2026-10-31 NaN 修复] 原写法 followSymlinks 关时 st=Dirent，
                       而 Dirent 没有 .size → bytes += undefined = NaN → 签名恒为
                       "NaN:文件数"，所有文件数不变的组被 size-skip 永久跳过
                       （plugins/skills/prompts 上传自「极速短路 v2」上线起实际死亡，
                       云端停在最后一次全量同步）。stat/lstat 都返回带 size 的
                       Stats 对象：跟链接用 stat，不跟用 lstat。 */
                    const st = followSymlinks ? await fsP.stat(p) : await fsP.lstat(p)
                    if (st && st.isFile()) { bytes += st.size; files++ }
                } catch { }
            }
        }
    }
    await walk(dir)
    return exists ? (bytes + ':' + files) : null
}

/* [2026-10-31 字节巧合陷阱修复] 小树内容签名：逐文件 SHA-1（相对路径 + 内容）。
   为什么要有它：treeSignature 只看「总字节数:文件数」，当某组内容变了但总字节数
   恰好不变（实测：patch.yml 追加一个 465B 的配置块，本地与影子仓总字节双双 4660B），
   size-skip 会把整组静默跳过 → 云端永远收不到新版 → 下载端 overwriteOnDownload
   再把旧版灌回本机 = 用户看到的「设置被下载冲掉」。
   只用于小组（文件数 ≤ limit）；大组（skills 12,941 文件）算 hash 太贵，
   且字节总和撞车概率随文件数指数下降，维持字节签名。 */
const SMALL_TREE_CONTENT_LIMIT = 64
/* 字节上限：小树的第二道门（总字节超过就别做内容 hash 了）。 */
const SMALL_TREE_CONTENT_BYTES = 4 * 1024 * 1024
async function contentSignature(dir, opts, limit) {
    try {
        const { createHash } = require('node:crypto')
        const { includeFiles, excludeDirs, excludeNames, followSymlinks } = opts || {}
        const files = []
        let exists = false
        let bytes = 0
        const walk = async (d, rel) => {
            let entries
            try { entries = await fsP.readdir(d, { withFileTypes: true }) } catch { return }
            exists = true
            for (const ent of entries) {
                if (ent.name === '.git') continue
                const p = join(d, ent.name)
                const r = rel ? rel + '/' + ent.name : ent.name
                if (ent.isDirectory()) {
                    if (excludeDirs && excludeDirs.has(ent.name)) continue
                    await walk(p, r)
                } else {
                    if (excludeNames && excludeNames.has(ent.name)) continue
                    if (includeFiles && !includeFiles.has(ent.name)) continue
                    try {
                        const st = followSymlinks ? await fsP.stat(p) : await fsP.lstat(p)
                        if (st && st.isFile()) { bytes += st.size; files.push([r, p]) }
                    } catch { }
                }
            }
        }
        await walk(dir, '')
        if (!exists || files.length > limit || bytes > SMALL_TREE_CONTENT_BYTES) return null
        files.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0))
        const agg = createHash('sha1')
        for (const [rel, p] of files) {
            agg.update(rel + '\0')
            agg.update(await fsP.readFile(p))
            agg.update('\0')
        }
        return 'c1:' + agg.digest('hex')
    } catch { return null }
}
async function copyTree(from, to, opts) {
  const { includeFiles, excludeDirs, excludeNames, followSymlinks, beforeCopy } = opts || {}
  await fsP.mkdir(to, { recursive: true })
  let entries
  try { entries = await fsP.readdir(from, { withFileTypes: true }) } catch { return }
  for (const ent of entries) {
    if (ent.name === '.git') continue
    if (ent.isDirectory()) {
      if (excludeDirs && excludeDirs.has(ent.name)) continue
      await copyTree(join(from, ent.name), join(to, ent.name), opts)
    } else {
      if (excludeNames && excludeNames.has(ent.name)) continue
      if (includeFiles && !includeFiles.has(ent.name)) continue
      let stat
      try { stat = followSymlinks ? await fsP.stat(join(from, ent.name)) : ent } catch { continue }
      if (!stat || !stat.isFile()) continue
      if (beforeCopy && !await beforeCopy(join(from, ent.name), join(to, ent.name))) continue
      try { await fsP.copyFile(join(from, ent.name), join(to, ent.name)) } catch {}
    }
  }
}

/** Push a live snapshot into the shadow tree (shadow = live after this). */
/* 上传前的提示词文件合法性校验（2026-10-17 新增）。
   为什么：prompts 组的上传源是 `node_modules/dsh-preset-lite/cordis.patch.yml`，
   而它只是 session-kit 从 memory.sqlite **投影生成**的产物 —— 库坏、插件重装、
   开机重写中断，都可能让它变成空文件/丢标记的半成品。旧实现无条件 copyFile，
   于是本机的坏文件会覆盖云端的好版本（对端下次下载就拿到残废提示词，人设直接消失）。
   这里只做**最低限度**的结构校验：不猜内容对错，只挡「明显不是一份可用预设」的文件。 */
function validatePresetLitePatch(fileText) {
  if (typeof fileText !== 'string') return { ok: false, reason: 'not-text' }
  if (fileText.length < 512) return { ok: false, reason: `too-small(${fileText.length}B)` }
  if (!fileText.includes('# >>> workshop:dafeyu >>>')) return { ok: false, reason: 'missing-open-marker' }
  if (!fileText.includes('# <<< workshop:dafeyu <<<')) return { ok: false, reason: 'missing-close-marker' }
  if (!/(^|\n)\s*-?\s*id:\s*preset-lite\b/.test(fileText)) return { ok: false, reason: 'missing-preset-lite' }
  if (!/(^|\n)\s*-?\s*id:\s*persona\b/.test(fileText)) return { ok: false, reason: 'missing-persona' }
  return { ok: true }
}

async function mirrorLiveToShadow(spec, shadowDir, eff) {
  for (const group of spec) {
    for (const src of group.sources) {
      const target = join(shadowDir, src.to)
      if (src.file) {
        try {
          await fsP.access(src.from)
        } catch {
          /* 本机没有这个文件。对 prompts 组**保留云端版本**：提示词是共享资产，
             本机没装/没生成不等于要把它从云端删掉（旧实现会 unlink 云端）。 */
          if (group.name === 'prompts') {
            try {
              const fsx = require('node:fs')
              fsx.appendFileSync(join(dshHome(), 'logs', 'dsh-sync-init.log'),
                `${new Date().toISOString()} prompts: 本机缺 ${src.from}，保留云端版本不删除\n`)
            } catch {}
            continue
          }
          try { await fsP.unlink(target) } catch {}
          continue
        }
        if (group.name === 'prompts') {
          let text = null
          try { text = await fsP.readFile(src.from, 'utf8') } catch (e) {
            text = null
            try {
              const fsx = require('node:fs')
              fsx.appendFileSync(join(dshHome(), 'logs', 'dsh-sync-init.log'),
                `${new Date().toISOString()} prompts: 读取失败 ${src.from}: ${String((e && e.message) || e)}，保留云端版本\n`)
            } catch {}
          }
          if (text === null) continue
          const verdict = validatePresetLitePatch(text)
          if (!verdict.ok) {
            try {
              const fsx = require('node:fs')
              fsx.appendFileSync(join(dshHome(), 'logs', 'dsh-sync-init.log'),
                `${new Date().toISOString()} prompts: 本机文件不合法(${verdict.reason})，**跳过上传**并保留云端版本 ${src.from}\n`)
            } catch {}
            continue
          }
        }
        try {
          await fsP.mkdir(join(target, '..'), { recursive: true })
          /* [2026-11-17 挂账③根修 9999.9.44-exp.4] sqlite 经 runPush/mirror 上传同理：
             copyFile 前先 TRUNCATE checkpoint 合并 -wal，镜像到 shadow 的才是完整快照。 */
          if (/\.sqlite$/i.test(String(src.to))) walCheckpointTruncate(src.from)
          await fsP.copyFile(src.from, target)
        } catch { try { await fsP.unlink(target) } catch {} }
      } else if (group.name === 'sessions') {
        /* [2026-11-02 路径归一上传] 本机各工作区 → shadow sessions/ws/<工作区名编码>/。
           同名工作区（PC work/Evelyn ↔ 手机 /root/.dsh/work/Evelyn）归并同一云端目录，
           同 id 会话单份；copyTree 纯增量=本机新版覆盖云端（后来居上），云端独有
           （他机刚传）保留不动，跨机对账交给 converge 的新者赢。2026-10-14 的
           「不整目录删」语义由 ws/ 共享目录天然继承。 */
        /* [2026-11-09 part 感知] sessionsParts=true 时逐会话增量同步，防混合形态与 .bak 泄漏。 */
        const wsMap = await loadWorkspaceMap()
        if (eff?.sessionsParts === true) {
          for (const m of wsMap) {
            const srcDir = join(src.from, m.dirName)
            let isDir = false
            try { isDir = (await fsP.stat(srcDir)).isDirectory() } catch {}
            if (!isDir) continue
            const cloudWsDir = join(target, 'ws', m.folderKey)
            await fsP.mkdir(cloudWsDir, { recursive: true })
            let sessionsUp = []
            try { sessionsUp = await fsP.readdir(srcDir, { withFileTypes: true }) } catch {}
            for (const s of sessionsUp) {
              if (!s.isDirectory() || !s.name.startsWith('session-')) continue
              const liveSessDir = join(srcDir, s.name)
              const cloudSessDir = join(cloudWsDir, s.name)
              await upsertSessionToShadowParts(liveSessDir, cloudSessDir, eff, null)
            }
          }
        } else {
          for (const m of wsMap) {
            const srcDir = join(src.from, m.dirName)
            let isDir = false
            try { isDir = (await fsP.stat(srcDir)).isDirectory() } catch {}
            if (!isDir) continue
            await copyTree(srcDir, join(target, 'ws', m.folderKey), {})
          }
        }
      } else {
        /* 非 sessions 组保持原全量镜像语义（skills/plugins/settings 按目录整体属于本机）。 */
        await fsP.rm(target, { recursive: true, force: true }).catch(() => {})
        await copyTree(src.from, target, {
          includeFiles: src.includeFiles,
          excludeDirs: src.excludeDirs,
          excludeNames: src.excludeNames,
          followSymlinks: src.followSymlinks,
        })
      }
    }
  }
}

/** Reverse-resolve a shadow-relative path back to its live absolute path. */
function resolveLivePath(spec, shadowRel) {
  const norm = shadowRel.split(sep).join('/')
  for (const group of spec) {
    for (const src of group.sources) {
      const to = src.to.split(sep).join('/')
      if (src.file) {
        if (norm === to) return src.from
      } else if (norm === to) {
        return src.from
      } else if (norm.startsWith(to + '/')) {
        return join(src.from, norm.slice(to.length + 1))
      }
    }
  }
  return undefined
}

// ── Shadow repo lifecycle ──

/* [2026-11-27 空壳仓事故] 只看 `.git` 存在就认为仓库可用是不成立的：clone 被中断
   （App 重启/超时/断电）会留下「.git 目录在、对象库 0 个、refs 全空」的空壳，此后
   每次 fetch 都在空壳上跑，同步静默失败到底。判定改为「.git 存在 且 HEAD 可解析」，
   否则按不存在处理，走重建分支。 */
async function shadowRepoHealthy(binary, repoDir) {
  try { await fsP.access(join(repoDir, '.git')) } catch { return false }
  // HEAD 可解析 = 正常仓
  try { await gitExec(binary, ['rev-parse', '--verify', 'HEAD'], repoDir); return true } catch { }
  // HEAD 不可解析时，只要还有任何提交对象就说明不是空壳（首次 push 前的本地 init 仓），
  // 保留原地继续，不要拿重建去覆盖它
  try {
    const n = Number((await gitExec(binary, ['rev-list', '--all', '--count'], repoDir)).trim())
    if (Number.isFinite(n) && n > 0) return true
  } catch { }
  return false
}

/* [2026-11-27 自愈] 影子仓是纯派生物：数据源永远是 live 目录 + 云端，本地副本坏了
   删掉重克隆零损失。所以 git 层任何「仓库本身坏了」的报错都不该变成用户要手工修的
   死结——自动重建一次再重试。之前只有空壳判定，对象缺失/半截包/坏 ref 全靠人工。 */
const REPO_CORRUPTION_RE = /not a git repository|bad object|corrupt|unable to read (tree|object|commit|loose)|reference is not a tree|invalid object|missing (blob|tree|commit)|packfile|early EOF|index file (smaller|corrupt)|bad (sha1|object)|loose object .* is corrupt|fatal: .*shallow/i

/** 删本地影子仓并重新克隆。克隆失败（多为网络）则把旧仓原样搬回，不比之前更糟。 */
async function recloneShadowRepo(binary, eff, repoDir, logger) {
  const remote = authedUrl(eff.repoUrl, eff.token)
  const brokenDir = `${repoDir}.broken-${Date.now()}`
  logger?.warn?.('[dsh-sync] 影子仓损坏，自动重建（只删本地派生物，不动本机数据与云端）')
  await fsP.rm(brokenDir, { recursive: true, force: true }).catch(() => {})
  // 先改名挪开：rename 同盘瞬时，且失败可回滚
  try { await fsP.rename(repoDir, brokenDir) } catch {
    await fsP.rm(repoDir, { recursive: true, force: true }).catch(() => {})
  }
  try {
    await gitExec(binary, ['clone', '-b', eff.branch, '--depth', '1', remote, repoDir])
    // clone 会把带 token 的 URL 写进 .git/config——立刻换回干净地址
    await gitExec(binary, ['remote', 'set-url', 'origin', eff.repoUrl], repoDir).catch(() => {})
    await fsP.rm(brokenDir, { recursive: true, force: true }).catch(() => {})
    logger?.info?.('[dsh-sync] 影子仓重建完成')
    return remote
  } catch (e) {
    await fsP.rm(repoDir, { recursive: true, force: true }).catch(() => {})
    await fsP.rename(brokenDir, repoDir).catch(() => {})
    logger?.warn?.('[dsh-sync] 影子仓重建失败（' + String((e && e.message) || e).slice(0, 120) + '），已回滚')
    throw e
  }
}

/* [2026-11-27] 残留锁类报错：git 只会说「另一个 git 进程在跑」，实际是上次中断留下的锁。
   这类先清锁重试（代价极低），清完仍失败才考虑重建。 */
const GIT_LOCK_RE = /Unable to create '.*\.lock'|Another git process seems to be running|remove the file manually|index\.lock|shallow\.lock/i

/** fetch 包装：残留锁 → 清锁重试；仓库损坏 → 自动重建影子仓后重试一次。 */
async function gitFetchWithHeal(binary, fetchArgs, repoDir, eff, logger) {
  try {
    return await gitExec(binary, fetchArgs, repoDir)
  } catch (e) {
    const msg = String((e && e.message) || '')
    if (GIT_LOCK_RE.test(msg)) {
      logger?.warn?.('[dsh-sync] fetch 撞上残留 git 锁，清理后重试: ' + msg.slice(0, 160))
      await clearStaleGitLock(repoDir)
      try { return await gitExec(binary, fetchArgs, repoDir) } catch (e2) {
        const m2 = String((e2 && e2.message) || '')
        if (!REPO_CORRUPTION_RE.test(m2)) throw e2
        logger?.warn?.('[dsh-sync] 清锁后仍失败且指向仓库损坏，自动重建: ' + m2.slice(0, 160))
        await recloneShadowRepo(binary, eff, repoDir, logger)
        return await gitExec(binary, fetchArgs, repoDir)
      }
    }
    if (!REPO_CORRUPTION_RE.test(msg)) throw e
    logger?.warn?.('[dsh-sync] fetch 失败且指向影子仓损坏，自动重建后重试: ' + msg.slice(0, 160))
    await recloneShadowRepo(binary, eff, repoDir, logger)
    return await gitExec(binary, fetchArgs, repoDir)
  }
}

async function ensureShadowRepo(binary, eff, repoDir) {
  const remote = authedUrl(eff.repoUrl, eff.token)
  const exists = await shadowRepoHealthy(binary, repoDir)
  if (!exists) {
    await fsP.rm(repoDir, { recursive: true, force: true }).catch(() => {})
    await fsP.mkdir(join(repoDir, '..'), { recursive: true })
    // Try a shallow clone first; an empty repo (first ever sync) fails, in
    // which case init locally and let the first push seed the remote.
    try {
      await gitExec(binary, ['clone', '-b', eff.branch, '--depth', '1', remote, repoDir])
      // clone 会把带 token 的 URL 写进 .git/config——立刻换回干净地址，
      // 后续 fetch/push 一律显式传 authedUrl，凭证不落盘
      await gitExec(binary, ['remote', 'set-url', 'origin', eff.repoUrl], repoDir).catch(() => {})
    } catch {
      await fsP.mkdir(repoDir, { recursive: true })
      await gitExec(binary, ['init', '-b', eff.branch], repoDir)
      // .gitattributes: append-only jsonl logs merge as union, not conflict
      await atomicWriteFile(join(repoDir, '.gitattributes'), '*.jsonl merge=union\n')
    }
  }
  return remote
}

// ── Three-way push: local deltas → branch → PR → merge | conflict ──

// ── 排序同步：把手动排序抽成可移植顺序文件 ──────────────────────────
// 排序存在 workspace.json 的两个数组里：global.workspaceIds（工作区顺序）与
// tables.workspaces[id].sessionIds（会话顺序）。跨设备不可移植的是 path（绝对路径，
// PC/手机完全不同）与 id（各机随机 UUID），可移植的是 title（=目录名）与 sessionId
// （=会话目录名，sessions 组已在同步）。所以顺序文件按 title / sessionId 记。
// 应用时只重排数组、绝不增删条目、绝不碰标题/绑定/墓碑。
const ORDER_FILE = 'workspace-order.json'

/* 提示词工作区绑定（workspacePresets）同步。
   存储真相：memory.sqlite → memory_settings → key='promptWorkshop' → JSON.workspacePresets。
   键是各设备绝对路径（PC: C:\...\work\学习；手机: /root/.dsh/work/学习）→ 直接同步永远
   匹配不上（同会话项目目录的跨设备路径键问题）。所以导出时把路径翻译成工作区标题
   （可移植），下载时再翻译回本机路径写进本机 memory.sqlite。
   session-kit 把绑定缓存在内存（只开机读一次 memory.sqlite）→ 写完文件需重启才生效。 */
const memorySqlitePath = (home) => join(home, 'profiles', 'web', '.dsh-session-kit', 'memory.sqlite')
const titleFromPath = (p) => String(p ?? '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || null

/* 绑定键归一化（2026-12-02，与 session-kit 侧 workshopKeyOf 同一规则）：
   任意机器的 DSH 家目录（PC: C:\...\DeepSeekHarness\.dsh、手机: /root/.dsh、~/.dsh）
   折叠成 ~/.dsh/<相对段>。两台机写进 memory.sqlite 的键逐字节一致后，
   memory 组整库覆盖才不会互相冲掉工作区绑定。不在任何 .dsh 家目录下的路径退回原样。 */
const dshHomeNorm = () => String(dshHome() ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
function workshopKeyOfDsh(pathValue) {
  if (typeof pathValue !== 'string' || pathValue.length === 0) return ''
  const norm = pathValue.replace(/\\/g, '/').replace(/\/+$/, '')
  const home = dshHomeNorm()
  const lower = norm.toLowerCase()
  const homeLower = home.toLowerCase()
  if (homeLower && lower === homeLower) return '~/.dsh'
  if (homeLower && lower.startsWith(homeLower + '/')) return '~/.dsh/' + norm.slice(home.length + 1)
  const matched = norm.match(/^(?:.*?)\/\.dsh((?:\/.*)?)$/)
  if (matched) return '~/.dsh' + matched[1]
  /* 用户家目录（PC: C:\Users\<名>、Linux: /home/<名>、/root）→ ~/Desktop/... 相对键。
     本机与对端机器的家目录都折（2026-12-03 用户拍板：一律用相对路径，不留绝对键）；
     折不出相对形态的（其他盘符等极少数）保持原样。 */
  const m2 = norm.match(/^(?:.*?)\/(?:Users\/[^/]+|home\/[^/]+|root)((?:\/.*)?)$/)
  if (m2) return '~' + (m2[1] || '')
  return norm
}
/** 写库前把键统一归一化；同键先到先得（与 session-kit normalizePromptWorkshop 一致）。 */
function normalizeWorkshopKeys(wp) {
  const out = {}
  for (const [k, v] of Object.entries(wp ?? {})) {
    const nk = workshopKeyOfDsh(k)
    if (!nk || Object.prototype.hasOwnProperty.call(out, nk)) continue
    out[nk] = v
  }
  return out
}
/* memory.sqlite 写入包装：busy_timeout + 对 locked/busy 退避重试。
   教训（2026-11-30/12-01 日志三连）：下载收尾紧跟 sqlite 全量重建，宿主还握着连接，
   裸写直接 'database is locked'，且失败只进日志、下载照报成功 → 绑定静默丢失。 */
async function withMemoryDbWrite(home, label, fn) {
  const fsx = require('node:fs')
  const { DatabaseSync } = require('node:sqlite')
  const logp = join(dshHome(), 'logs', 'dsh-sync-init.log')
  const logLine = (msg) => { try { fsx.appendFileSync(logp, `${new Date().toISOString()} ${msg}\n`) } catch {} }
  let lastErr = null
  for (let attempt = 1; attempt <= 4; attempt++) {
    let db = null
    try {
      db = new DatabaseSync(memorySqlitePath(home))
      try { db.exec('PRAGMA busy_timeout = 8000') } catch {}
      return await fn(db)
    } catch (e) {
      lastErr = e
      const msg = String((e && e.message) || e)
      logLine(`${label} 写库第${attempt}/4次失败: ${msg}`)
      if (!/locked|busy/i.test(msg)) break
      await new Promise((resolve) => setTimeout(resolve, 1200 * attempt))
    } finally { try { db?.close() } catch {} }
  }
  throw lastErr
}

/* memory.sqlite 健康探测（2026-10-17 新增）。
   为什么需要它：提示词绑定的真相在这个 SQLite 里，而它是**二进制单文件**，
   宿主被杀/断电/写一半就可能截断（实测：文件头声明 662 页、实际只有 597 页，
   末尾 266KB 蒸发 → 之后每次读都是 'database disk image is malformed'）。
   此前所有读函数 catch 后返回 null，上层无法区分「库坏了」和「库里本来没数据」，
   于是把「读不到」当成「本机确实没有」写进云端，静默抹掉共享配置。
   现在把这两种情况分开：quick_check 不过 → 明确标记为不可信，调用方保留云端值。 */
function memoryDbHealth(home) {
  try {
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(memorySqlitePath(home), { readOnly: true })
    try {
      const row = db.prepare('PRAGMA quick_check').get()
      const verdict = row ? String(Object.values(row)[0] ?? '') : ''
      if (verdict.toLowerCase() !== 'ok') return { ok: false, reason: verdict || 'quick_check-empty' }
      return { ok: true }
    } finally { db.close() }
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e) }
  }
}

async function readPromptBindings(home, titleToPath) {
  try {
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(memorySqlitePath(home), { readOnly: true })
    try { db.exec('PRAGMA busy_timeout = 5000') } catch {}
    let row = null
    try { row = db.prepare("SELECT value FROM memory_settings WHERE key = 'promptWorkshop'").get() } finally { db.close() }
    if (!row?.value) return null
    const j = JSON.parse(row.value)
    const wp = j?.workspacePresets
    if (!wp || typeof wp !== 'object') return null
    const out = {}
    for (const [path, preset] of Object.entries(wp)) {
      const title = titleFromPath(path)
      if (title && typeof preset === 'string') out[title] = preset
    }
    return Object.keys(out).length ? out : null
  } catch (e) {
    // 诊断：绑定读取失败原因（同步跑在宿主进程里，异常被吞就永远查不到）
    try {
      const fsx = require('node:fs')
      const logp = join(dshHome(), 'logs', 'dsh-sync-init.log')
      fsx.appendFileSync(logp, `${new Date().toISOString()} readPromptBindings FAILED: ${String(e && e.message || e)}\n`)
    } catch {}
    return null
  }
}

/* 读整个 promptWorkshop 状态（版本+绑定+autoApply）。
   关键认知（2026-10-09 实验）：preset-lite 的 cordis.patch.yml 只是**投影**——session-kit
   在开机与版本变更时用 regeneratePromptExtras(versions) 从 memory.sqlite 重写它。所以
   只同步文件永远没用：下载把带测试的文件拷回来，下次开机 session-kit 又按 memory.sqlite
   里的版本列表（无测试）把文件重写回去 → 测试消失。真相在 memory.sqlite 的 versions。 */
async function readPromptWorkshopState(home) {
  try {
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(memorySqlitePath(home), { readOnly: true })
    try { db.exec('PRAGMA busy_timeout = 5000') } catch {}
    let row = null
    try { row = db.prepare("SELECT value FROM memory_settings WHERE key = 'promptWorkshop'").get() } finally { db.close() }
    if (!row?.value) return null
    const j = JSON.parse(row.value)
    if (!Array.isArray(j?.versions)) return null
    return { versions: j.versions, workspacePresets: j.workspacePresets ?? {}, autoApply: j.autoApply === true }
  } catch { return null }
}

async function applyPromptBindings(home, bindings, titleToPath) {
  if (!bindings || typeof bindings !== 'object') return { ok: true, changed: 0 }
  let changed = 0
  try {
    await withMemoryDbWrite(home, 'applyPromptBindings', (db) => {
      let row = null
      try { row = db.prepare("SELECT value FROM memory_settings WHERE key = 'promptWorkshop'").get() } catch {}
      const j = row?.value ? JSON.parse(row.value) : {}
      const wp = { ...(j.workspacePresets ?? {}) }
      for (const [title, preset] of Object.entries(bindings)) {
        const localPath = titleToPath.get(title)
        if (!localPath || typeof preset !== 'string') continue
        const key = workshopKeyOfDsh(localPath)
        if (wp[key] !== preset) { wp[key] = preset; changed++ }
      }
      if (changed > 0) {
        j.workspacePresets = normalizeWorkshopKeys(wp)
        db.prepare("INSERT INTO memory_settings (key, value, updated_at) VALUES ('promptWorkshop', ?, ?) " +
          "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
          .run(JSON.stringify(j), Date.now())
      }
    })
  } catch (e) {
    /* 原实现是裸 catch 返回 {ok:false} —— 上层只看 ok 不看原因，库坏了就是
       「同步显示成功但绑定没写进去」，永远查不到。这里补日志（2026-10-17）。 */
    try {
      const fsx = require('node:fs')
      fsx.appendFileSync(join(dshHome(), 'logs', 'dsh-sync-init.log'),
        `${new Date().toISOString()} applyPromptBindings FAILED: ${String((e && e.message) || e)}\n`)
    } catch {}
    return { ok: false, changed: 0, error: String((e && e.message) || e) }
  }
  return { ok: true, changed }
}

/* 下载时把云端 promptWorkshop 状态（版本+绑定+autoApply）整体写进本机 memory.sqlite。
   「下载即覆盖」语义：云端版本列表为准，本机独有版本被覆盖（用户明确要求）。
   bindings 的标题键翻译回本机路径。写完文件后 session-kit 需重启才生效（它开机从
   memory.sqlite 读 versions 并 regeneratePromptExtras 重写 preset 文件——所以重启后
   cordis.patch.yml 也会跟着变成云端版本）。 */
async function applyPromptWorkshopState(home, state2, titleToPath) {
  if (!state2 || typeof state2 !== 'object' || !Array.isArray(state2.versions)) return { ok: true, changed: 0 }
  try {
    return await withMemoryDbWrite(home, 'applyPromptWorkshopState', (db) => {
      let row = null
      try { row = db.prepare("SELECT value FROM memory_settings WHERE key = 'promptWorkshop'").get() } catch {}
      const j = row?.value ? JSON.parse(row.value) : {}
      const wp = {}
      for (const [title, preset] of Object.entries(state2.bindings ?? {})) {
        const localPath = titleToPath.get(title)
        if (localPath && typeof preset === 'string') wp[workshopKeyOfDsh(localPath)] = preset
      }
      const next = { ...j, versions: state2.versions, workspacePresets: normalizeWorkshopKeys(wp), autoApply: state2.autoApply === true }
      const nextStr = JSON.stringify(next)
      const curStr = row?.value ?? ''
      if (nextStr === curStr) return { ok: true, changed: 0 }
      db.prepare("INSERT INTO memory_settings (key, value, updated_at) VALUES ('promptWorkshop', ?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
        .run(nextStr, Date.now())
      try {
        const fsx = require('node:fs')
        fsx.appendFileSync(join(dshHome(), 'logs', 'dsh-sync-init.log'),
          `${new Date().toISOString()} applyPromptWorkshopState: versions=${state2.versions.length} bindings=${Object.keys(wp).length}（重启 DSH 后 session-kit 重生成 preset 文件）\n`)
      } catch {}
      return { ok: true, changed: 1 }
    })
  } catch (e) {
    try {
      const fsx = require('node:fs')
      fsx.appendFileSync(join(dshHome(), 'logs', 'dsh-sync-init.log'),
        `${new Date().toISOString()} applyPromptWorkshopState FAILED: ${String(e && e.message || e)}\n`)
    } catch {}
    return { ok: false, changed: 0 }
  }
}

/**
 * 顺序文件合并（2026-10-14）：上传前把云端已有 order 并进来，**本机顺序为准、
 * 云端独有的工作区/会话追加在尾部**。
 *
 * 原实现是整文件覆盖：PC 上传后云端 order 里手机的「手机专属」工作区 title 与
 * 它的 sessionIds 全部消失（真机复现）。而 applyWorkspaceOrder 是「只重排不增删」，
 * title 没了就永远排不回来 —— 顺序文件是共享资产，不能单侧独占。
 *
 * 语义（与用户「简单覆盖」期望一致）：
 *   - 本机存在的 → 本机顺序赢（覆盖）
 *   - 云端独有、本机没有的 → 追加保留（不影响本机，只是不抹掉对方）
 */
function mergeOrder(local, cloud) {
  if (!cloud || typeof cloud !== 'object') return local
  const out = JSON.parse(JSON.stringify(local))
  // 工作区标题：本机在前，云端独有追加
  const wsSeen = new Set()
  const ws = []
  for (const t of Array.isArray(out.workspaces) ? out.workspaces : []) {
    if (typeof t === 'string' && !wsSeen.has(t)) { ws.push(t); wsSeen.add(t) }
  }
  for (const t of Array.isArray(cloud.workspaces) ? cloud.workspaces : []) {
    if (typeof t === 'string' && !wsSeen.has(t)) { ws.push(t); wsSeen.add(t) }
  }
  out.workspaces = ws
  // 各工作区会话顺序：同上（本机在前、云端独有 id 追加）
  const sessions = { ...(out.sessions || {}) }
  for (const [title, ids] of Object.entries(cloud.sessions || {})) {
    if (!Array.isArray(ids)) continue
    const mine = Array.isArray(sessions[title]) ? sessions[title].filter((x) => typeof x === 'string') : []
    const seen = new Set(mine)
    for (const id of ids) if (typeof id === 'string' && !seen.has(id)) { mine.push(id); seen.add(id) }
    sessions[title] = mine
  }
  out.sessions = sessions
  // 归档/置顶：机械覆盖——本机为准直写云端（2026-11-06 定案，替换旧并集语义。
  // 旧并集让「取消置顶」永远传不出去：上传时云端旧值并回 order，下载时又把钉子并回本机，
  // 用户实测「取消置顶→上传→下载」后置顶复活。现改为只信本机，云端幽灵 archived 一并洗净。）
  for (const key of ['archived', 'pinned']) {
    if (!Array.isArray(out[key])) out[key] = []
  }
  // 手动顺序（sessionOrderByAccount 等）：逐工作区并集，本机在前；其余键本机赢
  if (cloud.manualOrder && typeof cloud.manualOrder === 'object') {
    const mo = { ...(out.manualOrder || {}) }
    if (cloud.manualOrder.sessionOrderByAccount && typeof cloud.manualOrder.sessionOrderByAccount === 'object') {
      const acc = { ...(mo.sessionOrderByAccount || {}) }
      for (const [key, ids] of Object.entries(cloud.manualOrder.sessionOrderByAccount)) {
        if (!Array.isArray(ids)) continue
        const mine = Array.isArray(acc[key]) ? acc[key].filter((x) => typeof x === 'string') : []
        const seen = new Set(mine)
        for (const id of ids) if (typeof id === 'string' && !seen.has(id)) { mine.push(id); seen.add(id) }
        acc[key] = mine
      }
      mo.sessionOrderByAccount = acc
    }
    out.manualOrder = mo
  }
  /* 提示词绑定/工坊（2026-10-17 修复：此前会**静默抹掉云端提示词配置**）。
     原实现：`if (cloud[key] && out[key]) out[key] = { ...cloud[key], ...out[key] }`
     —— 只要本机 out[key] 是 undefined 就整段跳过，云端值随之消失。而 out[key]
     为 undefined 的真实场景正是「本机 memory.sqlite 损坏」：
       readPromptBindings 读库失败 → 返回 null → order 上根本没有 promptBindings 字段
       → mergeOrder 跳过 → 上传的 workspace-order.json 里没有提示词块 → 覆盖云端
       → 另一台机器下载拿不到绑定 → 提示词同步彻底失效（真机复现：日志
       'readPromptBindings FAILED: database disk image is malformed'，此后云端
       order 的 promptBindings 永久为空）。
     修复原则：**本机读不到 ≠ 本机要删掉**。读不到就保留云端值，绝不因本地故障
     丢共享资产。只有本机「明确读到」才允许覆盖对应键。 */
  const localPromptUnreadable = local && local._promptUnreadable === true
  for (const key of ['promptBindings', 'promptWorkshop']) {
    const cloudVal = cloud && cloud[key]
    if (!cloudVal || typeof cloudVal !== 'object') continue
    const localVal = out[key]
    // 本机读库失败，或本机压根没有该字段 → 云端值原样保留
    if (localPromptUnreadable || localVal === undefined || localVal === null || typeof localVal !== 'object') {
      out[key] = JSON.parse(JSON.stringify(cloudVal))
      continue
    }
    // 两边都有：键并集（本机同键覆盖、云端独有键保留）
    if (key === 'promptBindings') {
      out[key] = { ...cloudVal, ...localVal }
      continue
    }
    /* promptWorkshop 是**嵌套结构**（versions 数组 + bindings 对象 + autoApply），
       浅合并会让本机的空 versions 覆盖云端的真实版本列表 —— 那等于把「普通节约/
       作文批改/Learning」三个自建预设从云端删掉（session-kit 下次开机按 versions
       重写 cordis.patch.yml，文件里的 workshop:extra 区就被清空）。
       所以逐字段合并，且 versions 用「非空者赢」。 */
    const localVersions = Array.isArray(localVal.versions) ? localVal.versions : []
    const cloudVersions = Array.isArray(cloudVal.versions) ? cloudVal.versions : []
    const merged = { ...cloudVal, ...localVal }
    merged.versions = localVersions.length > 0 ? localVersions : cloudVersions
    if (cloudVal.bindings && typeof cloudVal.bindings === 'object') {
      merged.bindings = {
        ...cloudVal.bindings,
        ...(localVal.bindings && typeof localVal.bindings === 'object' ? localVal.bindings : {}),
      }
    }
    if (typeof localVal.autoApply !== 'boolean' && typeof cloudVal.autoApply === 'boolean') {
      merged.autoApply = cloudVal.autoApply
    }
    out[key] = merged
  }
  return out
}

async function readWorkspaceOrder() {
  const wsPath = join(dshHome(), 'storages', 'workspace.json')
  let doc
  try { doc = JSON.parse(await fsP.readFile(wsPath, 'utf8')) } catch { return null }
  const table = doc?.tables?.workspaces
  if (!table || typeof table !== 'object') return null
  const wsIds = Array.isArray(doc?.global?.workspaceIds) ? doc.global.workspaceIds : []
  const order = { version: 1, workspaces: [], sessions: {} }
  // 归档/置顶标记也同步（会话 id 可跨设备移植），让一台设备归档/置顶能带到其他设备
  order.archived = Array.isArray(doc?.global?.archivedSessionIds) ? doc.global.archivedSessionIds.filter((s) => typeof s === 'string') : []
  order.pinned = Array.isArray(doc?.global?.pinnedSessionIds) ? doc.global.pinnedSessionIds.filter((s) => typeof s === 'string') : []
  // 提示词工作区绑定+版本：路径键 → 标题键（跨设备可移植）。版本也必须同步——
  // cordis.patch.yml 只是投影，session-kit 从 memory.sqlite 的 versions 重写它。
  {
    /* 先探测库健康：读失败时**不能**让 order 看起来像「本机没有提示词配置」，
       否则 mergeOrder 会把云端值当成「对端已删除」而丢弃（2026-10-17 真机根因）。
       健康检查不过 → 打不可枚举标记（JSON.stringify 不会写进云端文件），
       由 mergeOrder 判定「本机状态不可信 → 原样保留云端」。 */
    const health = memoryDbHealth(dshHome())
    if (!health.ok) {
      Object.defineProperty(order, '_promptUnreadable', { value: true, enumerable: false })
    }
    const titleToPath = new Map()
    for (const w of Object.values(table)) if (w?.title && w.path) titleToPath.set(w.title, w.path)
    const bindings = health.ok ? await readPromptBindings(dshHome(), titleToPath) : null
    if (bindings) order.promptBindings = bindings
    const wsState = health.ok ? await readPromptWorkshopState(dshHome()) : null
    if (wsState) {
      // workspacePresets 键翻译成标题
      const tp = {}
      for (const [p, preset] of Object.entries(wsState.workspacePresets ?? {})) {
        const t = titleFromPath(p)
        if (t) tp[t] = preset
      }
      order.promptWorkshop = { versions: wsState.versions, bindings: tp, autoApply: wsState.autoApply }
    }
    try {
      const fsx = require('node:fs')
      const logp = join(dshHome(), 'logs', 'dsh-sync-init.log')
      const healthNote = health.ok ? 'ok' : `UNREADABLE(${health.reason})→保留云端提示词配置`
      fsx.appendFileSync(logp, `${new Date().toISOString()} readWorkspaceOrder db=${healthNote} promptBindings=${bindings ? Object.keys(bindings).length : 'null'} versions=${order.promptWorkshop?.versions?.length ?? 'null'}\n`)
    } catch {}
  }
  const byTitle = new Set()
  // 先按 workspaceIds 顺序收（这就是显示顺序）
  for (const id of wsIds) {
    const w = table[id]
    if (!w || typeof w.title !== 'string' || byTitle.has(w.title)) continue
    byTitle.add(w.title)
    order.workspaces.push(w.title)
    order.sessions[w.title] = Array.isArray(w.sessionIds) ? w.sessionIds.filter(s => typeof s === 'string') : []
  }
  // 表里有、但不在 workspaceIds 的（悬空）也带上，避免顺序丢失
  for (const w of Object.values(table)) {
    if (!w || typeof w.title !== 'string' || byTitle.has(w.title)) continue
    byTitle.add(w.title)
    order.workspaces.push(w.title)
    order.sessions[w.title] = Array.isArray(w.sessionIds) ? w.sessionIds.filter(s => typeof s === 'string') : []
  }
  // 手动排序桥接：嵌 order 文件带上云。两处关键（2026-10-10 手机实测）：
  // ① 文件新形状是 {savedAt,value}，老读法取不到 orderBy 会静默不导出；
  // ② 组键是各设备工作区 UUID（PC 的 db0b60f9 = 手机的 022195f6，同工作区不同键！）
  //    原样拷贝对端永远匹配不上——导出时翻译成标题（可移植），对端下载时翻回本机 id。
  try {
    const mo = JSON.parse(await fsP.readFile(join(dshHome(), 'manual-order.json'), 'utf8'))
    const raw = mo && typeof mo === 'object' && mo.value !== undefined ? mo.value : mo
    /* 2026-12-05：orderBy='updated' 也导出。宿主侧栏默认就是按更新时间排，
       若只在 manual 时导出，对端永远不知道这台机器的显示模式，面板/落地会拿一份
       过期的手动顺序冒充「对端顺序」——用户实测两边排序对不上的一类来源。 */
    if (raw && typeof raw === 'object' && (raw.orderBy === 'manual' || raw.orderBy === 'updated') && raw.sessionOrderByAccount) {
      const id2t = new Map()
      for (const id of (doc?.global?.workspaceIds ?? [])) { const t = table?.[id]?.title; if (t) id2t.set(id, t) }
      const translated = {}
      for (const [k, arr] of Object.entries(raw.sessionOrderByAccount)) translated[id2t.get(k) ?? k] = arr
      order.manualOrder = { ...raw, sessionOrderByAccount: translated }
    }
  } catch { /* 没有手动顺序文件=没桥接过，跳过 */ }
  return order
}

/** 经 registry 应用顺序：global（workspaceIds/archived/pinned）一次 setState，
 *  每个工作区 sessionIds 走 entity.mutate（官方表写，带 sessionPath 过滤语义）。 */
async function applyWorkspaceOrderViaRegistry(reg, order) {
  const state = reg.requireState()
  // 工作区顺序
  const idByTitle = new Map()
  for (const id of state.workspaceIds) {
    const ent = reg.get(id)
    const t = ent?.title
    if (typeof t === 'string' && !idByTitle.has(t)) idByTitle.set(t, id)
  }
  const orderedIds = []
  for (const t of order.workspaces) { const id = idByTitle.get(t); if (id && !orderedIds.includes(id)) orderedIds.push(id) }
  const newWsIds = [...orderedIds, ...state.workspaceIds.filter((id) => !orderedIds.includes(id))]
  const wsChanged = newWsIds.length === state.workspaceIds.length && newWsIds.some((v, i) => v !== state.workspaceIds[i])
  // 归档/置顶：机械覆盖——以云端为准替换本机 + 只保留本机确实存在的（sessionKnown 权威判定，防幽灵）
  const localKnownCache = new Set(Array.isArray(state.archivedSessionIds) ? state.archivedSessionIds : [])
  const localKnown = async (id) => {
    if (localKnownCache.has(id)) return true
    try { return typeof reg.sessionKnown === 'function' ? (await reg.sessionKnown(id)) === true : false } catch { return false }
  }
  const mergeFlag = async (key) => {
    const remote = order[key]
    if (!Array.isArray(remote)) return state[key] // 云端 order 无该字段（旧格式）→ 不动本机
    const cur = Array.isArray(state[key]) ? state[key] : []
    const keep = []
    for (const id of remote) {
      if (typeof id === 'string' && (cur.includes(id) || (await localKnown(id)))) keep.push(id)
    }
    return keep.length === cur.length && keep.every((v, i) => v === cur[i]) ? cur : keep
  }
  const newArchived = await mergeFlag('archived')
  const newPinned = await mergeFlag('pinned')
  const flagChanged = newArchived !== state.archivedSessionIds || newPinned !== state.pinnedSessionIds
  if (wsChanged || flagChanged) {
    await reg.enqueueOperation(() => reg.setState({ ...state, workspaceIds: newWsIds, archivedSessionIds: newArchived, pinnedSessionIds: newPinned }))
  }
  // 会话顺序（每个工作区一次表写）
  let sessReordered = 0
  for (const id of newWsIds) {
    const ent = reg.get(id)
    if (!ent) continue
    const want = order.sessions?.[ent.title]
    if (!Array.isArray(want)) continue
    const cur = ent.sessionIds
    const known = want.filter((s) => cur.includes(s))
    if (!known.length) continue
    const rest = cur.filter((s) => !known.includes(s))
    const newS = [...known, ...rest]
    if (newS.length === cur.length && newS.every((v, i) => v === cur[i])) continue
    await ent.mutate((record) => record.sessionIds.length === newS.length && record.sessionIds.every((v, i) => v === newS[i])
      ? record
      : { ...record, sessionIds: newS })
    sessReordered++
  }
  const result = { ok: true, changed: wsChanged || flagChanged || sessReordered > 0, sessions: sessReordered, via: 'registry', wsChanged, flagChanged }
  try {
    const fsx = await import('node:fs')
    fsx.appendFileSync(dshHome() + '/logs/dsh-sync-init.log', new Date().toISOString() + ' orderViaRegistry ws=' + wsChanged + ' sess=' + sessReordered + ' flag=' + flagChanged + '\n')
  } catch {}
  return result
}

async function applyWorkspaceOrder(order, ctx) {
  if (!order || !Array.isArray(order.workspaces) || typeof order.sessions !== 'object') return { ok: false, error: 'invalid-order' }
  // ── registry 快路径（2026-10-10 手机实测定案）：存储层是纯内存读、写才落盘，
  // 直接改 workspace.json 文件宿主永远看不见（还会被它的下次 setState 用旧内存盖掉）——
  // 这就是「文件对了但界面要重启才同步」的根因。走 registry 正规写入（内存+文件
  // 原子生效、事件推送客户端即时刷新），失败才降级老的文件直写。
  let viaRegistry = null
  if (ctx && typeof ctx.inject === 'function') {
    try {
      let reg = null
      await ctx.inject(['workspaceRegistry'], async (svcs) => { reg = svcs?.workspaceRegistry ?? null })
      if (reg && typeof reg.list === 'function' && typeof reg.setState === 'function') {
        viaRegistry = await applyWorkspaceOrderViaRegistry(reg, order)
      }
    } catch (e) { try { ctx.logger?.warn?.('dsh-sync: order via registry 失败，降级文件写: ' + (e && e.message)) } catch {} }
  }
  const wsPath = join(dshHome(), 'storages', 'workspace.json')
  let doc
  try { doc = JSON.parse(await fsP.readFile(wsPath, 'utf8')) } catch { return { ok: false, error: 'workspace.json-unreadable' } }
  const table = doc?.tables?.workspaces
  const wsIds = doc?.global?.workspaceIds
  if (!table || !Array.isArray(wsIds)) return { ok: false, error: 'unexpected-workspace-shape' }
  // title -> id（重复 title 只认第一个，其余原位不动）
  const idByTitle = new Map()
  for (const id of wsIds) {
    const t = table[id]?.title
    if (typeof t === 'string' && !idByTitle.has(t)) idByTitle.set(t, id)
  }
  // 按 order.workspaces 重排 workspaceIds；未知/重复的保持原相对顺序垫底
  const orderedIds = []
  for (const t of order.workspaces) { const id = idByTitle.get(t); if (id && !orderedIds.includes(id)) orderedIds.push(id) }
  const restIds = wsIds.filter(id => !orderedIds.includes(id))
  const newWsIds = [...orderedIds, ...restIds]
  let changed = false
  if (newWsIds.length === wsIds.length && newWsIds.some((v, i) => v !== wsIds[i])) {
    doc.global.workspaceIds = newWsIds
    changed = true
  }
  // 每个工作区的 sessionIds 重排（只排本机已知的，未知的垫底；绝不跨工作区移动）
  let sessReordered = 0
  for (const id of newWsIds) {
    const w = table[id]
    if (!w || !Array.isArray(w.sessionIds)) continue
    const list = order.sessions?.[w.title]
    if (!Array.isArray(list)) continue
    const known = list.filter(s => w.sessionIds.includes(s))
    if (!known.length) continue
    const rest = w.sessionIds.filter(s => !known.includes(s))
    const newS = [...known, ...rest]
    if (newS.length === w.sessionIds.length && newS.some((v, i) => v !== w.sessionIds[i])) {
      w.sessionIds = newS
      sessReordered++
      changed = true
    }
  }
  // 归档/置顶标记：以云端为准机械覆盖（一台设备的取消置顶/归档也能传到其他设备），
  // 只保留本机真实存在的会话 id（避免给不存在的会话引入幽灵墓碑——那会让宿主报 duplicate/加载失败）。
  const allLocalIds = new Set()
  for (const w of Object.values(table)) if (Array.isArray(w?.sessionIds)) for (const s of w.sessionIds) allLocalIds.add(s)
  const mergeFlagList = (key, remoteArr) => {
    if (!Array.isArray(remoteArr)) return // 云端 order 无该字段（旧格式）→ 不动本机
    const cur = Array.isArray(doc.global[key]) ? doc.global[key] : []
    const merged = [...new Set(remoteArr)].filter((id) => allLocalIds.has(id))
    if (merged.length !== cur.length || merged.some((v, i) => v !== cur[i])) { doc.global[key] = merged; changed = true }
  }
  mergeFlagList('archivedSessionIds', order.archived)
  mergeFlagList('pinnedSessionIds', order.pinned)
  // 提示词工作区绑定：标题键 → 本机路径键，写进本机 memory.sqlite（session-kit 缓存在
  // 内存，需重启才生效——这是宿主设计，文件层面已同步到位）
  let bindingsChanged = 0
  if (order.promptWorkshop && typeof order.promptWorkshop === 'object') {
    // 完整状态（版本+绑定+autoApply）：下载即覆盖，版本列表以云端为准
    const titleToPath2 = new Map()
    for (const w of Object.values(table)) if (w?.title && w.path) titleToPath2.set(w.title, w.path)
    const wr = await applyPromptWorkshopState(dshHome(), order.promptWorkshop, titleToPath2)
    if (wr?.ok) bindingsChanged = wr.changed || 0
    else ctx?.logger?.warn?.('[dsh-sync] 提示词工坊状态应用失败（重试后仍失败，绑定保持库内现状）: ' + (wr?.error || 'unknown'))
  } else if (order.promptBindings && typeof order.promptBindings === 'object') {
    const titleToPath = new Map()
    for (const w of Object.values(table)) if (w?.title && w.path) titleToPath.set(w.title, w.path)
    const br = await applyPromptBindings(dshHome(), order.promptBindings, titleToPath)
    if (br?.ok) bindingsChanged = br.changed || 0
    else ctx?.logger?.warn?.('[dsh-sync] 提示词绑定应用失败（重试后仍失败）: ' + (br?.error || 'unknown'))
  }
  // 手动排序桥接回写：云端顺序落成本机文件，session-kit 客户端按「savedAt 新者胜」种进浏览器。
  // savedAt=下载时刻（比两台设备各自的上次推送都新）→ 对端浏览器下次加载必然采纳。
  if (order.manualOrder && typeof order.manualOrder === 'object' && (order.manualOrder.orderBy === 'manual' || order.manualOrder.orderBy === 'updated')) {
    try {
      const t2id = new Map()
      for (const [id, w] of Object.entries(table ?? {})) if (w?.title) t2id.set(w.title, id)
      const sess2 = {}
      for (const [k, arr] of Object.entries(order.manualOrder.sessionOrderByAccount ?? {})) sess2[t2id.get(k) ?? k] = arr
      let value = { ...order.manualOrder, sessionOrderByAccount: sess2 }
      /* updated 模式常带空 sessionOrderByAccount（宿主切模式会清空）——照单全收会抹掉
         本机已有的分组手动顺序，跨设备链路就此断掉。这种情况保留本机顺序、只更新模式。 */
      if (value.orderBy === 'updated' && Object.keys(sess2).length === 0) {
        try {
          const prev = JSON.parse(await fsP.readFile(join(dshHome(), 'manual-order.json'), 'utf8'))
          const pv = prev && typeof prev === 'object' && prev.value !== undefined ? prev.value : prev
          if (pv && typeof pv.sessionOrderByAccount === 'object' && pv.sessionOrderByAccount !== null) {
            value = { ...value, sessionOrderByAccount: pv.sessionOrderByAccount }
          }
        } catch { /* 没有旧文件 → 保持空 */ }
      }
      await atomicWriteFile(join(dshHome(), 'manual-order.json'), JSON.stringify({ savedAt: Date.now(), value }))
    } catch {}
  }
  if (viaRegistry && viaRegistry.ok) {
    return { ...viaRegistry, bindings: bindingsChanged }
  }
  if (!changed && bindingsChanged === 0) return { ok: true, changed: false }
  if (changed) {
    try {
      await fsP.copyFile(wsPath, wsPath + '.bak-order')
      await atomicWriteFile(wsPath, JSON.stringify(doc, null, 2))
    } catch (e) { return { ok: false, error: 'write-failed: ' + String(e?.message ?? e) } }
  }
  return { ok: true, changed: true, sessions: sessReordered, bindings: bindingsChanged }
}

// ── 清残留 git index.lock ──
// 上次 git 进程被中断（上传失败/手机中断）会留下 .git/index.lock，之后所有 git 操作
// 报 "remove the file manually to continue"。sync 自己有 .lock 保证同一时刻只有一个
// 同步在跑，所以此刻若 index.lock 还在 = 上次中断的残留，安全删除。
async function clearStaleGitLock(repoDir) {
  /* [2026-11-27 事故根因] 原来只清 index.lock —— 但下载/上传全走 `git fetch --depth 1`，
     那条路要抢的是 .git/shallow.lock，不是 index.lock。clone 被中断（App 重启/超时）留下的
     shallow.lock 会让此后**每一次** fetch 都报 "Unable to create '...shallow.lock': File exists"
     → 同步永久失败，且报错只说「另一个 git 进程在跑」，根本指不到真相。
     本函数只在持有 sync .lock 时被调 = 必无活 git，这些锁一律是残留，安全删。 */
  let removed = false
  for (const name of ['index.lock', 'shallow.lock', 'HEAD.lock', 'config.lock', 'packed-refs.lock']) {
    const lock = join(repoDir, '.git', name)
    try { await fsP.access(lock); await fsP.unlink(lock); removed = true } catch { }
  }
  /* [2026-11-15 安全停止配套] 被 10min 超时/停止按钮杀掉的 fetch 会留 tmp_pack_* 半截包
     （git 判定 garbage，喂大仓库画像）。本函数只在持有 sync .lock 时被调 = 必无活 git，清之安全。 */
  try {
    const packDir = join(repoDir, '.git', 'objects', 'pack')
    for (const ent of await fsP.readdir(packDir).catch(() => [])) {
      if (String(ent).startsWith('tmp_pack_')) await fsP.rm(join(packDir, ent), { force: true }).catch(() => { })
    }
  } catch { }
  // refs 目录下的 *.lock（fetch 写 remote ref 时中断留下）
  try {
    for (const sub of ['refs/heads', 'refs/remotes/origin']) {
      const dir = join(repoDir, '.git', sub)
      for (const ent of await fsP.readdir(dir).catch(() => [])) {
        if (String(ent).endsWith('.lock')) { await fsP.rm(join(dir, ent), { force: true }).catch(() => { }); removed = true }
      }
    }
  } catch { }
  return removed
}

// ── 下载后归一化 + 去重（跨设备兼容的核心）──
// 会话项目目录由 header.cwd 派生（encodeWorkspaceDir），而 cwd 是各设备绝对路径：
// PC 的 --C-Users-... 与手机的 --root-... 是两个不同目录 → 同一会话 id 在云端存成两份
// → merge 只增不删 → 每次下载都拉回重复 → 宿主报 "duplicate JSONL session id" 拒绝加载。
// 归一化：下载收尾把「非本机权威目录」里的会话，按 cwd 的文件夹名匹配到本地 workspace，
// 把 header.cwd 改写成本机路径并搬进本机权威目录 → 同一会话无论哪台设备推的都落到同一
// 目录 → 上传覆盖天然生效、彻底无重复。本机已有的 id（权威目录里）优先，外来副本入备份。
function scanZstdFrames(buf) {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const idx = []
  let i = -1
  while ((i = buf.indexOf(magic, i + 1)) !== -1) idx.push(i)
  idx.push(buf.length)
  return idx
}

// 2026-11-30: every landing path checks the local SK marker before touching live.
async function sessionExcisionReason(livePath, load, format) {
  const id = sessionIdForPayload(livePath)
  if (id === null) return null
  return checkCandidate(await readGuard(dshHome(), id), load, format)
}

// 2026-11-30: generic restore/browser paths may copy one member of a split
// payload. Check the complete source chain before allowing any member through.
async function sessionExcisionFileReason(livePath, loadBlob, loadParts) {
  const name = basename(livePath)
  if (/^session\.v4\.jsonl\.zstd\.part\d{4}$/.test(name)) return sessionExcisionReason(livePath, loadParts, 'zstd')
  return sessionExcisionReason(livePath, loadBlob, name === 'session.v4.jsonl' ? 'jsonl' : 'zstd')
}

function reportExcisionSkip(logger, id, reason) {
  const msg = '[dsh-sync] ' + id + ' (' + reason + ')'
  try { logger?.warn?.(msg) } catch {}
  syncLogLine(msg)
}

// ── 会话落地完整性门（2026-10-11 4ce9464e 缺口事故复盘）──────────────────
// 远端会话字节写进 live 之前，先按宿主 gateway 的两条硬规则验一遍：
//   ① seq 必须自 0 起密集连续（缺一条即 "released v2 row has seq gap"）
//   ② assistant/attempt|assistant/message 的 settlement（turn/step 整数 + stream 数组）齐全
//      （缺一条即 "seed assistant/attempt has invalid settlement fields"）
// 两条各对应一次真实事故（34da settlement、4ce seq 断口）。坏文件不拒收也不盖权威：
// 落进 sessions/--quarantine--/（未分组形态，宿主不会加载），附 .why.json 记病因，
// 本机权威副本分毫不动，病样本照样到达本机供排查。返回 true=放行，false=已隔离。
async function gateSessionPayload(livePath, buf, logger) {
  if (!livePath.endsWith('session.v4.jsonl.zstd')) return true
  const problems = []
  try {
    const zlib = require('node:zlib')
    const idx = scanZstdFrames(buf)
    if (idx.length < 2) { problems.push('不是多帧 zstd 会话文件') } else {
      const lines = []
      for (let i = 0; i < idx.length - 1 && problems.length < 5; i++) {
        try { lines.push(...zlib.zstdDecompressSync(buf.subarray(idx[i], idx[i + 1])).toString('utf8').split('\n').filter(Boolean)) }
        catch (e) { problems.push('帧' + i + '解压失败: ' + String(e && e.message)) }
      }
      const evs = []
      for (const l of lines) {
        let e = null
        try { e = JSON.parse(l) } catch { problems.push('存在非 JSON 行'); break }
        if (e && e.type === 'session' && e.seq === undefined) continue   // 头行不参与 seq 序列
        evs.push(e)
      }
      for (let i = 0; i < evs.length && problems.length < 5; i++) {
        const e = evs[i]
        if (!e || typeof e.seq !== 'number' || e.seq !== i) problems.push('seq 断口@行位 ' + i + ': ' + (e && e.seq))
        else if (e.type === 'assistant/attempt' || e.type === 'assistant/message') {
          const d = e.data || {}
          if (!Number.isInteger(d.turn) || !Number.isInteger(d.step) || !Array.isArray(d.stream)) problems.push(e.type + '@' + e.seq + ' settlement 不全')
        }
      }
    }
  } catch (e) { problems.push('校验异常: ' + String(e && e.message)) }
  if (problems.length === 0) return true
  try {
    const tail = livePath.replace(/[\\/]session\.v4\.jsonl\.zstd$/, '')
    const wsDir = tail.slice(0, tail.lastIndexOf(sep))
    const sessionsRoot = wsDir.slice(0, wsDir.lastIndexOf(sep))
    const qPath = join(sessionsRoot, '--quarantine--', relative(sessionsRoot, livePath))
    await fsP.mkdir(join(qPath, '..'), { recursive: true })
    await fsP.writeFile(qPath, buf)
    await fsP.writeFile(qPath + '.why.json', JSON.stringify({ at: new Date().toISOString(), from: livePath, problems }, null, 2))
  } catch (e) { problems.push('隔离写入失败: ' + String(e && e.message)) }
  try { if (logger && typeof logger.warn === 'function') logger.warn('[dsh-sync] integrity gate: 隔离 ' + livePath + ' → ' + problems[0]) } catch {}
  return false
}

// ── 2026-11-17 SQLite 落地安全封装（挂账②根修，事故驱动）─────────────────────
// 事故：11-17 15:29 syncRun 下载段 jsonl 车道 writeFile 覆盖 live memory.sqlite 时，
// 宿主 15:27 写下的 3.9MB -wal 未清 → WAL 帧套在被覆盖的新主文件上 → malformed →
// 记忆面板归零 + 宿主移除 11 个记忆/任务工具（交接挂账②实爆；exp.1 加 jsonl 分支时
// 漏接了 gateSqlitePayload 的门②）。本封装把门②的"拒绝"语义升级为"空闲自动收敛"：
//   ① 先尽力删 -wal/-shm（宿主无连接时最干净，删掉=绝对安全）；
//   ② 删不掉（宿主连接活着）→ wal_checkpoint(TRUNCATE)：帧合并进旧主文件并截 0B，
//     合并结果马上会被覆盖，目的只是把 WAL 清成无帧空壳；
//   ③ TRUNCATE 后 -wal 仍 >0B（宿主恰在写，checkpoint busy）→ 拒绝落地（继承门②语义）。
// 返回 { ok, reason }；调用方 ok=false 时 push skipped，不得继续 writeFile/copyFile。
function walCheckpointTruncate(dbPath) {
  try {
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(dbPath)
    try { db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() } finally { try { db.close() } catch {} }
  } catch { /* busy/损坏：调用方以 -wal size 复核为准 */ }
}

/* ── [9999.9.9 宿主在线守卫·平台语义修正] ──────────────────────────────────
 * 旧守卫逻辑 = 「rm -wal 失败 ⇒ 宿主在写 ⇒ 拒绝」。那是 Windows 语义；Android/Linux
 * 的 unlink 对打开中文件照样成功 → 守卫在手机上必然失效（2026-11-21 16:50 实锤：宿主
 * 活着时 memory.sqlite 主文件被整文件覆盖、WAL 被孤儿化，16:53 重启丢未 checkpoint
 * 尾巴 = 11-17 事故配方的平台变体）。Linux 侧改扫 /proc 各进程的 fd 链接：任何进程仍
 * 持有 库/-wal/-shm 打开句柄即视为「宿主在线」。Windows 无 /proc，恒 false → 行为完全
 * 退回旧 rm-fails 语义（PC 现状不变）。 */
function sqliteHostHoldsFd(livePath) {
  if (process.platform === 'win32') return false
  const fsx = require('node:fs')
  const pathMod = require('node:path')
  let targets
  try { targets = new Set([pathMod.resolve(livePath), pathMod.resolve(livePath + '-wal'), pathMod.resolve(livePath + '-shm')]) } catch { return false }
  let pids = []
  try { pids = fsx.readdirSync('/proc').filter((p) => /^\d+$/.test(p)) } catch { return false }
  for (const pid of pids) {
    let fds = []
    try { fds = fsx.readdirSync('/proc/' + pid + '/fd') } catch { continue }
    for (const fd of fds) {
      let t = null
      try { t = fsx.readlinkSync('/proc/' + pid + '/fd/' + fd) } catch { continue }
      try { if (targets.has(pathMod.resolve(String(t)))) return true } catch {}
    }
  }
  return false
}

/* [9999.9.9] 下载性能/结果落盘日志。ctx.logger 只进 console（手机端随重启丢失，
 * 11-21 取证时两轮下载的日志全灭）。关键节点同步追加进 logs/dsh-sync-init.log，
 * 用户「看看日志」才真的有得看。失败静默——日志绝不阻断同步。 */
function syncLogLine(line) {
  try { require('node:fs').appendFileSync(join(dshHome(), 'logs', 'dsh-sync-init.log'), new Date().toISOString() + ' ' + line + '\n') } catch {}
}

async function safeSqliteLanding(livePath, logger, opts) {
  /* opts.strict=true（raw copyFile / .zst 落地）：宿主仍持有连接 → 拒绝整文件覆盖。
     opts.strict=false（jsonl 差量/重建路径前置）：宿主在线时只跳过 WAL 清理
     （差量写本就 WAL 多连接并发安全），不拦路；后续若走到「整文件覆盖」另有守卫。 */
  const strict = !!(opts && opts.strict)
  if (sqliteHostHoldsFd(livePath)) {
    if (strict) {
      const msg = livePath + ' 仍有进程持有打开句柄（宿主在线），拒绝整文件覆盖以防 WAL 孤儿/新旧页错位（11-17 事故配方·Linux 平台变体）；请稍后重试或重启 DSH。'
      try { if (logger && typeof logger.warn === 'function') logger.warn('[dsh-sync] sqlite 落地安全封装: ' + msg) } catch {}
      return { ok: false, reason: msg }
    }
    return { ok: true, hostOnline: true }
  }
  const fsx = require('node:fs')
  const walPath = livePath + '-wal'
  try { fsx.rmSync(walPath, { force: true }) } catch {}
  try { fsx.rmSync(livePath + '-shm', { force: true }) } catch {}
  let walSize = 0
  try { walSize = fsx.statSync(walPath).size } catch {}
  if (walSize > 0) {
    walCheckpointTruncate(livePath)
    try { walSize = fsx.statSync(walPath).size } catch { walSize = 0 }
    if (walSize > 0) {
      const msg = livePath + ' 的 WAL 在 checkpoint(TRUNCATE) 后仍 ' + walSize + 'B（DSH 正在写库），拒绝覆盖以防新旧页错位（11-17 事故配方）；请稍后重试或退出 DSH。'
      try { if (logger && typeof logger.warn === 'function') logger.warn('[dsh-sync] sqlite 落地安全封装: ' + msg) } catch {}
      return { ok: false, reason: msg }
    }
  }
  return { ok: true }
}

// 落地后清理：主文件已换，残留 0B -wal/-shm 空壳无帧无害，删掉更干净（尽力，busy 不报错）
async function sqliteLandingCleanup(livePath) {
  try { await fsP.rm(livePath + '-wal', { force: true }) } catch {}
  try { await fsP.rm(livePath + '-shm', { force: true }) } catch {}
}

// ── 2026-11-01 SQLite 下载门（gateSqlitePayload，3.2 止血，事故驱动，别删）─────
// 事故链：PC memory.sqlite 于 10-22~10-26 间二次损坏（B-tree 坏页）并被多次上传，
// 10-31 深夜手机端点下载 → 云端坏库整文件覆盖手机本地 → 手机库毁（"库坏了修了一些"）。
// 另一配方：本地 WAL 未合并时覆盖主库 = 新旧页错位（10-22 与 10-26 两次 PC 坏库同款）。
// 门对 *.sqlite 的下载 apply 做三件事：
//   ① 云端副本落临时文件跑 PRAGMA integrity_check（机器无 sqlite3 CLI，用 node:sqlite），
//     不 ok → 副本进 dsh-sync/quarantine/ 隔离（学 sessions --quarantine-- 范式），拒绝覆盖；
//   ② 本地主库旁存在非空 -wal（宿主正在写库）→ 拒绝覆盖，提示退出 DSH 后重试；
//     为什么不直接删 wal：宿主连接还开着，删 wal 是未定义行为；拒绝+提示才是安全语义。
//   ③ 放行前把本地主库 + wal + shm 三件套快照进 dsh-sync/pre-apply-backup/<时间戳>/
//     （10-20 手工救命快照 snapshots/manual-* 的自动化版；快照失败不阻断但尽量落盘）。
// 返回 { ok: true } 或 { ok: false, reason }——reason 进下载回执 failed[].error，失败可见（红线）。
async function gateSqlitePayload(livePath, buf, logger, stamp) {
  if (!livePath.toLowerCase().endsWith('.sqlite')) return { ok: true }
  const home = dshHome()
  const problems = []
  // ① 云端副本完整性
  const tmpPath = join(home, 'dsh-sync', `gate-tmp-${randomUUID()}.sqlite`)
  try {
    await fsP.mkdir(join(tmpPath, '..'), { recursive: true })
    await fsP.writeFile(tmpPath, buf)
    const { DatabaseSync } = require('node:sqlite')
    let db = null
    try {
      db = new DatabaseSync(tmpPath, { readOnly: true })
      for (const r of db.prepare('PRAGMA integrity_check').all()) {
        if (r.integrity_check !== 'ok') problems.push('云端副本 ' + r.integrity_check)
      }
    } finally { try { if (db) db.close() } catch {} }
  } catch (e) { problems.push('云端副本无法校验: ' + String(e && e.message)) }
  finally { try { await fsP.rm(tmpPath, { force: true }) } catch {} }
  if (problems.length > 0) {
    try {
      const qDir = join(home, 'dsh-sync', 'quarantine')
      await fsP.mkdir(qDir, { recursive: true })
      const qPath = join(qDir, stamp + '-' + livePath.split(/[\\/]/).pop())
      await fsP.writeFile(qPath, buf)
      await fsP.writeFile(qPath + '.why.json', JSON.stringify({ at: new Date().toISOString(), livePath, problems }, null, 2))
    } catch {}
    try { if (logger && typeof logger.warn === 'function') logger.warn('[dsh-sync] sqlite 下载门: 隔离云端副本 ' + livePath + ' → ' + problems[0]) } catch {}
    return { ok: false, reason: 'sqlite 下载门：云端副本 integrity 不通过（' + problems[0] + '），副本已隔离到 dsh-sync/quarantine/，本地未动' }
  }
  // ② 本地 WAL 未合并 → 拒绝（退出 DSH 后 wal 清空/合并，届时放行）
  try {
    const walStat = await fsP.stat(livePath + '-wal')
    if (walStat.size > 0) {
      const msg = '本地 ' + livePath + ' 存在未合并 WAL（' + walStat.size + 'B，DSH 正在写库）：此时覆盖主库会新旧页错位（10-22/10-26 两次坏库配方），已拒绝。请完全退出 DSH 后再点下载。'
      try { if (logger && typeof logger.warn === 'function') logger.warn('[dsh-sync] sqlite 下载门: ' + msg) } catch {}
      return { ok: false, reason: msg }
    }
  } catch { /* 本地无库或无 wal（新机拉取），放行 */ }
  // ③ 覆盖前快照本地三件套
  try {
    const snapDir = join(home, 'dsh-sync', 'pre-apply-backup', stamp)
    await fsP.mkdir(snapDir, { recursive: true })
    const base = livePath.split(/[\\/]/).pop()
    for (const ext of ['', '-wal', '-shm']) {
      try {
        const b = await fsP.readFile(livePath + ext)
        if (b && b.length) await fsP.writeFile(join(snapDir, base + ext), b)
      } catch { /* 单件缺失属正常 */ }
    }
  } catch (e) {
    try { if (logger && typeof logger.warn === 'function') logger.warn('[dsh-sync] sqlite 下载门: 快照失败（继续，但失去回滚点）: ' + String(e && e.message)) } catch {}
  }
  return { ok: true }
}

// ── 2026-11-03 sqlite 健康底座（启动自愈 + 上传门共用，事故驱动，别删）─────
// 11-03 事故：FTS shadow 表损坏的库被镜像进影子仓并推上云端；本机库坏了插件
// 毫无感知、更无自愈。三洞齐补：①启动自愈（本坏影好→换库）②上传门（本坏→拒传）
// ③体积巡检（push 超限警告→自动删仓重建）。
// 返回 { healthy, detail }。打不开 / integrity_check 非 ok 一律算坏。
function sqliteHealthy(livePath) {
  try {
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(livePath, { readOnly: true })
    try {
      const bad = db.prepare('PRAGMA integrity_check').all().filter((r) => r.integrity_check !== 'ok')
      return bad.length ? { healthy: false, detail: bad[0].integrity_check } : { healthy: true, detail: 'ok' }
    } finally { try { db.close() } catch {} }
  } catch (e) {
    return { healthy: false, detail: String((e && e.message) || e).slice(0, 160) }
  }
}

// buffer 版（校验影子仓副本本身是否健康——11-03 教训：坏库也能进影子仓）
function sqliteHealthyBuf(buf) {
  const fsx = require('node:fs')
  const tmp = join(dshHome(), 'dsh-sync', `heal-tmp-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`)
  try {
    fsx.writeFileSync(tmp, buf)
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(tmp, { readOnly: true })
    try {
      const bad = db.prepare('PRAGMA integrity_check').all().filter((r) => r.integrity_check !== 'ok')
      return bad.length ? { healthy: false, detail: bad[0].integrity_check } : { healthy: true, detail: 'ok' }
    } finally { try { db.close() } catch {} }
  } catch (e) {
    return { healthy: false, detail: String((e && e.message) || e).slice(0, 160) }
  } finally { try { fsx.rmSync(tmp, { force: true }) } catch {} }
}

/* ── 2026-11-03 启动自愈：本机 sqlite 坏 + 影子仓基线健康 → 同步换好库 ──
   挂 apply 早期同步执行（session-kit 尚未开库、WAL 空窗，唯一安全覆盖窗口）。
   数据源=本地影子仓 repo（上次同步基线），不依赖网络，毫秒级。
   三重防护：坏库三件套先备份 rescue/ → 影子仓副本先过健康校验 → 覆盖后清残留。
   任何异常吞掉，绝不阻塞插件启动。 */
function selfHealSqlitesOnBoot(cfg, roots, io) {
  const targets = []
  try {
    if (cfg.syncMemory) targets.push({ live: roots.sessionKitMemory, shadowDir: 'memory', name: 'memory.sqlite' })
    if (cfg.syncKnowledge) targets.push({ live: roots.knowledge, shadowDir: 'knowledge', name: 'knowledge.sqlite' })
  } catch { return }
  const fsx = require('node:fs')
  for (const t of targets) {
    try {
      let h = null
      try { h = sqliteHealthy(t.live) } catch {}
      if (h && h.healthy) continue
      // 影子仓副本候选：merge 形态 <dir>/<name>；standalone 形态 backup/<instanceId>/<dir>/<name>
      const candidates = [join(io.repoDir, t.shadowDir, t.name)]
      try {
        const bakRoot = join(io.repoDir, 'backup')
        for (const inst of fsx.readdirSync(bakRoot)) candidates.push(join(bakRoot, inst, t.shadowDir, t.name))
      } catch {}
      let shadowBuf = null, usedPath = null
      for (const c of candidates) {
        try { const b = fsx.readFileSync(c); if (b && b.length) { shadowBuf = b; usedPath = c; break } } catch {}
      }
      if (!shadowBuf) {
        try { io.logger?.warn?.(`[dsh-sync] 启动自愈: ${t.name} 本机损坏（${(h && h.detail) || '?'}），影子仓无副本，保留现场未动`) } catch {}
        continue
      }
      const sh = sqliteHealthyBuf(shadowBuf)
      if (!sh.healthy) {
        try { io.logger?.warn?.(`[dsh-sync] 启动自愈: ${t.name} 本机损坏，影子仓副本也不健康（${sh.detail}），保留现场未动`) } catch {}
        continue
      }
      let rescueDir = null
      try {
        rescueDir = join(io.syncDir, 'rescue', new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19))
        fsx.mkdirSync(rescueDir, { recursive: true })
        for (const ext of ['', '-wal', '-shm']) {
          try { const b = fsx.readFileSync(t.live + ext); if (b && b.length) fsx.writeFileSync(join(rescueDir, t.name + ext), b) } catch {}
        }
      } catch {}
      for (const ext of ['-wal', '-shm']) { try { fsx.rmSync(t.live + ext, { force: true }) } catch {} }
      const tmpLive = t.live + '.healing'
      fsx.writeFileSync(tmpLive, shadowBuf)
      fsx.renameSync(tmpLive, t.live)
      try { io.logger?.warn?.(`[dsh-sync] 启动自愈: ${t.name} 本机损坏（${(h && h.detail) || '?'}），已用影子仓健康副本换上（${usedPath}），坏库备份在 ${rescueDir || 'rescue/'}`) } catch {}
    } catch { /* 单目标失败不影响另一个 */ }
  }
}

/* ── 2026-11-03 云端体积巡检：push 回显超限警告 → 自动删仓重建（GitCode 专属）──
   auto-squash 砍 git 历史但 GitCode 配额按服务端物理体积算，orphan 旧对象不释放
   （10-25 与 11-03 凌晨两次 1GiB 超限验证：唯一解=删仓重建）。API 无体积字段，
   唯一可靠信号=push 回显的 exceeds limit 警告（超限必出现，出现时常还放行）。
   重建四步：bundle 保险 → DELETE 旧仓 → POST 重建私有仓 → push 原基线。
   commit sha 不变 ⇒ state.lastSyncedCommit 天然有效，其他端无感知。
   任何一步失败只记警告：下轮上传警告再现时自动重试（幂等）。 */
/* [2026-11-10] 横幅正则放宽：GitCode 实际文案可能是 "exceeds the limit"（带 the）、"GB"（不带 i），
   旧式 /exceeds limit|[MG]iB/ 两种都漏。只用于自愈触发判定，放宽无误伤面。 */
const REBUILD_WARNING_RE = /exceeds\s+(?:the\s+)?limit|size\s*\(\d+(?:\.\d+)?\s*[MG]i?B/i
/* [2026-11-10 手动删仓重建] 强制执行服务端瘦身：①优先 Compact（官方若开放：服务端原地 GC，零重传）
   → ②删仓重建 + 重推基线（GitCode 服务端 orphan 不释放配额，删仓重建是唯一彻底解）。
   与 rebuildCloudRepoIfBloated 的区别：不做横幅正则门禁（那是自动阶梯的触发条件，调用方负责）。
   返回 { ok, mode:'compact'|'rebuild'|null, detail }——设置页手动按钮与自动阶梯共用主体。 */
async function forceRebuildCloudRepo(eff, repoDir, state, logger, reason) {
  const tag = reason || '删仓重建'
  const warn = (m) => { try { logger?.warn?.('[dsh-sync] ' + tag + ': ' + m) } catch {} }
  try {
    const parsed = detectPlatform(eff.repoUrl)
    if (!parsed) return { ok: false, mode: null, detail: 'repoUrl 不受支持，删仓重建不可用（支持 gitcode.com / github.com / gitee.com 远端）' }
    if (!eff.token) return { ok: false, mode: null, detail: '未配置令牌，无法操作云端仓库' }
    try {
      // [2026-11-11 多平台] Compact 是 GitCode 官方服务端 GC 端点（GitHub/Gitee 无此 API），仅 gitcode 探测
      if (parsed.platform === 'gitcode') {
        const compact = await gitcodeRequest(eff.token, 'POST', `/repos/${parsed.owner}/${parsed.repo}/compact`)
        if (compact.ok) {
          warn('Compact API 可用，服务端 GC 已触发（零重传），下轮上传恢复正常速度')
          return { ok: true, mode: 'compact', detail: 'Compact API 可用，服务端 GC 已触发（零重传，未删仓）' }
        }
      } else {
        warn(`${parsed.label} 无 Compact API，直接走删仓重建`)
      }
    } catch { /* 探测失败继续走删仓重建（2026-11-03 实测 Compact 三端点 404） */ }
    let bundlePath = ''
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      bundlePath = join(dshHome(), 'dsh-sync', `repo-rebuild-backup-${stamp}.bundle`)
      await gitExec(eff.gitBinary, ['bundle', 'create', bundlePath, 'HEAD'], repoDir)
    } catch (e) { warn('bundle 保险失败（继续，影子仓本地即全量）: ' + String((e && e.message) || e)) }
    const del = await platformRequest(eff.token, parsed.platform, 'DELETE', `/repos/${parsed.owner}/${parsed.repo}`, undefined, { apiBase: parsed.apiBase })
    if (!del.ok && del.status !== 404) return { ok: false, mode: null, detail: `删除旧仓失败 HTTP ${del.status}${bundlePath ? `（bundle 保险已存 ${bundlePath}）` : ''}${parsed.platform === 'github' ? '（GitHub 删仓要求令牌带 delete_repo 权限，fine-grained 令牌需 Administration: write）' : ''}` }
    await new Promise((r) => setTimeout(r, 3000))
    const create = await platformRequest(eff.token, parsed.platform, 'POST', '/user/repos', { name: parsed.repo, private: true, description: 'dsh-sync repo (rebuilt after size limit)' }, { apiBase: parsed.apiBase })
    if (!create.ok) return { ok: false, mode: null, detail: `重建仓库失败 HTTP ${create.status}: ${String((create.json && create.json.message) || create.text || '').slice(0, 120)}` }
    const remote = authedUrl(eff.repoUrl, eff.token)
    /* [fix 2026-12-05] 删仓重建后的远端是全新空仓，而影子仓是 fetch --depth 1 的浅克隆：
       直接 push HEAD 会被服务端拒 "shallow update not allowed"，云端留下空仓、此后每次
       上传都失败（2026-12-05 事故：仓库被重建删空后连点三次上传全失败，用户侧表现为
       「上传不了」）。修法=浅仓库时先把当前完整树折成自包含根提交（无父）再推，推成功
       后本地 HEAD 一并切到该根——历史是派生物，工作树内容零变化，此后普通上传不再受限。 */
    const shallowFile = join(repoDir, '.git', 'shallow')
    const isShallow = await fsP.access(shallowFile).then(() => true).catch(() => false)
    if (isShallow) {
      const rootSha = String(await gitExec(eff.gitBinary, ['-c', 'user.name=dsh-sync', '-c', 'user.email=dsh-sync@local',
        'commit-tree', 'HEAD^{tree}', '-m', `rebuild baseline (self-contained root) ${new Date().toISOString()}`], repoDir)).trim()
      if (!/^[0-9a-f]{40}$/.test(rootSha)) throw new Error('自包含根提交构造失败: ' + rootSha.slice(0, 160))
      await gitExec(eff.gitBinary, ['push', remote, `${rootSha}:${eff.branch}`], repoDir)
      await gitExec(eff.gitBinary, ['reset', '--hard', rootSha], repoDir)
      warn('浅克隆已折为自包含根 ' + rootSha.slice(0, 8) + '，基线重推完成')
    } else {
      await gitExec(eff.gitBinary, ['push', remote, `HEAD:${eff.branch}`], repoDir)
    }
    /* [2026-11-16 9999.9.42] 重建=新基线，「距上次重建上传轮数」清零
       （compact 模式不算重建不清零；落盘由调用方 saveState：手动按钮 handler /
       runUpload 的计数递增段各有一次）。 */
    state.uploadsSinceSquash = 0
    warn('删仓重建完成，基线已重推（sha 不变，各端无感知）')
    return { ok: true, mode: 'rebuild', detail: '删仓重建完成，基线已重推（sha 不变，各端无感知）' }
  } catch (e) {
    return { ok: false, mode: null, detail: String((e && e.message) || e) }
  }
}

async function rebuildCloudRepoIfBloated(pushOut, eff, repoDir, state, logger) {
  try {
    const out = String(pushOut || '')
    if (!REBUILD_WARNING_RE.test(out)) return false
    // [2026-11-11 UI 总闸] 自动删仓重建开关（设置页「体积自愈」）：关闭后仅本地 gc 重试 + 报错留人工处置；
    // 设置页手动「删仓重建」按钮走 forceRebuildCloudRepo，不受此开关限制。
    if (eff.rebuildAutoEnabled === false) {
      try { logger?.warn?.('[dsh-sync] 体积巡检: 远端体积超限，但「自动删仓重建」已被关闭（设置页可开），跳过自动处理') } catch {}
      return false
    }
    const r = await forceRebuildCloudRepo(eff, repoDir, state, logger, '平台报告仓库物理体积超限（orphan 不释放配额）→ 自动处理')
    if (!r.ok) { try { logger?.warn?.('[dsh-sync] 体积巡检: ' + r.detail) } catch {} }
    return r.ok
  } catch (e) {
    try { logger?.warn?.('[dsh-sync] 体积巡检异常（忽略）: ' + String((e && e.message) || e)) } catch {}
    return false
  }
}

// ── 2026-11-03 会话分片（parts）增量上传 ─────────────────────────────────
// 会话 zst 是 append-only 帧序列（实测 156 会话跨 16h：无变化/纯追加占绝对多数，
// 重写仅抢救 normalize 所致）。影子仓按 part 链存储：part0000 基底 + partNNNN 追加段。
// 追加 72B 只产生 72B 的 git blob → 服务端垃圾从「每轮全文件」降 3-4 个数量级。
// part 文件写入后永不再改 → 云端真正「无历史版本」。本机/落地形态恒为单文件 zstd。
const SESSION_PART_PREFIX = 'session.v4.jsonl.zstd.part'
const SESSION_PART_MAX = 24
function partFileName(k) { return SESSION_PART_PREFIX + String(k).padStart(4, '0') }
async function listSessionParts(dir) {
  try {
    const ents = await fsP.readdir(dir)
    return ents.filter((x) => x.startsWith(SESSION_PART_PREFIX)).sort()
  } catch { return null }
}
async function concatSessionParts(dir, parts) {
  const bufs = []
  for (const p of parts) bufs.push(await fsP.readFile(join(dir, p)))
  return Buffer.concat(bufs)
}
async function readSessionBuf(dir, name) {
  if (name === '::parts::') {
    const parts = await listSessionParts(dir)
    if (parts && parts.length) return concatSessionParts(dir, parts)
    throw new Error('parts 目录为空: ' + dir)
  }
  return fsP.readFile(join(dir, name))
}

/* [2026-11-09 体积自愈] 读取本地仓库 pack 大小（MB，来自 git count-objects -v 的 size-pack，单位 KiB）。 */
async function dirSizePackMb(binary, repoDir) {
  try {
    const out = await gitExec(binary, ['count-objects', '-v'], repoDir)
    const m = /size-pack:\s*(\d+)/.exec(out)
    if (m) return Number(m[1]) / 1024
  } catch {}
  return 0
}

/* [2026-11-10 孤儿自愈] pack 对象画像：size-pack(MB) + 已打包对象数 + refs 可达对象数 → 孤儿占比。
   孤儿来源：auto-squash 在上传流程最后一步把旧历史整链孤儿化，之后无人巡检；
   HEAD reflog（reset/checkout 足迹）还会把孤儿钉在 pack 里——所以 gc 前必须先 expire reflog，
   否则 --prune=now 也删不掉（2026-11-10 实测：480MB pack 里 392MB 是这类孤儿，refs 口径占比 97%）。 */
const GC_ORPHAN_RATIO = 0.5      // 孤儿对象占比 ≥ 50% 视为积压
const GC_ORPHAN_MIN_PACK_MB = 64 // pack 太小不值得为孤儿 gc（防小仓每次上传空转）
async function packOrphanStats(binary, repoDir) {
  const out = await gitExec(binary, ['count-objects', '-v'], repoDir)
  const sizePackKb = Number((/size-pack:\s*(\d+)/.exec(out) || [])[1] || 0)
  const inPack = Number((/in-pack:\s*(\d+)/.exec(out) || [])[1] || 0)
  const looseCount = Number((/^count:\s*(\d+)/m.exec(out) || [])[1] || 0)
  let reachable = 0
  try {
    reachable = Number(String(await gitExec(binary, ['rev-list', '--objects', '--all', '--count'], repoDir)).trim()) || 0
  } catch { /* rev-list 失败按「无孤儿」处理（保守：不触发孤儿 gc，只走绝对体积阈值） */ reachable = inPack + looseCount }
  /* [2026-11-10 口径修正] rev-list 可达数含 loose 对象，而 in-pack 只算 pack——直接相减会把真
     孤儿（reflog 钉住的 squash 孤儿）被 loose 抵成 0（2026-11-10 下午真仓实测：463 in-pack /
     493 reachable 算出 0%，实际 pack 里藏 119 个孤儿、~45MB 死重）。修正：pack 可达 ≈ 可达总数
     − loose 数（松散对象刚写入通常可达），孤儿 = in-pack − pack可达。loose 孤儿不计入（不占
     pack，gc 时一并清，低估方向安全）。 */
  const packReachable = Math.max(0, reachable - looseCount)
  const orphans = Math.max(0, inPack - packReachable)
  return { mb: sizePackKb / 1024, inPack, reachable, looseCount, orphans, orphanRatio: inPack > 0 ? orphans / inPack : 0 }
}

/* [2026-11-10 孤儿自愈] 体积/孤儿双触发巡检：
   ① 绝对体积：pack ≥ repoGcThresholdMB（原 2026-11-09 行为，阈值型——但 squash 后 pack 几乎不再
      增长，实测卡在 480MB 永远够不着 500MB，孤儿积压只能靠本条②兜底）
   ② 孤儿占比：pack ≥ GC_ORPHAN_MIN_PACK_MB 且 refs 不可达对象 ≥ GC_ORPHAN_RATIO
      （可用 eff.gcOrphanMinPackMB 覆盖下限，供测试/小仓调参）
   gc 改用 --prune=now（zstd 会话 blob 已是压缩形态，--aggressive 重压无收益白烧 CPU），
   并在 gc 前先 expire reflog（孤儿被 reflog 钉死的根治，见 packOrphanStats 注释）。 */
async function gcIfBloated(binary, repoDir, eff, logger, opts = {}) {
  const phase = opts.phase ? `(${opts.phase})` : ''
  try {
    const st = await packOrphanStats(binary, repoDir)
    const threshold = Number(eff.repoGcThresholdMB) > 0 ? Number(eff.repoGcThresholdMB) : 500
    // [2026-11-11 UI 化] 双线均可配置：占比线 eff.gcOrphanRatio（默认 0.5）、体积下限 eff.gcOrphanMinPackMB（默认 64）
    const ratioLine = Number(eff.gcOrphanRatio) > 0 ? Number(eff.gcOrphanRatio) : GC_ORPHAN_RATIO
    const floor = Number(eff.gcOrphanMinPackMB) > 0 ? Number(eff.gcOrphanMinPackMB) : GC_ORPHAN_MIN_PACK_MB
    let reason = null
    if (st.mb >= threshold) reason = `pack ${st.mb.toFixed(0)}MB ≥ ${threshold}MB`
    else if (st.mb >= floor && st.orphanRatio >= ratioLine)
      reason = `pack ${st.mb.toFixed(0)}MB 孤儿占比 ${(st.orphanRatio * 100).toFixed(0)}% ≥ ${(ratioLine * 100).toFixed(0)}%（${st.orphans}/${st.inPack} 对象不可达）`
    if (reason) {
      logger?.warn?.(`[dsh-sync] 体积巡检${phase}: ${reason}，自动 git gc --prune=now…`)
      await gitExec(binary, ['reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all'], repoDir).catch(() => {})
      await gitExec(binary, ['gc', '--prune=now'], repoDir)
      let after = null
      try { after = await packOrphanStats(binary, repoDir) } catch {}
      const afterTxt = after ? `pack ${after.mb.toFixed(0)}MB / 孤儿占比 ${(after.orphanRatio * 100).toFixed(0)}%` : '?'
      logger?.info?.(`[dsh-sync] 体积巡检${phase}: gc 后 ${afterTxt}`)
    }
  } catch (e) {
    logger?.warn?.('[dsh-sync] 体积巡检异常（忽略）: ' + String((e && e.message) || e))
  }
}

/* [2026-11-09 体积自愈] 带自愈阶梯的推送：push 失败且匹配体积超限正则 → 本地 gc 重试 → rebuildCloudRepoIfBloated 重试 → 抛错。
   execGit 注入点供测试（默认 gitExec）。pushArgs: ['push', remote, refspec] 形式。 */
async function pushWithSelfHeal(binary, pushArgs, repoDir, eff, state, logger, execGit = gitExec) {
  // [2026-11-10 推送取证] 真实推送走 gitExecOut（stdout+stderr 合并），远端体积横幅才进得了
  // 自愈判定（成功带警告放行的场景 + 失败拒收场景都靠它）；注入 execGit 的测试环境维持原契约。
  const run = execGit === gitExec ? gitExecOut : execGit
  try {
    const out = await run(binary, pushArgs, repoDir)
    // [2026-11-10 孤儿自愈] 推送成功后补一次巡检：auto-squash 在上传流程末段 force push 才把旧历史
    // 孤儿化，而所有预推送巡检（runPush/runUpload 里的 gcIfBloated）全在 squash 之前——孤儿永远活在
    // 巡检盲区（11-10 复盘定案）。推送是所有调用方共同的终点，在这里兜底一次。
    // 注入 execGit 的测试环境跳过（fake git 没有 pack 统计可算）。
    if (execGit === gitExec) await gcIfBloated(binary, repoDir, eff, logger, { phase: '推送后' })
    return out
  } catch (firstErr) {
    const msg = String(firstErr && firstErr.message || '')
    /* [2026-11-27 自愈] 推送阶段的仓库损坏（对象/ref 坏、半截包）同样自动重建：
       影子仓是派生物，重建后重推一次即可，不该让用户去手工删 .git。 */
    if (REPO_CORRUPTION_RE.test(msg)) {
      logger?.warn?.('[dsh-sync] 推送失败且指向影子仓损坏，自动重建后重试: ' + msg.slice(0, 160))
      await recloneShadowRepo(binary, eff, repoDir, logger)
      return await run(binary, pushArgs, repoDir)
    }
    if (!REBUILD_WARNING_RE.test(msg)) throw firstErr
    logger?.warn?.('[dsh-sync] 推送被拒（体积超限），触发自愈阶梯: ' + msg.slice(0, 160))
    // ① 本地 gc 重试
    try {
      await gcIfBloated(binary, repoDir, eff, logger)
      return await run(binary, pushArgs, repoDir)
    } catch (e) {
      logger?.warn?.('[dsh-sync] gc 重试仍失败: ' + String((e && e.message) || e).slice(0, 160))
    }
    // ② rebuildCloudRepoIfBloated（compact → 删仓重建 + 基线重推）
    try {
      const healed = await rebuildCloudRepoIfBloated(msg, eff, repoDir, state, logger)
      if (healed) {
        logger?.info?.('[dsh-sync] 自愈重建完成，再次尝试推送')
        return await run(binary, pushArgs, repoDir)
      }
    } catch (e) {
      logger?.warn?.('[dsh-sync] rebuildCloudRepoIfBloated 异常: ' + String((e && e.message) || e).slice(0, 160))
    }
    throw firstErr
  }
}

/* [2026-11-09 体积自愈] 会话增量同步到影子仓（part 链感知）：
   - 云端无 parts 且有 .zstd → 兼容：读 .zstd 作为 baseFromSingle
   - 云端有 parts → 拼接为 merged
   - 内容相等 → 清理可能混入的 .zstd，返回 'skip'
   - 本地为 merged 严格前缀追加 → 写 delta part，返回 'append'
   - 否则（回退/不相关/part 链已满）→ 重置链：rm 云端目录，写 part0000=本地全量，返回 'reset'
   - sessionsParts=false → 旧单文件形态（白名单：zstd + session.lock），返回 'full'
   返回: 'skip' | 'append' | 'reset' | 'full' */
async function upsertSessionToShadowParts(liveDir, cloudDir, eff, logger) {
  const ZST = 'session.v4.jsonl.zstd'
  let st = null
  try { st = await fsP.stat(join(liveDir, ZST)) } catch {}
  if (!st || st.size < 1024) return 'skip'
  if (eff?.sessionsParts !== true) {
    await fsP.rm(cloudDir, { recursive: true, force: true }).catch(() => {})
    await fsP.mkdir(cloudDir, { recursive: true })
    await fsP.copyFile(join(liveDir, ZST), join(cloudDir, ZST))
    try { await fsP.copyFile(join(liveDir, 'session.lock'), join(cloudDir, 'session.lock')) } catch {}
    return 'full'
  }
  const lb = await fsP.readFile(join(liveDir, ZST))
  const partsInfo = await listSessionParts(cloudDir)
  let merged = null, baseFromSingle = false
  if (partsInfo && partsInfo.length) merged = await concatSessionParts(cloudDir, partsInfo)
  else { try { merged = await fsP.readFile(join(cloudDir, ZST)); baseFromSingle = true } catch {} }
  const forceReset = partsInfo && partsInfo.length >= SESSION_PART_MAX
  if (!forceReset && merged && merged.equals(lb)) {
    if (!baseFromSingle && partsInfo && partsInfo.length) { try { await fsP.unlink(join(cloudDir, ZST)) } catch {} }
    return 'skip'
  }
  if (!forceReset && merged && lb.length > merged.length && lb.subarray(0, merged.length).equals(merged)) {
    const nextIdx = baseFromSingle ? 1 : partsInfo.length
    if (baseFromSingle) { try { await fsP.rename(join(cloudDir, ZST), join(cloudDir, partFileName(0))) } catch {} }
    await fsP.writeFile(join(cloudDir, partFileName(nextIdx)), lb.subarray(merged.length))
    try { await fsP.unlink(join(cloudDir, ZST)) } catch {}
    return 'append'
  }
  await fsP.rm(cloudDir, { recursive: true, force: true }).catch(() => {})
  await fsP.mkdir(cloudDir, { recursive: true })
  await fsP.writeFile(join(cloudDir, partFileName(0)), lb)
  try { await fsP.copyFile(join(liveDir, 'session.lock'), join(cloudDir, 'session.lock')) } catch {}
  return 'reset'
}

/* [2026-11-09 runPull part 组装] 从指定 rev（FETCH_HEAD 或 lastSynced）读取会话目录的完整缓冲：
   优先拼接 part*；回退读 .zstd；均无则返回 null。 */
async function assembleSessionBufFromRev(binary, rev, dirRel, repoDir) {
  const parts = []
  try {
    const ls = await gitExec(binary, ['ls-tree', '-r', '--name-only', rev, '--', dirRel], repoDir)
    for (const line of ls.split(/\r?\n/)) {
      // 2026-11-30: ls-tree emits repository-relative paths, not basenames.
      const path = line.trim()
      const name = path.slice(dirRel.length + 1)
      if (path.startsWith(dirRel + '/') && /^session\.v4\.jsonl\.zstd\.part\d{4}$/.test(name)) parts.push(name)
    }
  } catch {}
  if (parts.length) {
    parts.sort()
    const bufs = []
    for (const p of parts) {
      try { bufs.push(await gitShowBuf(binary, `${rev}:${dirRel}/${p}`, repoDir)) } catch { return null }
    }
    return Buffer.concat(bufs)
  }
  try {
    return await gitShowBuf(binary, `${rev}:${dirRel}/session.v4.jsonl.zstd`, repoDir)
  } catch { return null }
}

/* ── 覆盖镜像（2026-11-05，9999.9.26）──────────────────────────────────
   用户钦定终态（原话）：「我的插件只有上传和下载两种，都是覆盖逻辑！原作者的
   merge 逻辑早就应该废弃！同步的时候，本地有而云端没有的会话该删掉，反之亦然！
   不同工作区的除外！」「不管啥内容新不新，机械覆盖」。
   · 上传 = 本地为准：镜像后影子仓 ws/<工作区>/ 里本机没有的会话目录 → 直接删。
   · 下载 = 云端为准：同工作区本机有云端无 → 删本机（pruneLocalOnlySessions）；
     云端有的无条件落地覆盖本机（不比内容新旧）。
   · 不同工作区除外：本机没有的工作区整个不碰（10-14 规格延续）。
   9.25 的墓碑（sessions/.deleted.json）与本版初稿的基线（session-manifest）/
   吸收对齐全部退役：纯集合镜像下，删除传导 = 上传删云端多余、下载删本机多余，
   不需要任何「删除记忆」。 */
/* [9999.9.26 上传侧] 镜像后的纯集合差删除：影子仓 ws/<key>/ 中本机 live 没有的
   会话目录 → rm。无基线、无墓碑、无时间判断；工作区不在 workspace.json 的整个
   跳过（删工作区 ≠ 删会话）。 */
async function pruneCloudExtras(repoDir, eff, logger) {
  const out = { pruned: 0, prunedIds: [] }
  if (!eff || !eff.syncSessions || eff.sessionsDeleteSync === false) return out
  if (eff.sessionsStrategy === 'standalone') return out   // 各机独立备份，无共享可删
  try {
    const wsMap = await loadWorkspaceMap()
    const liveRoot = join(dshHome(), 'sessions')
    for (const m of wsMap) {
      const cloudWsDir = join(repoDir, 'sessions', 'ws', m.folderKey)
      let ents = []
      try { ents = await fsP.readdir(cloudWsDir, { withFileTypes: true }) } catch { continue }
      /* 工作区在册 = 本机有这个工作区：live 目录读不到（还没建）就当空集合，
         云端该工作区的会话按机械镜像全删。readdir 抛错也按空集处理（rm 自带 force）。 */
      let liveEnts = []
      try { liveEnts = await fsP.readdir(join(liveRoot, m.dirName), { withFileTypes: true }) } catch { liveEnts = [] }
      const liveIds = new Set(liveEnts.filter((e) => e.isDirectory() && e.name.startsWith('session-')).map((e) => e.name))
      for (const e of ents) {
        if (!e.isDirectory() || !e.name.startsWith('session-')) continue
        if (liveIds.has(e.name)) continue
        await fsP.rm(join(cloudWsDir, e.name), { recursive: true, force: true }).catch(() => {})
        out.pruned++
        out.prunedIds.push(e.name)
      }
    }
    if (out.pruned > 0) {
      try { logger?.info?.(`[dsh-sync] 覆盖(上传): 本地为准，删云端多余 ${out.pruned} 个会话: ${out.prunedIds.join(', ')}`) } catch {}
    }
  } catch (e) {
    try { (logger || console)?.warn?.('[dsh-sync] 覆盖(上传)失败: ' + String((e && e.stack) || e)) } catch {}
  }
  return out
}

/* [9999.9.26 覆盖·下载侧] 下载 = 云端为准（纯机械镜像）：wsGroups = 下载阶段一/二
   收集的「本机有同名工作区 && 云端有该工作区目录」的映射；对其中「本机有 && 云端
   已无」的会话直接删本机份——不判断是不是本机新建、不比较内容新旧（用户钦定：
   「本机新建没同步过的会话下载肯定删阿，不然我TM覆盖啥子」「不管啥内容新不新，
   机械覆盖」）。工作区级保护照旧：云端没有该工作区目录的工作区根本不进 wsGroups
   （一个字节不碰，10-14 规格延续）。 */
/* ── [9999.9.9 防再犯·11-22 下载冲会话事故] 下载落地守卫：宿主内存是最新权威 ─────────
 * 事故：11-22 15:59 下载把本机领先云端的会话回滚成云端旧版（机械覆盖无条件落地），
 * 宿主内存还按原 seq 续写 → 磁盘 seq 断口（ab53ba6e 缺 286-567 等 3 个会话），
 * 本机独有会话 b8f283bb 被 prune 整删。根因：下载版本比对的参照物错了——磁盘文件
 * 可能断口/陈旧，宿主内存 cursor 才是本会话最新进度。
 * 本函数返回宿主内存版的 lines（优先）或磁盘版（未加载）；调用方：
 * 宿主/磁盘最新 seq > 云端 seq → 落地会丢事件 → 返回 guarded 拒绝，绝不覆盖。 */
async function readLiveSessionLines(ctx, sessionId, localZstPath, sessionsJsonl) {
  // ① 宿主内存（最新权威，含未落盘尾巴）
  try {
    if (ctx && typeof ctx.inject === 'function') {
      let memLines = null
      await ctx.inject(['sessions'], async (svcs) => {
        try {
          const s = svcs?.sessions?.get(sessionId)
          if (s && typeof s.snapshotEvents === 'function') {
            const evs = s.snapshotEvents()
            if (Array.isArray(evs) && evs.length) memLines = evs.map(e => JSON.stringify(e))
          }
        } catch {}
      })
      if (memLines) return { lines: memLines, source: 'host-memory' }
    }
  } catch {}
  // ② 磁盘（可能断口/陈旧，但比没有强）
  try {
    if (sessionsJsonl) return { lines: sessionsJsonl.sessionZstdLines(localZstPath), source: 'disk' }
  } catch {}
  return { lines: [], source: 'none' }
}

async function pruneLocalOnlySessions(repoDir, wsGroups, { eff, logger, ctx, state, force = false }) {
  const out = { pruned: 0, prunedIds: [], guarded: [] }
  if (!eff || eff.sessionsDeleteSync === false || eff.sessionsStrategy === 'standalone') return out
  /* [9999.9.9 防再犯] 白名单制：只删「上次上传时确实在云端」的会话。
     旧逻辑「本机有云端无→删」把从未上传过的本地新会话当冗余杀掉（11-22 b8f283bb）。
     现在：lastCloudSessions 是上次上传时云端实际包含的会话全集，不在名单里=本机
     从未上传过（新会话）或上传后云端才删（别端删除传导）——后者仍该删，但前者
     必须活。判定：在 lastCloudSessions 且现在云端无 = 云端确实删了它，可以删本机；
     不在 lastCloudSessions = 从未上传过，跳过不删，等下次上传把它推上去。 */
  const lastCloud = (state && state.lastCloudSessions && typeof state.lastCloudSessions === 'object') ? state.lastCloudSessions : null
  try {
    const keyByPath = new Map((await loadWorkspaceMap()).map((m) => [m.path, m.folderKey]))
    for (const grp of (wsGroups instanceof Map ? wsGroups.values() : [])) {
      const fk = keyByPath.get(grp.targetWs.path)
      if (!fk) continue
      /* 云端真相直接重读影子仓（=FETCH_HEAD 工作树），不用阶段一的 copies——
         收集链任何缺漏都不该演变成误删（宁可少删）。 */
      const cloudSet = new Set()
      try {
        for (const e of await fsP.readdir(join(repoDir, 'sessions', 'ws', fk), { withFileTypes: true })) {
          if (e.isDirectory() && e.name.startsWith('session-')) cloudSet.add(e.name)
        }
      } catch {}
      /* grp 上没有 targetWsDir（那是下载 handler 阶段二的局部变量），按 targetDirName 重算 */
      const wsDir = grp.targetWsDir || join(dshHome(), 'sessions', grp.targetDirName)
      let localEnts = []
      try { localEnts = await fsP.readdir(wsDir, { withFileTypes: true }) } catch {}
      for (const le of localEnts) {
        if (!le.isDirectory() || !le.name.startsWith('session-')) continue
        if (cloudSet.has(le.name)) continue          // 云端还有 → 已按镜像落地
        // 2026-11-30: force must not turn a locally excised session into a deletion.
        if (await readGuard(dshHome(), le.name)) {
          out.guarded.push(le.name + '(删轮保护,保留)')
          continue
        }
        // 白名单守卫：从未上传过的本地会话不删
        if (!force && lastCloud && !lastCloud[le.name]) {
          out.guarded.push(le.name + '(本机独有/未上传,保留)')
          continue
        }
        // 二次确认：宿主内存里它是活的且有内容 → 也保留（防断口态误删活跃会话）
        try {
          if (!force) {
            const live = await readLiveSessionLines(ctx, le.name, join(wsDir, le.name, 'session.v4.jsonl.zstd'), null)
            if (live.source === 'host-memory' && live.lines.length > 0) {
              out.guarded.push(le.name + '(宿主内存活跃,保留)')
              continue
            }
          }
        } catch {}
        await fsP.rm(join(wsDir, le.name), { recursive: true, force: true }).catch(() => {})
        try { await fsP.rm(join(dshHome(), 'storages', 'session_projcache', 'sessions', le.name + '.json'), { force: true }).catch(() => {}) } catch {}
        out.pruned++
        out.prunedIds.push(le.name)
      }
    }
    if (out.pruned > 0) {
      try { logger?.info?.('[dsh-sync] 覆盖(下载): 云端为准，删本机多余 ' + out.pruned + ' 个会话: ' + out.prunedIds.join(', ')) } catch {}
    }
    if (out.guarded.length > 0) {
      try { logger?.info?.('[dsh-sync] prune 白名单守卫: 保留 ' + out.guarded.length + ' 个（' + out.guarded.slice(0, 3).join('; ') + (out.guarded.length > 3 ? '…' : '') + '）') } catch {}
    }
  } catch (e) {
    try { (logger || console)?.warn?.('[dsh-sync] 覆盖(下载)失败: ' + String((e && e.stack) || e)) } catch {}
  }
  return out
}

function sessionMaxTimeBuf(buf) {
  const zlib2 = require('node:zlib')
  try {
    const positions = []
    for (let k = 0; k <= buf.length - 4; k++) {
      if (buf[k] === 0x28 && buf[k+1] === 0xB5 && buf[k+2] === 0x2F && buf[k+3] === 0xFD) positions.push(k)
    }
    positions.push(buf.length)
    let mx = 0
    for (let i = 0; i < positions.length - 1; i++) {
      let text = ''
      try { text = zlib2.zstdDecompressSync(buf.subarray(positions[i], positions[i + 1])).toString('utf8') } catch { continue }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        try { const ev = JSON.parse(line); if (typeof ev.time === 'number' && ev.time > mx) mx = ev.time } catch {}
      }
    }
    return mx
  } catch { return 0 }
}

async function normalizeDownloadedSessions(home, logger) {
  const zlib = require('node:zlib')
  const sessionsRoot = join(home, 'sessions')
  const wsByFolder = new Map()
  const authDirs = new Set()
  try {
    const doc = JSON.parse(await fsP.readFile(join(home, 'storages', 'workspace.json'), 'utf8'))
    for (const w of Object.values(doc?.tables?.workspaces ?? {})) {
      if (!w?.path) continue
      authDirs.add(encodeWorkspaceDir(w.path))
      const folder = String(w.path).replace(/[\\/]+$/, '').split(/[\\/]/).pop()
      wsByFolder.set(folder, w.path)
    }
  } catch { return { normalized: 0, deduped: 0 } }
  let wsNames = []
  try { wsNames = (await fsP.readdir(sessionsRoot, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name) } catch { return { normalized: 0, deduped: 0 } }
  let normalized = 0, deduped = 0
  let backupRoot = null
  const bk = async () => { if (!backupRoot) { backupRoot = join(home, 'sessions-dedupe-backup-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)); await fsP.mkdir(backupRoot, { recursive: true }) } return backupRoot }
  const hasAuthCopy = async (id) => {
    for (const d of authDirs) { try { await fsP.access(join(sessionsRoot, d, id, 'session.v4.jsonl.zstd')); return d } catch {} }
    return null
  }
  for (const ws of wsNames) {
    if (authDirs.has(ws)) continue   // 本机权威目录不动
    if (ws === '--quarantine--') continue   // 完整性门隔离区永不再晋升（病样本只进不出）
    let sess = []
    try { sess = (await fsP.readdir(join(sessionsRoot, ws), { withFileTypes: true })).filter((d) => d.isDirectory()) } catch { continue }
    for (const s of sess) {
      const srcFile = join(sessionsRoot, ws, s.name, 'session.v4.jsonl.zstd')
      let buf = null, frameEnd = 0, header = null
      try {
        buf = await fsP.readFile(srcFile)
        const idx = scanZstdFrames(buf)
        if (idx.length < 2) continue
        frameEnd = idx[1]
        header = JSON.parse(zlib.zstdDecompressSync(buf.subarray(0, frameEnd)).toString('utf8'))
      } catch { continue }
      // 本机权威目录已有同 id → 本机那份 cwd 已正确，外来副本入备份
      const existing = await hasAuthCopy(s.name)
      if (existing) {
        try { await fsP.rename(join(sessionsRoot, ws, s.name), join(await bk(), ws + '__' + s.name)); deduped++ } catch {}
        continue
      }
      // 2026-11-30: an old lineage may already contain a pre-excision copy.
      const excision = await checkCandidate(await readGuard(home, s.name), () => buf, 'zstd')
      if (excision) { reportExcisionSkip(logger, s.name, excision); continue }
      // 手机独有 → 归一化：cwd 改本机路径、搬进本机目录
      const folder = String(header?.cwd ?? '').replace(/[\\/]+$/, '').split(/[\\/]/).pop()
      const localPath = wsByFolder.get(folder)
      if (!localPath) continue   // 无对应本地 workspace，跳过
      header.cwd = localPath
      const newHeader = zlib.zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n', 'utf8'), { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } })
      const newBuf = Buffer.concat([newHeader, buf.subarray(frameEnd)])
      const destDir = join(sessionsRoot, encodeWorkspaceDir(localPath), s.name)
      // 晋升前同样过门：外来会话改写 cwd 后就是权威文件，坏字节在这里落会直接顶掉本机真身
      if (!await gateSessionPayload(join(destDir, 'session.v4.jsonl.zstd'), newBuf)) {
        try { await fsP.rename(join(sessionsRoot, ws, s.name), join(await bk(), ws + '__' + s.name + '.bad')) } catch {}
        continue
      }
      try {
        await fsP.mkdir(destDir, { recursive: true })
        await fsP.writeFile(join(destDir, 'session.v4.jsonl.zstd'), newBuf)
        await fsP.rename(join(sessionsRoot, ws, s.name), join(await bk(), ws + '__' + s.name + '.moved'))
        normalized++
      } catch { /* 失败跳过 */ }
    }
    try { if ((await fsP.readdir(join(sessionsRoot, ws))).length === 0) await fsP.rename(join(sessionsRoot, ws), join(await bk(), 'EMPTY__' + ws)) } catch {}
  }
  return { normalized, deduped }
}

// ── 上传侧云端收敛（2026-10-20 根治并存）──────────────────────────────────
// 病根：云端 sessions/ 下按机器路径编码存目录（--root-* 手机系 / --C-Users-* 电脑系），
// 每台机器只写自己的 lineage，下载侧 normalize 只救本地、云端从不收敛 →
// 两套目录长期并存，同 ID 会话在云端各有一份，账目越滚越乱。
// 根治：每次上传时把云端「非本机 lineage」的目录就地归一——
//   ① 解会话头帧取 cwd，按文件夹名映射到本机权威工作区；
//   ② 映射上的目录：同 ID 已在本机/云端 canonical → 删冗余；本机缺此 ID →
//      救回本机权威目录（改写 cwd + 过完整性门，不改云端字节）并写进云端 canonical；
//   ③ 映射不上的（如「手机专用」在电脑上无对应工作区）整目录保留，绝不删；
//   ④ 目录里所有会话都处置完后，空的异 lineage 目录整个移除。
// 前提：调用点在本机目录镜像（rm+重灌）**之后**，ws/ canonical 已含本机真源。
// [2026-11-04 canonical 判定修正（9999.9.23）] 11-02 起 canonical = sessions/ws/<工作区名编码>，
// 上传镜像只写 ws/、不再写路径派生目录；但本函数仍用 authDirs（路径派生名）判
// 「本机 lineage 跳过」——本机自己的旧形态目录（--C-...-work-Evelyn--，3e4b2f31
// 化石实锤）于是每次上传都被跳过，永远清不掉，并存复活的根源。
// 修正：ws/ 前缀 = canonical（镜像刚写过）跳过；其余目录一律进收敛，
// 不再区分是不是本机自己的旧名。
async function convergeCloudSessions(home, repoDir, logger) {
  const zlib = require('node:zlib')
  const shadowSess = join(repoDir, 'sessions')
  const liveSess = join(home, 'sessions')
  const wsByFolder = new Map()
  try {
    const doc = JSON.parse(await fsP.readFile(join(home, 'storages', 'workspace.json'), 'utf8'))
    for (const w of Object.values(doc?.tables?.workspaces ?? {})) {
      if (!w?.path) continue
      const folder = String(w.path).replace(/[\\/]+$/, '').split(/[\\/]/).pop()
      wsByFolder.set(folder, w.path)
    }
  } catch { return { converged: 0, rescued: 0, kept: 0 } }
  let cloudDirs = []
  try { cloudDirs = (await fsP.readdir(shadowSess, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name) } catch { return { converged: 0, rescued: 0, kept: 0 } }
  const localIds = new Set()
  try {
    for (const ws of (await fsP.readdir(liveSess, { withFileTypes: true })).filter((d) => d.isDirectory())) {
      try { for (const s of await fsP.readdir(join(liveSess, ws.name), { withFileTypes: true })) if (s.isDirectory()) localIds.add(s.name) } catch {}
    }
  } catch {}
  let converged = 0, rescued = 0, kept = 0
  for (const cloudDir of cloudDirs) {
    /* [9999.9.23] canonical（ws/<key>，镜像刚写过）跳过；旧形态目录一律进收敛，
       包括本机自己的路径派生旧名——authDirs 判定已随化石事故废除。 */
    if (cloudDir === 'ws' || cloudDir.startsWith('ws' + sep) || cloudDir.startsWith('ws/')) continue
    if (cloudDir === '--quarantine--') continue   // 隔离区永不处理
    let sess = []
    try { sess = (await fsP.readdir(join(shadowSess, cloudDir), { withFileTypes: true })).filter((d) => d.isDirectory()) } catch { continue }
    let dirEmpty = true
    for (const s of sess) {
      const srcFile = join(shadowSess, cloudDir, s.name, 'session.v4.jsonl.zstd')
      let buf = null, frameEnd = 0, header = null
      try {
        buf = await fsP.readFile(srcFile)
        const idx = scanZstdFrames(buf)
        if (idx.length < 2) { dirEmpty = false; kept++; continue }   // 结构不明，留证据
        frameEnd = idx[1]
        header = JSON.parse(zlib.zstdDecompressSync(buf.subarray(0, frameEnd)).toString('utf8'))
      } catch { dirEmpty = false; kept++; continue }
      const folder = String(header?.cwd ?? '').replace(/[\\/]+$/, '').split(/[\\/]/).pop()
      const localPath = wsByFolder.get(folder)
      if (!localPath) { dirEmpty = false; kept++; continue }   // 映射不上（如手机专用）→ 保留
      // 2026-11-30: this upload-side rescue also lands remote bytes locally.
      // Do not promote or discard a lineage just because this device excised it.
      const excision = await checkCandidate(await readGuard(home, s.name), () => buf, 'zstd')
      if (excision) { reportExcisionSkip(logger, s.name, excision); dirEmpty = false; kept++; continue }
      const canonicalDir = join('ws', encodeName(folder))
      // ②a [2026-11-02 新者赢] 异 lineage 副本不一定是冗余——它可能比本机新（另一台
      //    机器刚聊完推上来的）。比最大事件时间：本机新/并列 → 删冗余（原语义）；
      //    云端新 → 覆盖本机权威 + 写 ws/ canonical。「后来居上」的正确形态：
      //    谁的内容新谁算后来，而不是谁后点上传谁赢。
      if (localIds.has(s.name)) {
        const authFile = join(liveSess, encodeWorkspaceDir(localPath), s.name, 'session.v4.jsonl.zstd')
        const localMx = await sessionMaxEventTimeBuf(await fsP.readFile(authFile).catch(() => Buffer.alloc(0)))
        const cloudMx = sessionMaxEventTimeBuf(buf)
        if (cloudMx > localMx) {
          header.cwd = localPath
          const nh2 = zlib.zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n', 'utf8'), { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } })
          const nb2 = Buffer.concat([nh2, buf.subarray(frameEnd)])
          if (await gateSessionPayload(authFile, nb2, logger)) {
            try {
              await fsP.mkdir(join(authFile, '..'), { recursive: true })
              await fsP.writeFile(authFile, nb2)
              const cd2 = join(shadowSess, canonicalDir, s.name)
              await fsP.mkdir(cd2, { recursive: true })
              await fsP.writeFile(join(cd2, 'session.v4.jsonl.zstd'), nb2)
              rescued++
            } catch { dirEmpty = false }
          } else { dirEmpty = false; kept++ }
        } else {
          try { await fsP.rm(join(shadowSess, cloudDir, s.name), { recursive: true, force: true }); converged++ } catch { dirEmpty = false }
        }
        continue
      }
      // ②b 本机缺此 ID → 救回本机权威目录（cwd 改写 + 完整性门），再写云端 canonical。
      //    救回的是会话内容本身，云端异 lineage 字节原样保留至救回成功后才删。
      //    [9999.9.26] 墓碑例外已随墓碑机制退役（机械镜像下无「删除名单」）。
      header.cwd = localPath
      const newHeader = zlib.zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n', 'utf8'), { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } })
      const newBuf = Buffer.concat([newHeader, buf.subarray(frameEnd)])
      const destDir = join(liveSess, encodeWorkspaceDir(localPath), s.name)
      if (!await gateSessionPayload(join(destDir, 'session.v4.jsonl.zstd'), newBuf, logger)) {
        dirEmpty = false; kept++; continue          // 完整性不过：不动本机，云端副本保留
      }
      try {
        await fsP.mkdir(destDir, { recursive: true })
        await fsP.writeFile(join(destDir, 'session.v4.jsonl.zstd'), newBuf)
        localIds.add(s.name)
        // 同步写进云端 canonical（本机目录刚镜像过，此刻 canonical 里还没有它）
        const cloudDest = join(shadowSess, canonicalDir, s.name)
        await fsP.mkdir(cloudDest, { recursive: true })
        await fsP.writeFile(join(cloudDest, 'session.v4.jsonl.zstd'), newBuf)
        await fsP.rm(join(shadowSess, cloudDir, s.name), { recursive: true, force: true })
        rescued++
      } catch (e) {
        dirEmpty = false
        try { if (logger && typeof logger.warn === 'function') logger.warn('[dsh-sync] converge: 救回 ' + s.name + ' 失败: ' + String((e && e.message) || e)) } catch {}
      }
    }
    // ④ 空了的异 lineage 目录整个移除
    try {
      const rest = await fsP.readdir(join(shadowSess, cloudDir))
      if (rest.length === 0) await fsP.rm(join(shadowSess, cloudDir), { recursive: true, force: true })
    } catch {}
  }
  return { converged, rescued, kept }
}

async function runPush(binary, eff, { repoDir, instanceId, state, logger, roots, preserve }) {
  await clearStaleGitLock(repoDir)   // 上次中断的 index.lock 会让 git add 报"手动删除"
  const remote = await ensureShadowRepo(binary, eff, repoDir)
  const spec = syncSpec(eff, roots, instanceId)
  // 首次接入判定必须在任何基线推进之前读
  const firstJoin = !state.lastSyncedCommit
  let settingsPreserved = false

  // 1. fetch origin/main → FETCH_HEAD (canonical baseline)
  try { await gitFetchWithHeal(binary, ['fetch', remote, eff.branch], repoDir, eff, logger) } catch (e) {
    // first-ever push to an empty remote: no main yet, skip fetch
    if (!/could ?n[o']?t find|doesn't exist|no such|unborn|empty/i.test(String(e && e.message))) throw e
  }

  // 2. branch off FETCH_HEAD (or HEAD if remote was empty), reset shadow to it
  const hasRemote = (await gitExec(binary, ['rev-parse', '--verify', 'FETCH_HEAD'], repoDir).then(() => true).catch(() => false))
  const baseRef = hasRemote ? 'FETCH_HEAD' : 'HEAD'
  const branch = `sync/${instanceId}/${Date.now()}`
  // detach onto base so the working tree reflects the canonical baseline
  await gitExec(binary, ['checkout', '--detach', baseRef], repoDir).catch(() => {})
  // 3. overlay live snapshot onto the baseline: shadow now = baseline + local deltas
  // remote（覆盖·远端为准）组本地是只读镜像：不推送本机版本
  await mirrorLiveToShadow(spec.filter(g => g.strategy !== 'remote'), repoDir, eff)
  assertUniqueCloudOwners(await localOwners(join(dshHome(), 'sessions')))
  // 3.1 [2026-11-05 覆盖·9999.9.26] 上传 = 本地为准（纯机械镜像，无任何判断）：
  //     影子仓 ws/<工作区>/ 里本机 live 没有的会话目录 → 直接删（随本次 push 生效）。
  //     9.25 的墓碑/基线/9.26 初版的吸收对齐全部退役：用户钦定「不管啥内容新不新，
  //     机械覆盖」——本机没有 = 不要了，云端也删。
  let pruneUp = { pruned: 0 }
  if (eff.syncSessions && eff.sessionsDeleteSync !== false && eff.sessionsStrategy !== 'standalone') {
    try { pruneUp = await pruneCloudExtras(repoDir, eff, logger) }
    catch (e) { try { logger?.warn?.('dsh-sync: 覆盖(上传): ' + String((e && e.message) || e)) } catch {} }
  }
  // 3.2 云端收敛（2026-10-20）：sessions 共享组镜像后，把云端异 lineage 目录就地
  // 归一（冗余删、缺失救回本机并写 canonical、映射不上保留），根治两套目录并存。
  let convergeR = { converged: 0, rescued: 0, kept: 0 }
  if (eff.syncSessions && eff.sessionsStrategy !== 'standalone') {
    try { convergeR = await convergeCloudSessions(dshHome(), repoDir, logger) }
    catch (e) { try { logger?.warn?.('dsh-sync: converge: ' + String((e && e.message) || e)) } catch {} }
  }

  if (firstJoin && hasRemote) {
    // 首次接入 = 并集加入。全量快照覆盖会把"远端有、本机没有"的文件当作本地删除
    // 推出去（实测新机首推从 main 删掉另一台机器 1.3 万个文件）。没有共同基线时
    // 无法区分"本地删过"和"本地从来没有"，一律按后者处理：恢复远端独有文件。
    // 自己的 backup/<instanceId>/ 前缀除外——备份就该镜像当前 live，陈旧备份不回魂。
    const ownBackupPrefix = `backup/${instanceId}/`
    let deletedRaw = ''
    try { deletedRaw = await gitExec(binary, ['diff', '--name-only', '--diff-filter=D', 'FETCH_HEAD'], repoDir) } catch {}
    for (const p of deletedRaw.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
      if (p.startsWith(ownBackupPrefix)) continue
      // 覆盖模式（默认）：共享组里「远端有、本机没有」的文件就是本机删过，
      // 该随镜像一起删掉——否则坏数据永远留在云端、每次下载都复活。
      // 只保护别的实例的 backup/ 备份（那才是真正的每机私有数据）。
      if (eff.uploadOverwrite !== false && !p.startsWith('backup/')) continue
      await gitExec(binary, ['checkout', 'FETCH_HEAD', '--', p], repoDir).catch(() => {})
    }
    // settings.yaml 带各机凭证与模型配置：首次接入若与本机不同，整文件覆盖会在下次
    // pull 时把对端机器的配置整份换掉（实测打挂过对端 LLM 供应商配置）。保留远端
    // 版本，差异留给 AI 智能对齐做逐键合并。
    let remoteSettings = null
    try { remoteSettings = await gitShowBuf(binary, 'FETCH_HEAD:settings/settings.yaml', repoDir) } catch { remoteSettings = null }
    if (remoteSettings !== null) {
      const shadowSettings = await fsP.readFile(join(repoDir, 'settings', 'settings.yaml')).catch(() => null)
      if (!shadowSettings || Buffer.compare(shadowSettings, remoteSettings) !== 0) {
        await atomicWriteFile(join(repoDir, 'settings', 'settings.yaml'), remoteSettings)
        settingsPreserved = true
      }
    }
  }

  // 双方都改过的文件不随快照覆盖推送：恢复成远端版本，交给 AI 智能对齐/用户裁决。
  // 否则本分支永远基于 main tip、PR 恒可合并 = 对端改动被静默覆盖（真机实证）。
  // 覆盖模式（默认）下不回滚：本机就是真源。显式 uploadOverwrite:false 才保留
  // 「双方都改过的文件交远端裁决」这条冲突保护。
  for (const p of (eff.uploadOverwrite !== false ? [] : preserve || [])) {
    await gitExec(binary, ['checkout', 'FETCH_HEAD', '--', p], repoDir).catch(() => {})
  }

  // 3.5 排序同步：把手动排序导出成可移植顺序文件（title/sessionId 键）。
  // 放在 commit 之前=本地顺序最后写、赢过 firstJoin 恢复与 preserve 回滚。
  if (eff.syncOrder !== false) {
    try {
      const order = await readWorkspaceOrder()
      if (order && order.workspaces.length) {
        // 2026-10-14 合并而非覆盖：保住云端独有的工作区/会话顺序（否则手机的
        // 「手机专属」工作区 title 会被 PC 一次上传从 order 里抹掉）。
        let cloudOrder = null
        try { cloudOrder = JSON.parse(await fsP.readFile(join(repoDir, ORDER_FILE), 'utf8')) } catch { /* 首同步无此文件 */ }
        await atomicWriteFile(join(repoDir, ORDER_FILE), JSON.stringify(mergeOrder(order, cloudOrder), null, 2))
      }
    } catch { /* 排序导出失败不阻断推送 */ }
  }

  // [2026-11-09 体积自愈] 推送前置体积巡检 + 自动 gc
  await gcIfBloated(binary, repoDir, eff, logger)
  assertUniqueCloudOwners(await localOwners(join(dshHome(), 'sessions')))

  // 4. commit on a fresh branch
  await gitExec(binary, ['checkout', '-b', branch], repoDir)
  await gitExec(binary, ['add', '-A'], repoDir)
  let commitOk = false
  try { await gitExec(binary, ['-c', 'user.name=dsh-sync', '-c', 'user.email=dsh-sync@local', 'commit', '-m', `sync ${instanceId} ${new Date().toISOString()}`], repoDir); commitOk = true } catch { /* nothing to commit */ }
  if (!commitOk) return { pushed: false, nothingToCommit: true }

  // 5. push the branch (token in URL, not in config) —— 带自愈阶梯
  // [2026-11-10] 推送输出（含 stderr 体积横幅）交给删仓重建自愈判定，与 runUpload 上传路径同权。
  const pushOutPr = await pushWithSelfHeal(binary, ['push', remote, `HEAD:${branch}`], repoDir, eff, state, logger)
  await rebuildCloudRepoIfBloated(pushOutPr, eff, repoDir, state, logger)

  // 6. create PR + mergeable check
  // [2026-11-11 多平台] detectPlatform：三家（gitcode/github/gitee）走 PR 链路（端点同构，
  // 认证由 platformRequest 分派；Gitee/GitHub PR 链路未真机实测，失败会显式报错）；其余 prSkipped。
  const parsed = detectPlatform(eff.repoUrl)
  if (!parsed) {
    // non-GitCode remote (local test, self-hosted git): push the branch only;
    // PR create/merge is GitCode-specific and skipped. Advance shadow onto
    // main as the next cycle's pull baseline.
    await gitExec(binary, ['fetch', remote, eff.branch], repoDir).catch(() => {})
    await gitExec(binary, ['checkout', eff.branch], repoDir).catch(() => {})
    await gitExec(binary, ['reset', '--hard', 'FETCH_HEAD'], repoDir).catch(() => {})
    state.lastSyncedCommit = await gitCurrentCommit(binary, repoDir)
    state.lastPushedBranch = branch
    return { pushed: true, prSkipped: true, branch, settingsPreserved }
  }
  // 同仓库 PR 的 head 就是分支名（`user:branch` 是 fork PR 语法，GitCode 会 400）
  const prBody = { head: branch, base: eff.branch, title: `dsh-sync ${instanceId}`, body: `Auto sync from ${instanceId}` }
  const prRes = await createPullRequest(eff.token, parsed.platform, parsed.owner, parsed.repo, { ...prBody, apiBase: parsed.apiBase })
  if (!prRes.ok) {
    // 409 = branch already has an open PR (idempotent retry); try to find it
    if (prRes.status === 409) return { pushed: true, prConflict: true, message: '已有进行中的同步 PR' }
    throw new Error(`创建 PR 失败（HTTP ${prRes.status}）：${(prRes.json && prRes.json.message) || prRes.text.slice(0, 160)}`)
  }
  const prNumber = prRes.json && (prRes.json.number || prRes.json.id)
  state.lastPushedBranch = branch
  state.lastPrNumber = prNumber

  // 7. mergeable?
  let mergeable = false, conflict = false
  try {
    const det = await getPullRequest(eff.token, parsed.platform, parsed.owner, parsed.repo, prNumber, parsed.apiBase)
    mergeable = det.ok && det.json && det.json.mergeable === true
    conflict = det.ok && det.json && det.json.mergeable === false
  } catch {}

  if (mergeable) {
    const mr = await mergePullRequest(eff.token, parsed.platform, parsed.owner, parsed.repo, prNumber, 'squash', parsed.apiBase)
    if (!mr.ok) {
      /* [2026-11-11 Gitee 强制审查 fallback] 部分账号/仓对私有仓开强制 PR 审查：merge 返回
         405「此 Pull Request 未通过设置的审查」，且审查开关未暴露在 v5 API 字段中（71 字段
         全景翻过，PATCH pull_request_review 被 Gitee 静默忽略——真机实测）无法编程关闭。
         sync 分支此刻 = main tip + 本机增量（mergeable 已确认无冲突），fallback 普通 push
         HEAD:main（非 force：对端领先会被拒走下轮，零覆盖风险）→ 推进基线 → 删 sync 分支。 */
      const reviewBlocked = mr.status === 405 && /审查|review/i.test(String((mr.json && mr.json.message) || mr.text || ''))
      if (reviewBlocked) {
        await gitExec(binary, ['push', remote, `HEAD:${eff.branch}`], repoDir)
        await gitExec(binary, ['push', remote, '--delete', branch], repoDir).catch(() => {})
        await gitExec(binary, ['fetch', remote, eff.branch], repoDir).catch(() => {})
        await gitExec(binary, ['checkout', eff.branch], repoDir).catch(() => {})
        await gitExec(binary, ['reset', '--hard', 'FETCH_HEAD'], repoDir).catch(() => {})
        state.lastSyncedCommit = await gitCurrentCommit(binary, repoDir)
        return { pushed: true, merged: true, prReviewFallback: true, prNumber, settingsPreserved }
      }
      throw new Error(`合并 PR 失败（HTTP ${mr.status}）`)
    }
    // 合并即删远端 sync 分支（best effort）：不删的话每次同步遗留一个分支，
    // 真机仓库实测两天积了 970+ 个 sync/* 分支
    await gitExec(binary, ['push', remote, '--delete', branch], repoDir).catch(() => {})
    // advance shadow to the merged main
    await gitExec(binary, ['fetch', remote, eff.branch], repoDir).catch(() => {})
    await gitExec(binary, ['checkout', eff.branch], repoDir).catch(() => {})
    await gitExec(binary, ['reset', '--hard', 'FETCH_HEAD'], repoDir).catch(() => {})
    state.lastSyncedCommit = await gitCurrentCommit(binary, repoDir)
    return { pushed: true, merged: true, prNumber, settingsPreserved }
  }
  // conflict → leave PR open; client shows the "AI 解决冲突" action button
  return { pushed: true, prConflict: true, prNumber, conflict: true, settingsPreserved }
}

// ── Three-way pull: remote deltas → live, only for untouched files ──

async function runPull(binary, eff, { repoDir, state, logger, roots }) {
  await clearStaleGitLock(repoDir)
  const remote = authedUrl(eff.repoUrl, eff.token)
  const spec = syncSpec(eff, roots, state.instanceId)
  const lastSynced = state.lastSyncedCommit
  try { await gitFetchWithHeal(binary, ['fetch', remote, eff.branch], repoDir, eff, logger) } catch (e) {
    if (!/Could not find|doesn't exist|empty/i.test(String(e && e.message))) throw e
    return { pulled: false, empty: true }
  }
  const hasFetch = await gitExec(binary, ['rev-parse', '--verify', 'FETCH_HEAD'], repoDir).then(() => true).catch(() => false)
  if (!hasFetch) return { pulled: false, empty: true }
  if (!lastSynced) {
    // never synced before: nothing to diff against; just record baseline
    await gitExec(binary, ['checkout', eff.branch], repoDir).catch(() => {})
    await gitExec(binary, ['reset', '--hard', 'FETCH_HEAD'], repoDir).catch(() => {})
    state.lastSyncedCommit = await gitCurrentCommit(binary, repoDir)
    return { pulled: false, firstBaseline: true }
  }
  // files remote changed since lastSyncedCommit
  let changedRaw = ''
  try { changedRaw = await gitExec(binary, ['diff', '--name-only', lastSynced, 'FETCH_HEAD'], repoDir) } catch {}
  const changed = changedRaw.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  let applied = 0, skipped = 0
  const cloudSessionOwners = cloudOwners((await gitExec(binary, ['ls-tree', '-r', '--name-only', 'FETCH_HEAD', 'sessions/ws'], repoDir)).split(/\r?\n/).filter(Boolean))
  const localSessionOwners = await localOwners(join(dshHome(), 'sessions'))
  const excisionSkips = []
  const shouldSkipExcision = async (livePath, load, format) => {
    const reason = await sessionExcisionReason(livePath, load, format)
    if (!reason) return false
    const id = sessionIdForPayload(livePath)
    excisionSkips.push({ id, reason })
    reportExcisionSkip(logger, id, reason)
    skipped++
    return true
  }
  state.pendingBoth = state.pendingBoth && typeof state.pendingBoth === 'object' ? state.pendingBoth : {}

  /* [2026-11-09 runPull part 组装] 预扫描 part 路径，按会话目录分组；
     这些不在主循环处理，后续统一拼接、完整性门、落地为单文件 .zstd。 */
  const partDirs = new Map() // shadowRelDir -> true
  for (const p of changed) {
    const m = p.match(/^(.+)\/session\.v4\.jsonl\.zstd\.part\d{4}$/)
    if (m) partDirs.set(m[1], true)
  }
  /* [exp.3 会话 JSONL 化] 预扫描 jsonl 会话路径（sessionsJsonlLane 云端形态），
     主循环跳过、独立循环「前缀比对 → 重建单帧 .zstd（自证）→ 完整性门 → 落地」。 */
  const jsonlDirs = new Map() // shadowRelDir -> true
  for (const p of changed) {
    const m = p.match(/^(sessions\/ws\/.+\/session-[^/]+)\/session\.v4\.jsonl$/)
    if (m) jsonlDirs.set(m[1], true)
  }
  // 主循环：跳过 part 文件与 jsonl 会话，其余按原逻辑
  for (const p of changed) {
    if (p.startsWith('sessions/ws/')) {
      const parsed = p.split('/')
      const id = parsed[4]
      if (id?.startsWith('session-') && /^(session\.v4\.jsonl|session\.v4\.jsonl\.zstd|session\.v4\.jsonl\.zstd\.part\d{4})$/.test(parsed[5] || '')) {
        const ownerConflict = downloadConflict(id, localWorkspaceKey(parsed[3]), localSessionOwners, cloudSessionOwners)
        if (ownerConflict) { skipped++; continue }
      }
    }
    if (partDirs.has(p.slice(0, p.lastIndexOf('/')))) continue
    if (jsonlDirs.has(p.slice(0, p.lastIndexOf('/')))) continue
    const livePath = resolveLivePath(spec, p)
    if (!livePath) { skipped++; continue }
    let liveBuf = null
    try { liveBuf = await fsP.readFile(livePath) } catch {}
    // 机器专属保护：本地已有的插件清单文件绝不被远端覆盖（同 reconcileRemote）
    if ((p === 'plugins' || p.startsWith('plugins/')) && liveBuf !== null) { skipped++; continue }
    let remoteBuf = null
    try { remoteBuf = await gitShowBuf(binary, `FETCH_HEAD:${p}`, repoDir) } catch { remoteBuf = null }
    if (remoteBuf === null) { skipped++; delete state.pendingBoth[p]; continue }   // 远端删除不镜像
    if (liveBuf !== null && Buffer.compare(liveBuf, remoteBuf) === 0) { delete state.pendingBoth[p]; continue }
    const fileBase = state.pendingBoth[p] || lastSynced
    let baseBuf = null
    try { baseBuf = await gitShowBuf(binary, `${fileBase}:${p}`, repoDir) } catch { baseBuf = Buffer.alloc(0) }
    const untouched = liveBuf === null ? (baseBuf.length === 0) : Buffer.compare(liveBuf, baseBuf) === 0
    // prompts/（提示词文件）：云端为真源，下载无条件覆盖本地——用户要「下载即覆盖」。
    // 本地改了没上传也会被云端版本盖掉（所以改完提示词记得先上传）。
    if (!untouched && !p.startsWith('prompts/')) {
      // 本地动过 → 留给对齐/下个 push；基线按文件记账
      if (!state.pendingBoth[p]) state.pendingBoth[p] = fileBase
      skipped++
      continue
    }
    delete state.pendingBoth[p]
    /* prompts/ 组下载侧校验（2026-10-17）：云端为真源、无条件覆盖本地，但「真源」
       也可能被某台机器的坏投影污染过（见 validatePresetLitePatch 的说明）。
       云端这份如果结构不合法，就**不覆盖本机**——保留本机可用的提示词，
       让下次上传把好的版本推回云端。宁可这一轮不同步，也不要人设直接消失。 */
    if (p.startsWith('prompts/')) {
      const remoteText = remoteBuf.toString('utf8')
      const verdict = validatePresetLitePatch(remoteText)
      if (!verdict.ok) {
        try {
          const fsx = require('node:fs')
          fsx.appendFileSync(join(dshHome(), 'logs', 'dsh-sync-init.log'),
            `${new Date().toISOString()} prompts: 云端 ${p} 不合法(${verdict.reason})，跳过覆盖本机\n`)
        } catch {}
        skipped++
        continue
      }
    }
    if (await shouldSkipExcision(livePath, () => remoteBuf, basename(livePath) === 'session.v4.jsonl' ? 'jsonl' : 'zstd')) continue
    if (!await gateSessionPayload(livePath, remoteBuf, logger)) { skipped++; continue }
    try {
      await atomicWriteFile(livePath, remoteBuf)
      applied++
    } catch { skipped++ }
  }

  /* [2026-11-09 runPull part 组装] 处理分片会话：按目录拼接 FETCH_HEAD 的 parts，
     对比 lastSynced 基线做 untouched 判定，完整性门后落地为单文件 .zstd。 */
  for (const partDir of partDirs.keys()) {
    const parsed = partDir.split('/')
    const id = parsed[4]
    const ownerConflict = id?.startsWith('session-') && downloadConflict(id, parsed[3], localSessionOwners, cloudSessionOwners)
    if (ownerConflict) { skipped++; continue }
    const shadowRel = partDir // e.g. 'sessions/ws/Evelyn/session-xxx'
    const liveZstdPath = resolveLivePath(spec, shadowRel + '/session.v4.jsonl.zstd')
    if (!liveZstdPath) { logger?.warn?.(`[dsh-sync] runPull: 无法解析 ${shadowRel} 的 live 路径，跳过`); continue }
    // 远端完整缓冲（优先 parts）
    const remoteBuf = await assembleSessionBufFromRev(binary, 'FETCH_HEAD', shadowRel, repoDir)
    if (!remoteBuf) { skipped++; continue }
    // 基线缓冲（lastSynced 的 parts 或 .zstd）
    const baseBuf = await assembleSessionBufFromRev(binary, lastSynced, shadowRel, repoDir)
    let liveBuf = null
    try { liveBuf = await fsP.readFile(liveZstdPath) } catch {}
    const untouched = liveBuf === null ? (baseBuf === null || baseBuf.length === 0) : (baseBuf !== null && Buffer.compare(liveBuf, baseBuf) === 0)
    if (!untouched) {
      // 本地动过 → 记入 pendingBoth（键用 .zstd 影子路径），跳过
      const pendKey = shadowRel + '/session.v4.jsonl.zstd'
      if (!state.pendingBoth[pendKey]) state.pendingBoth[pendKey] = lastSynced
      skipped++
      continue
    }
    delete state.pendingBoth[shadowRel + '/session.v4.jsonl.zstd']
    // 完整性门（传真实 .zstd 路径，确保 gate 生效）
    if (await shouldSkipExcision(liveZstdPath, () => remoteBuf, 'zstd')) continue
    if (!await gateSessionPayload(liveZstdPath, remoteBuf, logger)) { skipped++; continue }
    try {
      await atomicWriteFile(liveZstdPath, remoteBuf)
      applied++
    } catch { skipped++ }
  }
  /* [exp.3 会话 JSONL 化] 云端 jsonl → 前缀比对 → 重建两帧 .zstd（自证）→ 完整性门 → 落地。
     live 永远是宿主原生 .zstd 形态，jsonl 不落地。
     前缀语义：会话 append-only——本地行是云端行的前缀且更长=本地已含云端（skip 等上传）；
     云端更长=本地缺新行→重建落地；前缀不一致=双线分叉→保守 skip 记 pendingBoth。 */
  /* [exp.5] cwd 归一映射：shadowRel 的 ws 目录名（dirName）→ 本机工作区 path。
     云端会话首行 cwd 是上传端本机路径，不归一则跨机前缀比对首行必不同=永远误判分叉。 */
  /* [9999.9.49 双键修复] 云端 shadowRel 形如 sessions/ws/<folderKey>/session-x，
     split('/')[2] = folderKey（如 '1'）；loadWorkspaceMap().dirName 是本机编码目录名
     （--C-Users-...--）。旧代码只按 dirName 建键 → get('1')=undefined → cwd 归一自
     exp.5 起一直没生效（被 exp.6 机械覆盖掩盖）、9999.9.48 落地补挂组在真实路径下
     不触发（下载落地仍孤儿）。folderKey+dirName 双键都指向 path。 */
  const pullWorkspaceMap = await loadWorkspaceMap()
  const pullPathByDirName = new Map(pullWorkspaceMap.flatMap((m) => [[m.dirName, m.path], [m.folderKey, m.path]]))
  const localDirByKey = new Map(pullWorkspaceMap.map((m) => [m.folderKey, m.dirName]))
  /* [9999.9.48 落地即挂组] jsonl 车道落地会话收集表：wsPath → [sessionId]。 */
  const jsonlByWs = new Map()
  for (const jsonlDir of jsonlDirs.keys()) {
    const shadowRel = jsonlDir
    const liveZstdPath = resolveLivePath(spec, shadowRel + '/session.v4.jsonl.zstd')
    if (!liveZstdPath) { skipped++; continue }
    const idMatch = shadowRel.match(/(session-[^/]+)$/)
    const wsParts = shadowRel.split('/')
    const ownerConflict = idMatch && downloadConflict(idMatch[1], localDirByKey.get(wsParts[2]) || wsParts[2], localSessionOwners, cloudSessionOwners)
    if (ownerConflict) { skipped++; continue }
    /* [9999.9.48] dirName→本机工作区 path 解析提到循环体作用域（cwd 归一与落地后
       补挂组共用；本机无对应工作区时为 null，与阶段一「本机无同名工作区完全不碰」同规格）。 */
    const dirNamePull = shadowRel.split('/')[2]
    const wsPathPull = pullPathByDirName.get(dirNamePull) || null
    let remoteBuf = null
    try { remoteBuf = await gitShowBuf(binary, `FETCH_HEAD:${shadowRel}/session.v4.jsonl`, repoDir) } catch { remoteBuf = null }
    if (remoteBuf === null) { skipped++; continue }
    const cloudLines = jsonlLinesOf(remoteBuf.toString('utf8'))
    if (!cloudLines.length) { skipped++; continue }
    /* [exp.5] 首行 cwd 归一成本机工作区路径（前缀比对与重建都用归一后的行） */
    try {
      const headObj = JSON.parse(cloudLines[0])
      if (headObj && typeof headObj === 'object' && 'cwd' in headObj && wsPathPull && headObj.cwd !== wsPathPull) {
        headObj.cwd = wsPathPull
        cloudLines[0] = JSON.stringify(headObj)
      }
    } catch {}
    /* [exp.6 用户拍板「无条件落地，少的加上多的删掉」] 回归 9.26 机械覆盖语义：
       云端有 → 落地覆盖本机（不管内容新旧）。内容逐行完全相同才跳过（等价跳过，
       免无谓重写）；不再区分谁长谁短/是否分叉，pendingBoth 记账随之退役。 */
    let liveLines = []
    try { liveLines = sessionsJsonl ? sessionsJsonl.sessionZstdLines(liveZstdPath) : [] } catch { liveLines = [] }
    let sameContent = liveLines.length === cloudLines.length
    if (sameContent) {
      for (let i = 0; i < liveLines.length; i++) if (liveLines[i] !== cloudLines[i]) { sameContent = false; break }
    }
    if (sameContent) { skipped++; continue }
    if (await shouldSkipExcision(liveZstdPath, () => cloudLines, 'jsonl')) continue
    let rebuilt = null
    try { rebuilt = sessionsJsonl.buildSessionZstd(cloudLines) } catch { skipped++; continue }
    if (!await gateSessionPayload(liveZstdPath, rebuilt, logger)) { skipped++; continue }
    try {
      await atomicWriteFile(liveZstdPath, rebuilt)
      applied++
      /* [exp.5] 落地后清对应投影缓存（标题/摘要以新内容重建，防旧投影幽灵） */
      const sidPull = shadowRel.split('/').pop()
      try { await fsP.rm(join(dshHome(), 'storages', 'session_projcache', 'sessions', sidPull + '.json'), { force: true }) } catch {}
      /* [9999.9.48 落地即挂组] jsonl 车道此前只写文件不挂 workspace.json → 落地即孤儿
         （11-18 事故：6 会话文件完好、宿主拒收叠加、侧栏消失）。收集 (wsPath → sid)
         供循环后统一补挂；本机无对应工作区的不收（与阶段一跳过规格一致）。 */
      if (wsPathPull) {
        let arr = jsonlByWs.get(wsPathPull)
        if (!arr) { arr = []; jsonlByWs.set(wsPathPull, arr) }
        if (!arr.includes(sidPull)) arr.push(sidPull)
      }
    } catch { skipped++ }
  }
  /* [9999.9.48 落地即挂组] jsonl 车道补挂：先写 workspace.json（宿主重启后仍生效），
     再 workspaceRegistry detach+attach（宿主运行期立即生效，与旧车道阶段三同款）。 */
  if (jsonlByWs.size > 0) {
    try {
      const wsJsonPathJ = join(dshHome(), 'storages', 'workspace.json')
      const wsDocJ = JSON.parse(await fsP.readFile(wsJsonPathJ, 'utf8'))
      if (wsDocJ && wsDocJ.tables && wsDocJ.tables.workspaces) {
        for (const [wsPathJ, sidsJ] of jsonlByWs) {
          let wsIdJ = null
          for (const [idJ, wJ0] of Object.entries(wsDocJ.tables.workspaces)) {
            if (wJ0.path === wsPathJ) { wsIdJ = idJ; break }
          }
          if (!wsIdJ) {
            wsIdJ = randomUUID()
            wsDocJ.tables.workspaces[wsIdJ] = {
              path: wsPathJ,
              title: wsPathJ.split(/[\\/]/).filter(Boolean).pop() || 'Workspace',
              sessionIds: [],
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            }
            if (!Array.isArray(wsDocJ.global.workspaceIds)) wsDocJ.global.workspaceIds = []
            if (!wsDocJ.global.workspaceIds.includes(wsIdJ)) wsDocJ.global.workspaceIds.push(wsIdJ)
          }
          const wJ = wsDocJ.tables.workspaces[wsIdJ]
          if (!Array.isArray(wJ.sessionIds)) wJ.sessionIds = []
          for (const sid of sidsJ) if (!wJ.sessionIds.includes(sid)) wJ.sessionIds.push(sid)
          wJ.updatedAt = new Date().toISOString()
        }
        await fsP.writeFile(wsJsonPathJ, JSON.stringify(wsDocJ, null, 2), 'utf8')
      }
    } catch (e) { try { ctx.logger?.warn?.('[dsh-sync] jsonl 车道补挂 workspace.json 失败: ' + String((e && e.message) || e)) } catch {} }
    await new Promise((resolve) => {
      try {
        ctx.inject(['workspaceRegistry'], async (svcs) => {
          try {
            const reg = svcs.workspaceRegistry
            for (const [wsPathJ, sidsJ] of jsonlByWs) {
              let ws = await reg.resolveByPath(wsPathJ)
              if (!ws) ws = await reg.create(wsPathJ)
              for (const sid of sidsJ) {
                try { await ws.detachSession(sid) } catch {}
                try { await ws.attachSession(sid) } catch (e) { try { ctx.logger?.warn?.('[dsh-sync] attach ' + sid + ': ' + (e && e.message)) } catch {} }
              }
            }
          } catch {}
          resolve()
        })
      } catch { resolve() }
    })
  }
  // prompts（提示词）无条件镜像已由下面的 overwriteOnDownload 强制镜像覆盖，此处不再单列。
  // 覆盖·远端为准的组 + 标记 overwriteOnDownload 的配置组：整组强制镜像——不在本轮变更
  // 集里的文件也要回归远端版本（本地乱改被冲掉、本地多出来的文件按远端为准删除）。
  // 用户明确要求「下载即覆盖」（2026-10-09）：配置类（skills/settings/plugins/prompts）
  // 云端为真源；会话/记忆/知识库仍走 merge（live 会话不能覆盖、SQLite 有打开句柄）。
  await gitExec(binary, ['reset', '--hard', 'FETCH_HEAD'], repoDir).catch(() => {})   // 影子工作区对齐 FETCH_HEAD，强制镜像才有远端最新内容
  for (const group of spec.filter(g => g.strategy === 'remote' || g.overwriteOnDownload === true)) {
    for (const src of group.sources) {
      const shadowDir = join(repoDir, src.to)
      const haveShadow = await fsP.access(shadowDir).then(() => true).catch(() => false)
      if (!haveShadow) continue
      if (src.file) {
        /* prompts 组是 overwriteOnDownload:true 的**强制镜像**，会绕过上面所有
           untouched/冲突判断直接 copyFile —— 也就是云端一旦被污染，本机必被覆盖。
           这里补一道结构校验（2026-10-17）：云端这份不像一份可用预设时，保留本机版本，
           等下次上传把好的推回去。宁可这一轮不收敛，也不能让人设凭空消失。 */
        if (group.name === 'prompts') {
          let shadowText = null
          try { shadowText = await fsP.readFile(shadowDir, 'utf8') } catch { shadowText = null }
          const verdict = shadowText === null
            ? { ok: false, reason: 'shadow-unreadable' }
            : validatePresetLitePatch(shadowText)
          if (!verdict.ok) {
            try {
              const fsx = require('node:fs')
              fsx.appendFileSync(join(dshHome(), 'logs', 'dsh-sync-init.log'),
                `${new Date().toISOString()} prompts: 强制镜像时云端不合法(${verdict.reason})，保留本机 ${src.from}\n`)
            } catch {}
            continue
          }
        }
        try { await fsP.mkdir(join(src.from, '..'), { recursive: true }); await fsP.copyFile(shadowDir, src.from); applied++ } catch {}
        continue
      }
      // --name-status 输出的是第一参数（旧侧）路径：live 在前，行内路径即 live 文件
      const diffOut = await gitDiffNameStatus(src.from, shadowDir, repoDir, binary)
      for (const line of diffOut.split(/\r?\n/)) {
        const m = line.match(/^([AMD])\t(.*)$/)
        if (!m) continue
        const livePath = m[2]
        if (!livePath.startsWith(src.from)) continue
        const remoteFile = join(shadowDir, relFrom(livePath, src.from))
        const remoteHave = await fsP.access(remoteFile).then(() => true).catch(() => false)
        try {
          if (group.name === 'sessions') {
            const sid = sessionIdForPayload(livePath) || basename(dirname(livePath))
            const reason = m[1] === 'A'
              ? await readGuard(dshHome(), sid) && '删轮保护：保留本机会话，不同步删除'
              : await sessionExcisionFileReason(livePath, () => fsP.readFile(remoteFile), () => readSessionBuf(dirname(remoteFile), '::parts::'))
            if (reason) { excisionSkips.push({ id: sid, reason }); reportExcisionSkip(logger, sid, reason); skipped++; continue }
          }
          if (m[1] === 'A') await fsP.rm(livePath, { recursive: true, force: true })   // 仅本地有 → 按远端为准删除
          else { await fsP.mkdir(join(livePath, '..'), { recursive: true }); await fsP.copyFile(remoteFile, livePath) }
          applied++
        } catch {}
      }
    }
  }
  // advance shadow baseline to the freshly-pulled main
  await gitExec(binary, ['checkout', eff.branch], repoDir).catch(() => {})
  await gitExec(binary, ['reset', '--hard', 'FETCH_HEAD'], repoDir).catch(() => {})
  state.lastSyncedCommit = await gitCurrentCommit(binary, repoDir)
  return { pulled: true, applied, skipped, changed: changed.length, ...(excisionSkips.length ? { excisionSkips } : {}) }
}

/** git diff --no-index --name-status：差异时退出码非 0 但 stdout 仍列出差异
 *  （M/D=旧侧有新侧变、A=仅新侧有），需专用 helper 接住非零退出。 */
function gitDiffNameStatus(a, b, cwd, binary) {
  return new Promise((resolve) => {
    execFile(binary, ['diff', '--no-index', '--name-status', '--no-renames', a, b], { cwd, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => resolve(String(stdout || '')))
  })
}

/** 求路径相对基准目录的相对部分（路径分隔符归一为 /）。 */
function relFrom(p, base) {
  const pn = p.split(sep).join('/').replace(/\/$/, '')
  const bn = base.split(sep).join('/').replace(/\/$/, '') + '/'
  return pn.startsWith(bn) ? pn.slice(bn.length) : pn
}

// ── Pre-push reconcile: pull remote changes back into live BEFORE the
//    snapshot push. The push mirror is a full-directory overlay (rm + copy),
//    so without this step a file another machine added — and this replica
//    hasn't pulled yet — gets deleted in the push branch and flaps out of
//    the remote. Remote-only and locally-untouched files are written back
//    here (purely deterministic, never overwrites local work); files both
//    sides changed are reported as `bothModified` for the AI align step /
//    conflict PR. Remote deletions are never mirrored into live. ──

async function reconcileRemote(binary, eff, { repoDir, state, logger, roots }) {
  const fs = require('node:fs')
  try { await fs.promises.access(join(repoDir, '.git')) } catch { return { reconciled: false, noShadow: true } }
  const remote = authedUrl(eff.repoUrl, eff.token)
  const spec = syncSpec(eff, roots, state.instanceId)
  try { await gitFetchWithHeal(binary, ['fetch', remote, eff.branch], repoDir, eff, logger) } catch (e) {
    if (!/could ?n[o']?t find|doesn't exist|no such|unborn|empty/i.test(String(e && e.message))) throw e
    return { reconciled: false, empty: true }
  }
  const hasFetch = await gitExec(binary, ['rev-parse', '--verify', 'FETCH_HEAD'], repoDir).then(() => true).catch(() => false)
  if (!hasFetch) return { reconciled: false, empty: true }
  // 首次同步基线 = 空树：云端全部内容按「远端新增、本机未动」回填 live（并集下载），
  // 否则新机器只在远端文件发生后续变更时才拿得到它们（真机联调发现的缺口）
  const lastSynced = state.lastSyncedCommit || '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
  let changedRaw = ''
  try { changedRaw = await gitExec(binary, ['diff', '--name-only', lastSynced, 'FETCH_HEAD'], repoDir) } catch {}
  const changed = changedRaw.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  // 逐文件基线：bothModified 文件在解决前基线不能跟着 lastSyncedCommit 前进
  // （真机实证：基线被推进到远端 tip 后，AI 对齐看到「远端==基线 → 保留本机」，
  // 对端改动在下一次推送时被覆盖）。pendingBoth 记住每个未解决文件的真基线。
  state.pendingBoth = state.pendingBoth && typeof state.pendingBoth === 'object' ? state.pendingBoth : {}
  const applied = []        // safely written back to live
  const bothModified = []   // both sides changed → AI align / conflict PR
  const remoteDeleted = []  // gone on remote; live keeps its copy
  const localKept = []      // machine-owned plugin manifests the remote may not touch
  for (const p of changed) {
    const livePath = resolveLivePath(spec, p)
    if (!livePath) continue
    const strategy = strategyForPath(spec, p)
    // backup（各机独立备份）与 local（覆盖·本地为准）：本地是权威，远端动向一概不理
    if (strategy === 'backup' || strategy === 'local') {
      delete state.pendingBoth[p]
      continue
    }
    // [9999.9.26] 会话组不走文件级对账：存在性/内容对账由会话级镜像负责
    // （下载=新者赢+覆盖删除本机多余；上传=吸收他机新增+覆盖删除云端多余）。
    // 文件级 diff 对 part 链会逐文件「回填」到本机不存在的路径形态（<sessions>/ws/…），
    // 同 id 分叉还会挂 bothModified 把 zstd 二进制送进 AI 对齐——两者都无意义。
    if (p === 'sessions' || p.startsWith('sessions/') || /^backup\/[^/]+\/sessions(\/|$)/.test(p)) {
      delete state.pendingBoth[p]
      continue
    }
    let remoteBuf = null
    try { remoteBuf = await gitShowBuf(binary, `FETCH_HEAD:${p}`, repoDir) } catch { remoteBuf = null }
    if (remoteBuf === null) {
      // 远端为准：远端删了本地也删；其余策略远端删除从不镜像
      if (strategy === 'remote') { try { await fsP.unlink(livePath); applied.push(p) } catch {} }
      else remoteDeleted.push(p)
      delete state.pendingBoth[p]
      continue
    }
    let liveBuf = null
    try { liveBuf = await fsP.readFile(livePath) } catch {}
    // 插件清单是机器专属启动配置：本地已有的文件绝不被远端覆盖（真机实证：对端
    // package.json 覆盖本机 web profile 的 bundle 列表 → 宿主重启解析不到 bundle，
    // launchd crash loop）。本地没有的清单文件照常回填，新机器的清单以并集到来。
    if ((p === 'plugins' || p.startsWith('plugins/')) && liveBuf !== null) { localKept.push(p); continue }
    // 覆盖·远端为准：无条件镜像远端（含本地改过的文件），不进冲突流程
    if (strategy === 'remote') {
      delete state.pendingBoth[p]
      if (await gateSessionPayload(livePath, remoteBuf, logger)) {
        try { await atomicWriteFile(livePath, remoteBuf); applied.push(p) } catch {}
      }
      continue
    }
    // 未解决文件的基线固定在首次发现冲突时的 commit，其余文件跟随 lastSynced
    const fileBase = state.pendingBoth[p] || lastSynced
    let baseBuf = null
    try { baseBuf = await gitShowBuf(binary, `${fileBase}:${p}`, repoDir) } catch { baseBuf = Buffer.alloc(0) }
    if (liveBuf !== null && Buffer.compare(liveBuf, remoteBuf) === 0) {
      // live 已与远端一致（对齐已收敛/手动同步过）→ 销账
      delete state.pendingBoth[p]
      continue
    }
    const untouched = liveBuf === null ? (baseBuf.length === 0) : Buffer.compare(liveBuf, baseBuf) === 0
    if (!untouched) {
      if (!state.pendingBoth[p]) state.pendingBoth[p] = fileBase
      bothModified.push({ shadowPath: p, livePath, baseCommit: state.pendingBoth[p] })
      continue
    }
    delete state.pendingBoth[p]
    // 与 pull 侧同一道闸：云端提示词结构不合法就不覆盖本机（2026-10-17）
    if (p.startsWith('prompts/')) {
      const verdict = validatePresetLitePatch(remoteBuf.toString('utf8'))
      if (!verdict.ok) {
        try {
          const fsx = require('node:fs')
          fsx.appendFileSync(join(dshHome(), 'logs', 'dsh-sync-init.log'),
            `${new Date().toISOString()} prompts: 云端 ${p} 不合法(${verdict.reason})，对账时跳过覆盖本机\n`)
        } catch {}
        continue
      }
    }
    if (!await gateSessionPayload(livePath, remoteBuf, logger)) continue
    try { await atomicWriteFile(livePath, remoteBuf); applied.push(p) } catch {}
  }
  // 长期挂着的销账清理：不在本轮变更集里且 live 已与远端一致
  for (const p of Object.keys(state.pendingBoth)) {
    if (changed.includes(p)) continue
    const livePath = resolveLivePath(spec, p)
    if (!livePath) { delete state.pendingBoth[p]; continue }
    let remoteBuf = null
    try { remoteBuf = await gitShowBuf(binary, `FETCH_HEAD:${p}`, repoDir) } catch { remoteBuf = null }
    let liveBuf = null
    try { liveBuf = await fsP.readFile(livePath) } catch {}
    if (remoteBuf === null || (liveBuf !== null && Buffer.compare(liveBuf, remoteBuf) === 0)) delete state.pendingBoth[p]
  }
  // advance shadow baseline to FETCH_HEAD — safe items now match live, so the
  // subsequent push overlay keeps every remote-only file instead of deleting it.
  // (记录用的 lastSyncedCommit 同样前进：未解决文件的真基线在 pendingBoth 里逐文件记账)
  // [final-C] 失败不再静默：reset 挂掉还继续记账，会让状态与真实 HEAD 脱节
  try { await gitExec(binary, ['checkout', eff.branch], repoDir) } catch (e) { throw new Error('对账前 checkout 失败：' + String(e && e.message)) }
  try { await gitExec(binary, ['reset', '--hard', 'FETCH_HEAD'], repoDir) } catch (e) { throw new Error('对账前 reset 失败：' + String(e && e.message)) }
  state.lastSyncedCommit = await gitCurrentCommit(binary, repoDir)
  return { reconciled: true, applied, bothModified, remoteDeleted, localKept, changed: changed.length }
}

// ── Snapshots: local-first, cloud only when explicitly checked ──────────
//    快照优先落本地（~/.dsh/dsh-sync/snapshots/<名字>/，本地滚动窗口内真删除
//    真释放），打快照时勾选「上传到云端」才写进 git（backup/<实例ID>/snapshots/，
//    永久存档）。恢复时本地没有的从云端影子仓库取。

/** 快照镜像 spec：快照范围与同步开关解耦（快照=机器状态备份，同步=跨机收敛）：
 *  固定拍 设置+插件清单，skills 按 snapshotSkills 勾选，sessions 永远排除（体积
 *  大头）。快照固定用共享规范布局（settings/settings.yaml 等），与各组当前策略
 *  无关——恢复时按同样布局写回。 */
function snapshotMirrorSpec(eff, roots, instanceId, name) {
  // settings.yaml 在 DSH 0.1.7 后就不再落盘（配置在 cordis.patch.yml，由 plugins 组捎带），
  // 源不存在时 syncSpec 仍会生成空组 → 快照里多一个空目录、恢复时 have=false 静默跳过。
  const fsxAccess = (p) => { try { require('node:fs').accessSync(p); return true } catch { return false } }
  const shared = {
    syncSkills: true, syncSessions: false, syncSettings: true, syncPlugins: true,
    syncKnowledge: true, syncMemory: true,
    skillsStrategy: 'standalone', sessionsStrategy: 'standalone', settingsStrategy: 'standalone', pluginsStrategy: 'standalone',
    knowledgeStrategy: 'merge', memoryStrategy: 'merge',
  }
  return syncSpec(shared, roots, instanceId)
    .filter(g => g.name !== 'sessions' && (g.name !== 'skills' || eff.snapshotSkills === true)
      && !(g.name === 'settings' && !fsxAccess('settings.yaml')))
    .map(g => ({ ...g, sources: g.sources.map(s => ({ ...s, to: `snapshots/${name}/${s.to}` })) }))
}

function sanitizeSnapshotName(raw) {
  const cleaned = String(raw || '').trim().replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 60)
  return cleaned || ''
}

/** 本地快照滚动清理：按名字倒序保留 keep 份。手动命名且未上云的不自动删
 *  （用户显式产物）；其余（auto- / pre-restore- / 已上云的）超窗即删。 */
/** 本地快照滚动清理：按【修改时间】倒序（最新在前）保留 keep 份，窗外一律删时间早的。
 *  原实现按目录名字符串排序 —— 手动命名（如「改变前」）在字典序里位置随机，
 *  会挤掉真正该保留的最新快照。仍保留：最新的 pre-restore-（回滚兜底）、已上云的（云端还在）。 */
async function pruneLocalSnapshots(snapshotsDir, keep, cloudNames) {
  let entries = []
  try { entries = await fsP.readdir(snapshotsDir, { withFileTypes: true }) } catch { return [] }
  const withTime = []
  for (const e of entries) {
    if (!e.isDirectory()) continue
    let mt = 0
    try { mt = (await fsP.stat(join(snapshotsDir, e.name))).mtimeMs } catch {}
    withTime.push({ name: e.name, mt })
  }
  withTime.sort((x, y) => y.mt - x.mt)   // 新 → 旧
  const newestRestore = withTime.find((x) => x.name.startsWith('pre-restore-'))
  const removed = []
  for (let i = 0; i < withTime.length; i++) {
    if (i < keep) continue
    const name = withTime[i].name
    if (newestRestore && name === newestRestore.name) continue  // 回滚兜底永远留一份
    if ((cloudNames || []).includes(name)) continue             // 已上云的本地可删但没必要，省流量
    try { await fsP.rm(join(snapshotsDir, name), { recursive: true, force: true }); removed.push(name) } catch {}
  }
  return removed
}

/** 勾选了云端：把本地快照目录写进影子仓库 backup/<实例ID>/snapshots/<名字>/
 *  并走一次 分支 → PR → 合并（非 GitCode 远端退化为推分支）。 */
async function promoteSnapshotToCloud(binary, eff, { repoDir, instanceId, state, logger }, snapName, srcDir) {
  const remote = authedUrl(eff.repoUrl, eff.token)
  try { await gitFetchWithHeal(binary, ['fetch', remote, eff.branch], repoDir, eff, logger) } catch (e) {
    if (!/could ?n[o']?t find|doesn't exist|no such|unborn|empty/i.test(String(e && e.message))) throw e
  }
  const hasRemote = await gitExec(binary, ['rev-parse', '--verify', 'FETCH_HEAD'], repoDir).then(() => true).catch(() => false)
  if (hasRemote) await gitExec(binary, ['checkout', '--detach', 'FETCH_HEAD'], repoDir).catch(() => {})
  const dest = join(repoDir, 'backup', instanceId, 'snapshots', snapName)
  await fsP.rm(dest, { recursive: true, force: true }).catch(() => {})
  await copyTree(srcDir, dest, {})
  const branch = `sync/${instanceId}/snap-${Date.now()}`
  await gitExec(binary, ['checkout', '-b', branch], repoDir)
  await gitExec(binary, ['add', '-A'], repoDir)
  try {
    await gitExec(binary, ['-c', 'user.name=dsh-sync', '-c', 'user.email=dsh-sync@local', 'commit', '-m', `snapshot ${instanceId} ${snapName}`], repoDir)
  } catch {
    return { promoted: false, nothingToCommit: true }
  }
  await gitExec(binary, ['push', remote, `HEAD:${branch}`], repoDir)
  const parsed = detectPlatform(eff.repoUrl)
  if (!parsed) {
    // 非 GitCode 远端：推分支后把影子基线推进到 main（与 runPush 的 prSkipped 路径一致）
    await gitExec(binary, ['fetch', remote, eff.branch], repoDir).catch(() => {})
    await gitExec(binary, ['checkout', eff.branch], repoDir).catch(() => {})
    await gitExec(binary, ['reset', '--hard', 'FETCH_HEAD'], repoDir).catch(() => {})
    state.lastSyncedCommit = await gitCurrentCommit(binary, repoDir)
    return { promoted: true, prSkipped: true, branch }
  }
  const prRes = await createPullRequest(eff.token, parsed.platform, parsed.owner, parsed.repo, { head: branch, base: eff.branch, title: `dsh-sync snapshot ${instanceId} ${snapName}`, body: 'snapshot → cloud archive', apiBase: parsed.apiBase })
  if (!prRes.ok) throw new Error(`创建快照 PR 失败（HTTP ${prRes.status}）：${(prRes.json && prRes.json.message) || prRes.text.slice(0, 160)}`)
  const prNumber = prRes.json && (prRes.json.number || prRes.json.id)
  let merged = false
  try {
    const det = await getPullRequest(eff.token, parsed.platform, parsed.owner, parsed.repo, prNumber, parsed.apiBase)
    if (det.ok && det.json && det.json.mergeable === true) {
      const mr = await mergePullRequest(eff.token, parsed.platform, parsed.owner, parsed.repo, prNumber, 'squash', parsed.apiBase)
      merged = !!mr.ok
      /* [2026-11-11 Gitee 强制审查 fallback] 同 runPush：405「未通过设置的审查」→ 普通 push
         HEAD:main（非 force，零覆盖风险），快照归档不依赖 PR 合并放行。 */
      if (!merged && mr.status === 405 && /审查|review/i.test(String((mr.json && mr.json.message) || mr.text || ''))) {
        await gitExec(binary, ['push', remote, `HEAD:${eff.branch}`], repoDir)
        merged = true
      }
    }
  } catch {}
  if (merged) await gitExec(binary, ['push', remote, '--delete', branch], repoDir).catch(() => {})
  await gitExec(binary, ['fetch', remote, eff.branch], repoDir).catch(() => {})
  await gitExec(binary, ['checkout', eff.branch], repoDir).catch(() => {})
  await gitExec(binary, ['reset', '--hard', 'FETCH_HEAD'], repoDir).catch(() => {})
  state.lastSyncedCommit = await gitCurrentCommit(binary, repoDir)
  return { promoted: true, merged, prNumber, branch }
}

// ── Remote backup browser: list instances + tree, selectively pull with
//    safety guards. Browse is read-only against the git object DB — main is
//    fetched into a dedicated ref (refs/dshsync/browse) so it never touches
//    FETCH_HEAD and cannot race the sync loop's fetch/checkout. Pull applies
//    remote files to live with the same crash-learned guards as
//    reconcileRemote: another machine's plugin manifests and settings.yaml
//    are never wholesale-replaced (real crashes documented inline above). ──

const BROWSE_REF = 'refs/dshsync/browse'

/** Logical (shared-layout) spec: all four groups on, union strategy, so
 *  destinations are skills/dsh, settings/settings.yaml etc. — no backup/<id>/
 *  prefix. Maps remote backup paths back to live absolute paths regardless
 *  of this machine's current sync switches/strategies. */
function logicalSpec(eff, roots) {
  return syncSpec({
    ...eff,
    syncSkills: true, syncSessions: true, syncSettings: true, syncPlugins: true,
    skillsStrategy: 'union', sessionsStrategy: 'union', settingsStrategy: 'union', pluginsStrategy: 'union',
  }, roots, '__logical__')
}

/** Parse a remote shadow path: backup/<id>/<rest> → { instance, isMine,
 *  logical, shared:false }; shared paths (skills/…, settings/…) →
 *  { instance:null, logical, shared:true }. */
function parseRemotePath(shadowRel, myInstanceId) {
  const norm = String(shadowRel).split(sep).join('/')
  const m = norm.match(/^backup\/([^/]+)\/(.+)$/)
  if (m) return { instance: m[1], isMine: m[1] === myInstanceId, logical: m[2], shared: false }
  return { instance: null, isMine: null, logical: norm, shared: true }
}

/** Classify a logical path's group name (skills/sessions/settings/plugins). */
function categoryForLogical(spec, logicalPath) {
  const norm = String(logicalPath).split(sep).join('/')
  for (const group of spec) {
    for (const src of group.sources) {
      const to = src.to.split(sep).join('/')
      if (norm === to || norm.startsWith(to + '/')) return group.name
    }
  }
  return null
}

/** Safety decision for pulling one remote file into live.
 *  不阻止跨机拉取——有时候确实需要用其他主机的部分配置。改为警告但不拦：
 *  - plugins/** 跨机 + 本机已有 → warn（覆盖机器专属启动配置可能导致宿主
 *    重启崩溃/crash loop；真机实证，但用户可自行决定）
 *  - settings.yaml 跨机 → warn（含机器专属凭证与模型配置，整文件替换可能
 *    打挂配置；建议改用「AI 智能对齐」逐键合并，但用户可自行决定）
 *  - skills → 无警告；sessions → warn（另一台机器的对话历史）
 *  Own instance (own backup) → 无警告（恢复语义）
 *  只有完全无法识别类别的路径才 block。写入前始终拍 pre-remote-pull 安全快照可回滚。 */
function pullSafety(category, isMine, liveExists) {
  if (category === 'skills') return { action: 'apply' }
  if (category === 'sessions') return { action: 'apply', warn: '另一台机器的会话日志（对话历史）' }
  if (category === 'plugins') {
    if (isMine) return { action: 'apply' }
    if (liveExists) return { action: 'apply', warn: '插件清单是机器专属启动配置，覆盖可能导致宿主重启崩溃（crash loop）' }
    return { action: 'apply', warn: '本机无该插件清单，按新增拉取' }
  }
  if (category === 'settings') {
    if (isMine) return { action: 'apply' }
    return { action: 'apply', warn: 'settings.yaml 含机器专属凭证与模型配置，整文件替换可能打挂配置；建议改用「AI 智能对齐」逐键合并' }
  }
  /* 2026-10-13 修复：prompts 组此前落到下面兜底分支被**静默 block**。
     症状：提示词（preset-lite 的 cordis.patch.yml）上传得到、下载永远拉不回本机。
     因为 categoryForLogical 对 prompts/preset-lite-cordis.patch.yml 返回 'prompts'，
     而本函数只认 skills/sessions/plugins/settings 四类，其余一律
     { action:'block', reason:'未识别的路径类别，不处理' }。
     结果：对端更新过的 persona/预设，本机永远停在旧版（真机实测本机 11749B vs
     云端 19972B，差 197 行「作文批改」预设 + 扩写版 persona）。
     该组本身是 strategy:'merge' + file:true，语义上就应双向；补 apply，
     与 plugins 同类（都是配置文本，冲突仍走 AI 对齐/冲突 PR）。 */
  if (category === 'prompts') return { action: 'apply', warn: '提示词/预设文件（来自另一台机器）' }
  /* 2026-10-14 同款修复：knowledge / memory 此前也落进下面的 block 兜底 ——
     categoryForLogical 对 knowledge/… 与 memory/… 返回 'knowledge'/'memory'，
     而本函数不认识 → 远端浏览/拉取把知识库与记忆库判成 block，永远拉不回本机
     （与 prompts 完全同病：上传得到、下载不来）。
     这两组在 syncSpec 里是 strategy:'merge' + file:true 单文件，语义上就应双向；
     SQLite 双方都改过时由调和路径处理（冲突回滚保本机），此处只保证「能拉」。 */
  // 2026-11-01 注：knowledge/memory 的 apply = 整文件覆盖（名义 merge 名实不符）。
  // 覆盖安全由 sqlite 下载门（gateSqlitePayload：integrity + WAL 配套 + 快照）兜底。
  // 别在此改成真 merge——名实相符改造是独立课题，先做止血。
  if (category === 'knowledge') return { action: 'apply', warn: '知识库 knowledge.sqlite（来自另一台机器）' }
  if (category === 'memory') return { action: 'apply', warn: '记忆库 memory.sqlite（来自另一台机器）' }
  return { action: 'block', reason: '未识别的路径类别，不处理' }
}

/** Parse `git ls-tree` output: `<mode> <type> <object>\t<name>` per line. */
function parseLsTree(raw) {
  return String(raw || '').split(/\r?\n/).filter(Boolean).map(line => {
    const m = line.match(/^(\S+)\s+(\S+)\s+(\S+)\t(.+)$/)
    if (!m) return null
    return { mode: m[1], type: m[2], object: m[3], name: m[4] }
  }).filter(Boolean)
}

/** Fetch main into the dedicated browse ref. Race-free: the refspec
 *  `<branch>:refs/dshsync/browse` writes only that local ref — FETCH_HEAD
 *  is untouched, so the sync loop's fetch→checkout→reset sequence can't be
 *  disturbed by a concurrent browse. */
async function fetchBrowseRef(binary, eff, repoDir) {
  const remote = authedUrl(eff.repoUrl, eff.token)
  try {
    await gitExec(binary, ['fetch', remote, `${eff.branch}:${BROWSE_REF}`], repoDir)
    return true
  } catch (e) {
    if (/Could not find|doesn't exist|empty|unborn/i.test(String(e && e.message))) return false
    throw e
  }
}

/** Browse root: fetch + list top-level entries + parse backup/ instances.
 *  Each `backup/<id>/` dir is one machine's backup namespace; the one
 *  matching state.instanceId is flagged isMine so the UI can badge it. */
async function browseRemote(binary, eff, { repoDir, state }) {
  const hasShadow = await fsP.access(join(repoDir, '.git')).then(() => true).catch(() => false)
  if (!hasShadow) return { repoReady: false }
  const fetchOk = await fetchBrowseRef(binary, eff, repoDir)
  if (!fetchOk) return { repoReady: true, fetchOk: false, empty: true }
  const rootRaw = await gitExec(binary, ['ls-tree', BROWSE_REF], repoDir).catch(() => '')
  const rootEntries = parseLsTree(rootRaw).map(e => ({ name: e.name, type: e.type }))
  let instances = []
  if (rootEntries.some(e => e.type === 'tree' && e.name === 'backup')) {
    const instRaw = await gitExec(binary, ['ls-tree', BROWSE_REF, 'backup/'], repoDir).catch(() => '')
    instances = parseLsTree(instRaw)
      .filter(e => e.type === 'tree')
      .map(e => {
        // ls-tree outputs full paths from root (backup/<id>); strip the
        // backup/ prefix to get the bare instance ID for isMine comparison.
        const id = e.name.startsWith('backup/') ? e.name.slice(7) : e.name
        return { id, isMine: id === state.instanceId }
      })
  }
  return {
    repoReady: true, fetchOk: true,
    lastCommit: await gitExec(binary, ['rev-parse', BROWSE_REF], repoDir).then(s => s.trim()).catch(() => undefined),
    instances, rootEntries,
  }
}

/** Browse a subtree at <path> (immediate children). Read-only; the trailing
 *  slash makes ls-tree list the dir's contents rather than the dir entry
 *  itself. */
async function browseRemoteTree(binary, eff, { repoDir }, path) {
  const hasShadow = await fsP.access(join(repoDir, '.git')).then(() => true).catch(() => false)
  if (!hasShadow) return { repoReady: false }
  let refOk = true
  try { await gitExec(binary, ['rev-parse', '--verify', BROWSE_REF], repoDir) } catch { refOk = false }
  if (!refOk) return { repoReady: true, fetchOk: false, empty: true }
  const norm = String(path || '').split(sep).join('/').replace(/\/+$/, '')
  const raw = norm === ''
    ? await gitExec(binary, ['ls-tree', BROWSE_REF], repoDir).catch(() => '')
    : await gitExec(binary, ['ls-tree', BROWSE_REF, norm + '/'], repoDir).catch(() => '')
  // ls-tree outputs full paths from root (e.g. backup/<id>/skills); strip the
  // queried prefix so the UI gets relative names for breadcrumb + selection.
  const prefix = norm === '' ? '' : norm + '/'
  const entries = parseLsTree(raw).map(e => ({
    name: e.name.startsWith(prefix) ? e.name.slice(prefix.length) : e.name,
    type: e.type,
  }))
  return { path: norm, entries }
}

/** Expand selected paths (mix of files and dirs) to individual blob paths.
 *  `git ls-tree -r --name-only` with a pathspec lists every blob under that
 *  path — a file yields itself, a dir yields all files recursively. */
async function expandToBlobs(binary, repoDir, paths) {
  const out = []
  for (const p of (paths || [])) {
    const norm = String(p).split(sep).join('/').replace(/\/+$/, '')
    if (!norm) continue
    const raw = await gitExec(binary, ['ls-tree', '-r', '--name-only', BROWSE_REF, norm], repoDir).catch(() => '')
    out.push(...raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean))
  }
  return [...new Set(out)]
}

/** Build the pull plan: for each blob, decide apply/block with reason.
 *  No writes — safe for dry-run preview. The plan carries display paths
 *  (~/…) not absolute paths, so nothing sensitive leaks to the client. */
async function planRemotePull(binary, eff, { repoDir, state, roots }, paths) {
  const blobs = await expandToBlobs(binary, repoDir, paths)
  const spec = logicalSpec(eff, roots)
  const plan = []
  for (const p of blobs) {
    const { isMine, logical } = parseRemotePath(p, state.instanceId)
    const livePath = resolveLivePath(spec, logical)
    const category = categoryForLogical(spec, logical)
    let liveExists = false
    if (livePath) { try { await fsP.access(livePath); liveExists = true } catch {} }
    const decision = pullSafety(category, isMine, liveExists)
    plan.push({
      remotePath: p, logicalPath: logical,
      livePath: livePath ? displayPath(livePath) : null,
      category, isMine: isMine === true, liveExists,
      action: decision.action, reason: decision.reason, warn: decision.warn,
    })
  }
  return {
    plan,
    applyCount: plan.filter(p => p.action === 'apply').length,
    blockCount: plan.filter(p => p.action === 'block').length,
    warnCount: plan.filter(p => p.warn).length,
  }
}

/** Write the applicable plan entries to live. Caller holds the lock and has
 *  already taken a pre-pull safety snapshot. Blocked entries are skipped
 *  (the plan already carries their reason). Returns applied/blocked/failed. */
async function applyRemotePullPlan(binary, eff, { repoDir, state, roots }, plan) {
  const spec = logicalSpec(eff, roots)
  const applicable = plan.filter(p => p.action === 'apply')
  const applied = [], failed = []
  // 2026-11-01 sqlite 门：同一次 pull 的快照/隔离区共用一个时间戳目录
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  for (const p of applicable) {
    try {
      const remoteBuf = await gitShowBuf(binary, `${BROWSE_REF}:${p.remotePath}`, repoDir)
      const livePath = resolveLivePath(spec, p.logicalPath)
      if (!livePath) { failed.push({ path: p.remotePath, error: '无法映射到 live 路径' }); continue }
      const excision = await sessionExcisionFileReason(livePath, () => remoteBuf,
        () => assembleSessionBufFromRev(binary, BROWSE_REF, p.remotePath.slice(0, p.remotePath.lastIndexOf('/')), repoDir))
      if (excision) { failed.push({ path: p.remotePath, error: excision }); continue }
      if (!await gateSessionPayload(livePath, remoteBuf)) { failed.push({ path: p.remotePath, error: '完整性门隔离（见 sessions/--quarantine--/）' }); continue }
      // 2026-11-01 3.2 止血：.sqlite 走下载门（云端 integrity + 本地 WAL 配套 + 覆盖前快照）
      const isSqlite = livePath.toLowerCase().endsWith('.sqlite')
      if (isSqlite) {
        const gate = await gateSqlitePayload(livePath, remoteBuf, eff && eff.logger, stamp)
        if (!gate.ok) { failed.push({ path: p.remotePath, error: gate.reason }); continue }
      }
      await atomicWriteFile(livePath, remoteBuf)
      if (isSqlite) {
        // 走到这里 wal 必为空或不存在（门②已拦非空）；清残留 shm/wal 防跨版本错位。
        // Windows 下宿主还开着文件时 rm 会失败——忽略（空 wal 无害，宿主 recovery 会重建）。
        try { await fsP.rm(livePath + '-shm', { force: true }) } catch {}
        try { await fsP.rm(livePath + '-wal', { force: true }) } catch {}
      }
      applied.push(p.remotePath)
    } catch (e) { failed.push({ path: p.remotePath, error: String(e && e.message) }) }
  }
  return {
    applied: applied.length,
    blocked: plan.filter(p => p.action === 'block').length,
    appliedPaths: applied, failed,
  }
}

// ── Conflict-resolution action button: in-process agent (same channel as
//    skills-management share-run). The agent operates the shadow repo's git
//    directly + merges the PR via REST. Only this step needs semantic
//    judgement — everything deterministic stayed in the CLI. ──

const CONFLICT_PROMPT_ZH = [
  '请解决 dsh-sync 同步仓库的冲突 PR，使该 PR 可被合并，然后合并它。',
  '',
  '## 关键信息',
  '- 同步仓库：{{repoUrl}}（GitCode，API base = https://api.gitcode.com）',
  '- 本地工作树（影子仓库）：{{shadowDir}}（需 checkout 到冲突分支 {{branch}}）',
  '- PR 编号：#{{prNumber}}',
  '- 访问令牌：{{token}}（下方步骤直接用此字符串，不要 printenv、不要回显明文）。',
  '',
  '## 工具限制（硬性）',
  '- 只允许使用 bash（git/curl 命令）和 HTTP 请求工具。',
  '- **严禁**使用任何 return / deliver / 投递 / IM 文件类工具（如 dsh_im_return_file）。不要把任何文件“投递”或“返回”出去。',
  '- **不要读取 ~/.dsh/settings.yaml**——token 已在上方给你，别碰配置文件。',
  '- token 是敏感凭据，任何输出、日志、结果里都不要回显其明文。',
  '',
  '## 执行步骤',
  '1. token 已在上方「访问令牌」行给出，后续步骤直接用该字符串（不要 printenv）。',
  '2. 在影子仓库内：`cd {{shadowDir}} && git fetch https://oauth2:{{token}}@gitcode.com/<owner>/<repo>.git main`（token 嵌 URL、不落 .git/config），然后 `git checkout {{branch}}`，再 `git merge FETCH_HEAD` 触发冲突。',
  '3. 查看冲突文件：`git diff --name-only --diff-filter=U` 和 `git status`。对每个冲突文件分析两边版本决定取舍或合并（保留两边有效改动；README 等无语义文件取任一即可）。',
  '4. 解决后：`git add -A && git -c user.name=dsh-sync -c user.email=dsh-sync@local commit --no-edit`，再 `git push https://oauth2:{{token}}@gitcode.com/<owner>/<repo>.git HEAD:{{branch}}`。',
  '5. 查 PR 可合并：`curl -s -H "PRIVATE-TOKEN: {{token}}" https://api.gitcode.com/api/v5/repos/<owner>/<repo>/pulls/{{prNumber}}`，确认 mergeable 为 true。',
  '6. 合并：`curl -s -X PUT -H "PRIVATE-TOKEN: {{token}}" -H "Content-Type: application/json" -d \'{"merge_method":"squash"}\' https://api.gitcode.com/api/v5/repos/<owner>/<repo>/pulls/{{prNumber}}/merge`。',
  '7. 完成后输出 PR 网页链接。',
  '',
  '## 注意',
  '- 认证头必须用 PRIVATE-TOKEN（不要用 Authorization: Bearer，GitCode 子资源端点对 Bearer 有 bug 会 404）。',
  '- 不读 settings.yaml；不回显 token；不用投递类工具。',
  '- 若失败先看错误信息，不盲目重试。全程与最终汇报都使用中文。',
].join('\n')

/* [2026-11-12 AI 冲突处理平台化] GitHub/Gitee 通用冲突模板：核心差异是合并进主分支的方式——
   不调平台合并 API（Gitee 强制审查会 405、GitHub squash 需 delete_repo 以外的额外确认），
   改用「主分支已 merge 进 sync 分支 ⇒ sync tip 是 main 后代 ⇒ 直推 main 为 fast-forward」：
   普通 push（非 force），对端领先会被拒并要求重跑第 2 步，零覆盖风险；同时天然绕过 Gitee 审查。
   {{remoteUrl}} 由宿主端 authedUrl(eff.repoUrl, eff.token) 算好传入（token 已嵌 URL）。 */
const CONFLICT_PROMPT_GENERIC = [
  '# dsh-sync 冲突解决（通用平台版）',
  '',
  '## 你要做什么',
  '- 一个同步 PR 存在冲突：两台机器改了同一文件。你要在影子仓库里解决它，把结果合入主分支。',
  '- 只允许使用 bash（git/curl 命令）和 HTTP 请求工具。',
  '- **严禁**使用任何 return / deliver / 投递 / IM 文件类工具（如 dsh_im_return_file）。不要把任何文件“投递”或“返回”出去。',
  '- **不要读取 ~/.dsh/settings.yaml**——token 已在上方给你，别碰配置文件。',
  '- token 是敏感凭据，任何输出、日志、结果里都不要回显其明文。',
  '',
  '## 执行步骤',
  '1. token 已在上方「访问令牌」行给出，后续步骤直接用该字符串（不要 printenv）。',
  '2. 在影子仓库内：`cd {{shadowDir}} && git fetch {{remoteUrl}} {{baseBranch}}`（token 已嵌 URL、不落 .git/config），然后 `git checkout {{branch}}`，再 `git merge FETCH_HEAD`。若提示无冲突（mergeable 误报），直接跳到第 5 步。',
  '3. 查看冲突文件：`git diff --name-only --diff-filter=U` 和 `git status`。对每个冲突文件分析两边版本决定取舍或合并（保留两边有效改动；README 等无语义文件取任一即可）。',
  '4. 解决后：`git add -A && git -c user.name=dsh-sync -c user.email=dsh-sync@local commit --no-edit`，再 `git push {{remoteUrl}} HEAD:{{branch}}`。',
  '5. 合入主分支：`git push {{remoteUrl}} HEAD:{{baseBranch}}`——第 2 步已把主分支 merge 进来，本分支 tip 是主分支的后代，此推送是 fast-forward（**不要用 --force**；若被拒说明对端又有新提交，回到第 2 步重来）。',
  '6. 收尾（可选）：删除远端同步分支 `git push {{remoteUrl}} --delete {{branch}}`。',
  '7. 完成后输出 PR 网页链接（若平台有）。',
  '',
  '## 注意',
  '- 本平台 PR 合并由主分支直推完成，**不要调用平台合并 API**。',
  '- 不读 settings.yaml；不回显 token；不用投递类工具。',
  '- 若失败先看错误信息，不盲目重试。全程与最终汇报都使用中文。',
].join('\n')

function substituteParams(template, params) {
  let out = template
  for (const [key, value] of Object.entries(params)) {
    out = out.split(`{{${key}}}`).join(String(value))
  }
  return out
}

// ── AI align action button: semantic merge of files both sides changed.
//    Deterministic reconcile (remote-only pull-back) already ran in the host
//    before this prompt is built; the agent only does the semantic judgement
//    on the reported both-modified files, then triggers a normal sync and
//    falls back to conflict resolution if a PR still can't merge. ──

const ALIGN_PROMPT_ZH = [
  '请执行 dsh-sync 的「AI 智能对齐」：把本机与远端都改过的文件做语义合并，然后触发一次同步完成推送。',
  '',
  '## 路径信息',
  '- 影子仓库（git 工作树，只读用于取版本）：{{shadowDir}}',
  '- 本机 live 同步根：',
  '  - 技能（dsh）：{{skillsDsh}}',
  '  - 技能（agents）：{{skillsAgents}}',
  '  - 会话：{{sessions}}',
  '  - 设置文件：{{settingsFile}}',
  '  - 插件清单：{{profiles}}',
  '- 影子路径 → live 路径映射：`skills/dsh/**` → 技能（dsh）根；`skills/agents/**` → 技能（agents）根；`skills/.skill-lock.json` → agents 根下 `.skill-lock.json`；`sessions/**` → 会话根；`settings/settings.yaml` → 设置文件；`plugins/**` → 插件清单根。',
  '- 备份目录：{{backupDir}}（改动前把 live 原文件按影子相对路径复制进去）',
  '- 本机 dsh web 地址：{{apiBase}}（用它触发同步，不需要令牌）',
  '- 访问令牌：{{token}}（仅兜底直接调 GitCode API 时用，严禁回显）',
  '',
  '## 待合并文件（两边都改过，共 {{fileCount}} 个）',
  '{{fileList}}',
  '每个文件的三个版本：本机版直接读 live 路径；远端版 `git -C {{shadowDir}} show FETCH_HEAD:<影子路径>`；共同基线 `git -C {{shadowDir}} show {{lastSynced}}:<影子路径>`（可能不存在）。',
  '**基线以文件清单里标注的「该文件基线」为准**（可能与全局基线不同——未解决冲突的文件基线固定在首次发现冲突时，不随后续同步前进）。若「远端版」与「该文件基线」相同，说明远端没有新改动：该文件直接保留本机版即可。',
  '',
  '## 规则（硬性）',
  '1. 只允许修改上面清单里的 live 文件；**不得删除**任何 live 文件或远端独有内容；不准碰同步根之外的文件。',
  '2. 动手前把每个 live 原文件备份到 {{backupDir}}（保持影子相对路径的子目录结构）。',
  '3. 文本文件（.md/.json/.yaml/.yml/明文 .jsonl）做三方语义合并，保留两边有效改动。技能/专家目录：两边各自新增的文件取并集（都保留），仅同名文件才合并内容。',
  '4. settings.yaml 逐键保留双方；本机路径/机器相关字段以本机为准；任何 token/apiKey/密钥字段保留两边但**严禁在输出中回显密钥值**。',
  '5. 二进制或压缩文件（.zst/.gz 及 session 日志二进制）不合并，保留本机版，在汇报里列出。',
  '6. 只允许使用 bash 与 HTTP 请求工具；严禁使用 return/deliver/投递/IM 文件类工具；不要 printenv；令牌不得出现在任何输出或提交信息里。',
  '7. 合并完成后上传本机结果：`curl -s -X POST {{apiBase}}/dsh-sync/api/upload`，等待返回 JSON。',
  '8. 再查状态：`curl -s {{apiBase}}/dsh-sync/api/status`。若 pendingConflict 非空（仍有冲突 PR）：在影子仓库 `git fetch https://oauth2:<令牌>@gitcode.com/<owner>/<repo>.git <分支>` → checkout 该分支 → `git merge FETCH_HEAD` → 按上述规则解冲突 → `git add -A && git -c user.name=dsh-sync -c user.email=dsh-sync@local commit --no-edit` → push 回该分支 → 调 GitCode API 合并 PR（头用 `PRIVATE-TOKEN: <令牌>`，不要用 Authorization: Bearer；`PUT /repos/<owner>/<repo>/pulls/<编号>/merge`，body `{"merge_method":"squash"}`）。',
  '9. 全程使用中文。最后汇报：备份了哪些文件、每个文件怎么合并的、同步触发结果、PR 编号与链接（若有）。',
  '',
  '若待合并文件清单为空，跳过合并直接执行第 7 步，并汇报同步结果。',
].join('\n')

// ── Remote align: from the browse-remote dialog, when the user picks files
//    from another machine's backup and chooses "AI 对齐" instead of wholesale
//    pull. Two-way merge (remote version from refs/dshsync/browse vs local
//    live), no sync baseline — unlike the sync-flow align which is three-way. ──

const REMOTE_ALIGN_PROMPT_ZH = [
  '请执行 dsh-sync 的「远端对齐」：把用户从其他机器备份中选中的文件与本机当前版本做语义合并，保留两边有效配置，写入本机 live。',
  '',
  '## 路径信息',
  '- 影子仓库（git 工作树，用于取远端版本）：{{shadowDir}}',
  '- 浏览 ref：refs/dshsync/browse（远端版本通过 `git -C {{shadowDir}} show refs/dshsync/browse:<影子路径>` 获取）',
  '- 本机 live 同步根：',
  '  - 设置文件：{{settingsFile}}',
  '  - 插件清单：{{profiles}}',
  '- 备份目录：{{backupDir}}（改动前把 live 原文件复制进去，保持影子相对路径的子目录结构）',
  '- 本机 dsh web 地址：{{apiBase}}（用它触发同步，不需要令牌）',
  '',
  '## 待合并文件（共 {{fileCount}} 个）',
  '{{fileList}}',
  '',
  '每个文件的两个版本：',
  '- 远端版（其他机器）：`git -C {{shadowDir}} show refs/dshsync/browse:<影子路径>`',
  '- 本机版：直接读上面清单里标注的 live 路径',
  '',
  '## 规则（硬性）',
  '1. 只允许修改上面清单里的 live 文件；不准碰同步根之外的文件。',
  '2. 动手前把每个 live 原文件备份到 {{backupDir}}。',
  '3. settings.yaml（YAML）：逐键合并，保留两边所有 provider/model/credential 配置；本机路径/机器相关字段以本机为准；token/apiKey/密钥字段保留两边值但**严禁在输出中回显密钥值**。',
  '4. 插件清单（package.json 等 JSON）：并集合并 dependencies，保留两边所有插件条目；版本冲突取较新者。',
  '5. 只允许使用 bash 与 HTTP 请求工具；严禁使用 return/deliver/投递/IM 文件类工具；不要 printenv。',
  '6. 合并完成后上传本机结果：`curl -s -X POST {{apiBase}}/dsh-sync/api/upload`。',
  '7. 全程使用中文。最后汇报：备份了哪些文件、每个文件怎么合并的、同步触发结果。',
].join('\n')

// apiproxy client: dsh web 的 /api HTTP RPC（web 客户端同款），创建主对话级 session。
// 关键区别：apiproxy session/create 建的是 web 主对话级 agent（agentPreset=standard
// + dsh-base 全工具，含 bash）；而 agents.create 子 agent 是精简 scope（无 bash）。
// 故 conflict/align 走 apiproxy 不走 agents.create。base URL 可由 DSH_WEB_URL 覆盖。
//
// dsh 0.1.2-rc.1 两处 wire breaking（真机联调实证，2026-09-08）：
// ① BrowserAuth 上线：/api 无凭证一律 401——须先 GET authenticatedUrl（303 铸
//    dsh-auth-* cookie），后续请求带 Cookie 头；token 只认 GET /，?token= 直上 /api 无效。
// ② RPC 端点从点号（session.create）改成斜杠两段式（session/create，与 typert
//    namespace/method 对应），payload 必须包成 {args:{request:…}}；0.1.1-rc.2 仍是
//    点号 + 平铺 payload，404 时回退重试。cookie 由宿主 connection 服务铸造。
const APIPROXY_BASE = process.env.DSH_WEB_URL || 'http://127.0.0.1:3080'
let connectionSvcRef = null
let authedUrlCache = null
let cookieCache = null

async function mintCookie() {
  if (!authedUrlCache && connectionSvcRef && typeof connectionSvcRef.authenticatedUrl === 'function') {
    try { authedUrlCache = connectionSvcRef.authenticatedUrl(APIPROXY_BASE) } catch { authedUrlCache = null }
  }
  if (!authedUrlCache) return null
  let setCookies = []
  try {
    const r = await fetch(authedUrlCache, { redirect: 'manual' })
    setCookies = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : []
  } catch { return null }
  for (const sc of setCookies) {
    const pair = String(sc).split(';')[0]
    if (pair && pair.includes('=')) { cookieCache = pair; return cookieCache }
  }
  return null
}

async function apiproxyCall(methodSlash, request, cookie) {
  const rpcId = 'dshsync-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  const r = await fetch(`${APIPROXY_BASE}/api/${methodSlash}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify({ type: 'client-request', rpcId, method: methodSlash, payload: { args: { request } } }),
  })
  if (r.status === 401) return { unauthorized: true }
  if (r.status === 404) return { notFound: true }
  const j = await r.json().catch(() => ({}))
  return { res: j.result, raw: JSON.stringify(j).slice(0, 200) }
}

// 0.1.1-rc.2 回退：点号端点 + 平铺 payload、无认证
async function apiproxyLegacy(dotted, request) {
  const rpcId = 'dshsync-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  const r = await fetch(`${APIPROXY_BASE}/api/${dotted}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method: dotted, payload: request }),
  })
  const j = await r.json().catch(() => ({}))
  return j.result
}

async function apiproxy(methodSlash, request) {
  let out = await apiproxyCall(methodSlash, request, cookieCache)
  if (out.unauthorized) out = await apiproxyCall(methodSlash, request, await mintCookie())
  if (out.unauthorized) throw new Error(`apiproxy ${methodSlash}: dsh web 认证失败（无法铸造 BrowserAuth cookie；需要 dsh ≥0.1.2 的 connection.authenticatedUrl）`)
  if (out.notFound) {
    const res = await apiproxyLegacy(methodSlash.replace('/', '.'), request)
    if (!res || !res.ok) throw new Error(`apiproxy ${methodSlash} 失败: ` + JSON.stringify(res || out.raw).slice(0, 200))
    return res.value
  }
  const res = out.res
  if (!res || !res.ok) throw new Error(`apiproxy ${methodSlash} 失败: ` + JSON.stringify((res && res.error) || out.raw || {}).slice(0, 200))
  return res.value
}

async function runAgentViaApiproxy({ prompt, dir, job, sessions, logger, token }) {
  // token 经 prompt 内联（{{token}}）--apiproxy 主对话级 session 的 bash 是 host-plane
  // executor，不继承 dsh web 进程的 process.env，故不能像 headless spawn 那样 env 注入
  try {
    // 1. 创建主对话级 session（有 bash）+ 发 prompt（0.1.2-rc.1：斜杠端点 + args 包裹）
    const created = await apiproxy('session/create', { cwd: dir })
    const sessionId = created && created.sessionId
    if (!sessionId) throw new Error('session/create 未返回 sessionId')
    job.sessionId = sessionId
    await apiproxy('session/prompt', {
      requestId: 'dshsync-' + randomUUID(),
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: prompt }],
    })
    // 2. events 泵：ctx.sessions.get(sessionId) 同进程读活会话 events，300ms 取新。
    //    优先 snapshotEvents()（事件 spill 后 .events 可能非数组，参考 dsh-session-title）
    let session
    try { session = sessions.get(sessionId) } catch (e) { throw new Error('ctx.sessions.get(' + sessionId + ') 失败: ' + (e && e.message)) }
    const seen = new Set()
    const liveLine = (text) => { job.output = (job.output + text).slice(-CONFLICT_RUN_OUTPUT_CAP) }
    let finished = false
    const pump = () => {
      let evs = []
      try {
        if (session && typeof session.snapshotEvents === 'function') evs = session.snapshotEvents() || []
        else if (session && Array.isArray(session.events)) evs = session.events
      } catch { evs = [] }
      if (!Array.isArray(evs)) evs = []
      for (const ev of evs) {
        const seq = ev.seq
        if (seq != null && seen.has(seq)) continue
        if (seq != null) seen.add(seq)
        const d = ev.data || ev
        const ty = ev.type
        if (ty === 'assistant/chunk' && d.chunk && d.chunk.type === 'text' && d.chunk.text) liveLine(d.chunk.text)
        else if (ty === 'tool/call') {
          const args = d.arguments || d.input || {}
          const cmd = (args && typeof args === 'object' ? (args.command || JSON.stringify(args)) : String(args))
          liveLine('\n[tool] ' + (d.name || '?') + ' ' + String(cmd).slice(0, 200) + '\n')
        }
        else if (ty === 'tool/result') {
          let rc = ''
          const msg = d.message || d
          const outer = (msg && Array.isArray(msg.content)) ? msg.content : (Array.isArray(d.content) ? d.content : [])
          for (const it of outer) {
            const inner = it && it.content
            if (Array.isArray(inner)) { for (const x of inner) { if (x && x.text) rc += x.text } }
            else if (typeof inner === 'string') rc += inner
          }
          if (rc) liveLine('-> ' + rc.slice(0, 240) + '\n')
        }
        else if (ty === 'turn/end') finished = true
      }
    }
    const timer = setInterval(pump, 300)
    if (typeof timer.unref === 'function') timer.unref()
    // 3. 等跑完（turn/end）或超时
    const deadline = Date.now() + CONFLICT_RUN_TIMEOUT_MS
    await new Promise((resolve) => {
      const wait = setInterval(() => { if (finished || Date.now() > deadline) { clearInterval(wait); resolve() } }, 500)
      if (typeof wait.unref === 'function') wait.unref()
    })
    clearInterval(timer); pump()
    job.status = finished ? 'done' : 'error'
    job.code = finished ? 0 : 1
    if (!finished) job.output += '\n[超时未完成]'
  } finally {
    if (typeof job.onFinish === 'function') { try { job.onFinish() } catch {} }
  }
  return job
}

function createAgentRunJob({ prompt, dir, jobs, logger, sessions, token, onFinish }) {
  const id = 'ag' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
  const job = { id, status: 'running', startedAt: new Date().toISOString(), dir, output: '', code: null, onFinish }
  jobs.set(id, job)
  // 走 apiproxy 创建主对话级 session（standard preset + dsh-base 全工具，含 bash），
  // 不是 agents.create 子 agent（精简无 bash）。token 注入 prompt，events 经 ctx.sessions.get 流式读。
  if (!sessions || typeof sessions.get !== 'function') {
    job.status = 'error'
    job.output = 'sessions 服务不可用（动态 ctx.inject 失败）'
    if (typeof onFinish === 'function') { try { onFinish() } catch {} }
    return job
  }
  runAgentViaApiproxy({ prompt, dir, job, sessions, logger, token })
    .catch(e => { job.status = 'error'; job.output = (job.output + '\n' + String(e && e.message)).slice(-CONFLICT_RUN_OUTPUT_CAP) })
  return job
}

module.exports = {
  name: 'dsh-sync',
  inject: ['webServer', 'settings', 'connection'],
  Config,
  __internals: { syncSpec, defaultRoots, parseRepoUrl, detectPlatform, platformRequest, authedUrl, mirrorLiveToShadow, resolveLivePath, copyTree, gitExec, contentSignature, treeSignature,acquireLock, checkRepoPrivate, gitcodeRequest, ensureShadowRepo, shadowRepoHealthy, recloneShadowRepo, gitFetchWithHeal, clearStaleGitLock, REPO_CORRUPTION_RE, GIT_LOCK_RE, runPush, runPull, reconcileRemote, gitCurrentCommit, atomicWriteFile, DEFAULT_SYNC_SETTINGS, CONFLICT_PROMPT_ZH, CONFLICT_PROMPT_GENERIC, ALIGN_PROMPT_ZH, REMOTE_ALIGN_PROMPT_ZH, substituteParams, strategyForPath, STRATEGY_VALUES, snapshotMirrorSpec, sanitizeSnapshotName, pruneLocalSnapshots, promoteSnapshotToCloud, gateSqlitePayload, pruneCloudExtras, pruneLocalOnlySessions, walCheckpointTruncate, safeSqliteLanding, sqliteLandingCleanup,
    // remote backup browser（导出供测试）
    BROWSE_REF, logicalSpec, parseRemotePath, categoryForLogical, pullSafety, parseLsTree, fetchBrowseRef, browseRemote, browseRemoteTree, expandToBlobs, planRemotePull, applyRemotePullPlan,
    // 完整性门（导出供测试：好/坏样本回归）
    gateSessionPayload, scanZstdFrames, sqliteHealthy, sqliteHealthyBuf, selfHealSqlitesOnBoot, rebuildCloudRepoIfBloated, forceRebuildCloudRepo, gitExecOut, REBUILD_WARNING_RE,
    // part 链工具（导出供测试）
    listSessionParts, concatSessionParts, readSessionBuf, upsertSessionToShadowParts, pushWithSelfHeal, gcIfBloated, packOrphanStats, assembleSessionBufFromRev, dirSizePackMb,
    SESSION_PART_PREFIX, SESSION_PART_MAX, partFileName,
    // apiproxy（导出供测试：mock fetch 驱动 wire 形态回归）
    apiproxy, apiproxyCall, apiproxyLegacy, mintCookie,
    // profile 持久化（导出供测试：writeProfileFileSync、activeProfileDir）
    writeProfileFileSync, activeProfileDir,
    __setConnection(svc) { connectionSvcRef = svc }, __resetApiproxyCache() { authedUrlCache = null; cookieCache = null },
    syncSettingsSchema, Config, parseLegacySettingsYaml, __seedLegacyYaml },

  apply(ctx, config = {}) {
    const dh = dshHome()
    const syncDir = join(dh, 'dsh-sync')
    const repoDir = join(syncDir, 'repo')
    const stateFile = join(syncDir, 'state.json')
    const lockFile = join(syncDir, '.lock')

    // ── 0.1.7 settings 接线 ──
    // 命名空间必须匹配 /^[a-z][a-z0-9-]*$/ —— 点号形式会被 settings 写入通道拒绝
    const SYNC_SETTINGS_NS = 'dsh-sync'
    const baseSettings = () => {
      const cfg = (config.sync && typeof config.sync === 'object') ? config.sync : {}
      const base = { ...DEFAULT_SYNC_SETTINGS }
      // 0.1.7 config 回写/投影可能给出 null 等异常值：类型不对就走默认，别让同步链路崩掉
      for (const key of Object.keys(base)) {
        const v = cfg[key]
        if (v === undefined || v === null) continue
        if (typeof base[key] === typeof v) base[key] = v
      }
      if (typeof config.repoUrl === 'string' && config.repoUrl !== '') base.repoUrl = config.repoUrl
      return base
    }
    /* ── [2026-11-03 启动自愈] 本机 sqlite 损坏 + 影子仓副本健康 → 同步换好库 ──
       必须在 apply 早期同步执行：此刻 session-kit 尚未打开库、WAL 空窗，是唯一
       能安全覆盖主库的时刻。数据源=本地影子仓基线（不依赖网络，毫秒级）。
       坏库三件套先备份到 dsh-sync/rescue/<stamp>/，绝不静默丢数据。 */
    try {
      const cfgHeal = baseSettings()
      if (cfgHeal.syncMemory || cfgHeal.syncKnowledge) {
        selfHealSqlitesOnBoot(cfgHeal, defaultRoots(dh), { repoDir, syncDir, logger: ctx && ctx.logger })
      }
    } catch { /* 自愈失败不阻塞启动 */ }
    const settingsOverrides = {} // 进程内兜底：写回缺席/失败时保本次运行一致
    function readDescriptor() {
      try {
        if (!ctx.settings || typeof ctx.settings.describe !== 'function') return null
        return ctx.settings.describe().find((x) => x.ns === SYNC_SETTINGS_NS) || null
      } catch { return null }
    }
    let liveSettings = {} // settings 文档实时值（document-updated 事件驱动刷新）
    // apply 时 loader 可能尚未就绪（describe 投影里还没有本插件条目），间隔重试
    let liveSeen = false
    function refreshLive(attempt = 0) {
      const d = readDescriptor()
      if (d) {
        if (!liveSeen) try { ctx.logger.info(`dsh-sync: settings 文档投影就绪`) } catch {}
        liveSeen = true
        if (d.value && typeof d.value === 'object') liveSettings = d.value
        return
      }
      if (attempt < 15) setTimeout(() => { refreshLive(attempt + 1) }, 2000).unref?.()
    }
    refreshLive()
    const syncSettings = () => {
      const doc = (liveSettings && typeof liveSettings === 'object') ? liveSettings : {}
      const docSync = (doc.sync && typeof doc.sync === 'object') ? doc.sync : {}
      return { ...baseSettings(), ...docSync, ...settingsOverrides }
    }

    // 一次性迁移：dsh 0.1.7 把全局 settings.yaml 改名 settings.yaml.imported，
    // dsh-sync 节（旧版平铺形态）因插件当时尚未导出 Config 而没能迁进 profile，
    // 私仓 repoUrl/token 与各开关就此丢失。仅在“本 profile 从未写回过”且当前值
    // 仍为全新默认时执行一次；之后值落在 profile patch 里，本函数自然短路。
    let migrationSettled = false
    async function migrateLegacySyncSettings(attempt = 0) {
      if (migrationSettled) return
      try {
        const descriptor = readDescriptor()
        if (descriptor && descriptor.user && typeof descriptor.user === 'object' && Object.keys(descriptor.user).length > 0) { migrationSettled = true; return }
        const cur = syncSettings()
        const pristine = Object.keys(DEFAULT_SYNC_SETTINGS).every((k) => cur[k] === undefined || cur[k] === DEFAULT_SYNC_SETTINGS[k])
        if (!pristine) { migrationSettled = true; return }
        const section = parseLegacySettingsYaml(readLegacyYaml())
        if (!section) { migrationSettled = true; return }
        const values = {}
        for (const k of Object.keys(DEFAULT_SYNC_SETTINGS)) {
          const v = section[k]
          if (v === undefined) continue
          if (typeof DEFAULT_SYNC_SETTINGS[k] === 'boolean' && typeof v === 'boolean') values[k] = v
          else if (typeof DEFAULT_SYNC_SETTINGS[k] === 'number' && typeof v === 'number' && Number.isFinite(v)) values[k] = v
          else if (typeof DEFAULT_SYNC_SETTINGS[k] === 'string') values[k] = String(v)
        }
        if (Object.keys(values).length === 0 || Object.keys(values).every((k) => values[k] === DEFAULT_SYNC_SETTINGS[k])) { migrationSettled = true; return }
        if (ctx.settings && typeof ctx.settings.update === 'function') {
          try {
                // 延后构建：启动期有竞态，等用户真正保存时再建（见 ensureConfig）
                await ensureConfig()
                if (!Config) throw new Error("Config 仍不可用: " + (configError || "Schema 为 null"))
            await ctx.settings.update(SYNC_SETTINGS_NS, { sync: values })
            migrationSettled = true
            refreshLive()
            try { ctx.logger.warn(`dsh-sync: 已从 settings.yaml.imported 迁移同步设置到 profile`) } catch {}
            return
          } catch { /* loader 未就绪 → 走重试 */ }
        }
      } catch { /* 迁移失败不影响主流程 */ }
      if (attempt < 15) setTimeout(() => { migrateLegacySyncSettings(attempt + 1) }, 2000).unref?.()
    }
    migrateLegacySyncSettings()

    // settings 文档变更（dsh 自动生成的设置页、本插件面板写回）刷新实时值
    try {
      if (ctx.on && typeof ctx.on === 'function') {
        ctx.effect(() => {
          const off = ctx.on('settings/document-updated', (ns) => {
            if (ns !== SYNC_SETTINGS_NS) return
            const d = readDescriptor()
            if (d && d.value && typeof d.value === 'object') liveSettings = d.value
          })
          return () => { try { off() } catch {} }
        }, 'dsh-sync: settings watch')
      }
    } catch { /* 事件订阅不可用：写回后靠 settingsOverrides 维持本次运行 */ }

    // ── State (instanceId + lastSyncedCommit + lastResult) ──
    let state = { instanceId: undefined, lastSyncedCommit: undefined, lastSyncAt: undefined, lastResult: undefined, cloudSnapshots: [], lastAutoSnapshotDate: undefined, lastCloudSessions: undefined }
    const stateLoaded = fsP.readFile(stateFile, 'utf8').then(raw => {
      try { Object.assign(state, JSON.parse(raw)) } catch {}
    }).catch(() => {})
    // first boot: mint a stable instance id (hostname + short uuid). Persisted,
    // never synced (it lives outside the shadow tree).
    stateLoaded.then(async () => {
      if (!state.instanceId) {
        state.instanceId = `${String(hostname() || 'host').split('.')[0].slice(0, 16)}-${randomUUID().slice(0, 8)}`
        try { await fsP.mkdir(syncDir, { recursive: true }); await fsP.writeFile(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 }) } catch {}
      }
    })
    const saveState = async () => {
      try { await fsP.mkdir(syncDir, { recursive: true }); await fsP.writeFile(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 }) } catch {}
    }

    // 本地快照：把快照范围的 live 内容镜像到 ~/.dsh/dsh-sync/snapshots/<名字>/
    const createLocalSnapshot = async (eff, name) => {
      const spec = snapshotMirrorSpec(eff, defaultRoots(), state.instanceId, name)
      await mirrorLiveToShadow(spec, syncDir)
      // 写一份时间戳元数据：列表读它显示创建时间，不依赖文件系统 birthtime
      //（birthtime 在拷贝/同步后会变，跨设备也不一致）。
      const snapDir = join(syncDir, 'snapshots', name)
      try { await fsP.writeFile(join(snapDir, '.snap-created'), new Date().toISOString(), 'utf8') } catch { /* 元数据失败不影响快照 */ }
      return snapDir
    }

    // 旧 runSync（reconcile→push→pull 双向链）已退役。只保留上传/下载两个方向，
    // AI 对齐仍需的只读对账在 /align/run 内显式调用，不再夹带自动上传或下载。
    const activeDirections = new Set()
    const alignState = { active: false }

    // ── 上传：本地 → 云（单向） ──
    const runUpload = async (eff) => {
      // [converge 2026-10-20] 上传的收敛账目（sessions 组收敛时写入，返回给 UI）
      let convergeNote = null
      // [fix 2026-10-20] size-skip 分支（else 侧）裸用 skipped.push —— 该变量
      // 只在 runDownload 里定义，这里从未声明过，签名完全相同时上传直接
      // ReferenceError（同款病灶，今天在 converge 注入处先炸了一次）。
      const skipped = []
      // 残留 index.lock 清理：上传按钮走本函数（非 runPush），上次上传被强杀会留下锁，
      // 之后 git add 必报 "remove the file manually"（手机 2026-10-09 复现）。
      // 本函数被调用前已持有 sync .lock，此刻的 git 锁必是残留，安全删。
      await clearStaleGitLock(repoDir)
      const remote = await ensureShadowRepo(eff.gitBinary, eff, repoDir)
      const spec = syncSpec(eff, defaultRoots(), state.instanceId)
      /* [极速短路 2026-10-26] 手机实测20秒拆解：git fetch 2s + reset 7s + add 4s + status 4s
         ——「无变化上传」的 15s 全花在 git 层全仓碾压 13195 文件（手机存储慢，电脑 NVMe 无感）。
         修法：git 对齐之前先做纯文件系统对比，一致则整个 git 层跳过（fetch/reset/add/commit/push
         全免），直接报「无变化」。
         ⚠️ 第一版的雷（实测抓出）：直接用 treeSignature 对比 sessions 组——它把本机的
         【子代理会话目录】（无 session- 前缀）和 .sessions-trash 也算进签名，而这些
         上传过滤器（final-A）从不传 → 影子仓永远少一截 → 签名永不相等 → 短路永不触发。
         修法 v2：sessions 组用【上传同口径】的专用对比——只比 session- 前缀目录下的
         zstd 文件（size,mtime）指纹；子代理/trash/备份杂物一律不计（它们不上云）。
         其他组（skills/knowledge/memory/plugins）无此过滤，继续用 treeSignature。
         ⚠️ 诚实边界：多机并发时另一端可能推了新东西而本机 sessions 恰好没变 → 本轮跳过后
         云端新内容要等下一轮「本机有变化」时才对齐——下载永远不受影响（它有自己的流程），
         上传语义本来就是「以本机为准」，晚一轮对齐无害。 */
      try {
        /* [差量化路线 §A 9999.9.46] 会话账本全命中判定：本机全部会话 .zstd 的 (size,mtime)
           与账本（state.sessionsLaneBook，上轮上传成功时落盘）全同 → sessions 组视为未变。
           为什么需要它：C 形态影子侧只有 session.v4.jsonl（.zstd 已互斥清理），
           sessionsSignatureForUpload 只统计 .zstd/.part* → 签名永不相等 → 极速短路
           在 C 形态下从不触发，每轮白跑 git 层（手机 fetch+reset+add ≈ 13s）。
           诚实边界与原极速短路一致：另一端推了新内容而本机会话恰好没变 → 本轮跳过、
           晚一轮对齐（上传语义=以本机为准，钦定 9.26）；下载不受影响。 */
        const sessionsLaneAllHit = async (root, cloudRoot) => {
          try {
            const book = state.sessionsLaneBook
            if (!book || typeof book !== 'object') return false
            const wsMapUp = await loadWorkspaceMap()
            if (!wsMapUp.length) return false
            let any = false
            for (const m of wsMapUp) {
              let sessUp = []
              try { sessUp = await fsP.readdir(join(root, m.dirName), { withFileTypes: true }) } catch { continue }
              for (const s of sessUp) {
                if (!s.isDirectory() || !s.name.startsWith('session-')) continue
                const stUp = await fsP.stat(join(root, m.dirName, s.name, 'session.v4.jsonl.zstd')).catch(() => null)
                if (!stUp) continue   // 无 .zstd 的目录（异常/子代理残留）不参与判定
                const eUp = book[m.folderKey + '/' + s.name]
                if (!eUp || Number(eUp.size) !== stUp.size || Number(eUp.mtimeMs) !== stUp.mtimeMs) return false
                /* [fix 2026-11-29 组级短路也必须与云端正文对账] 旧实现只比本机指纹 →
                   云端被「删仓重建」清空/被截断后账本仍全命中 → 整组跳过、git 层不跑，
                   云端永久停在旧内容（11-29 实证：5 个会话 live 883/611/1295/918/1180 行
                   vs 云端 212/144/382/508/784；另一端「下载完成但无新内容」）。
                   现要求云端 jsonl 字节数 == 账本 cloudSize；cloudSize 缺失（旧账本）
                   或对不上 → 不短路，走全流程重算（本机为准覆盖）。 */
                const cloudJsonlUp = join(cloudRoot, 'ws', m.folderKey, s.name, 'session.v4.jsonl')
                const cloudStUp = await fsP.stat(cloudJsonlUp).catch(() => null)
                if (!cloudStUp || eUp.cloudSize === undefined || Number(eUp.cloudSize) !== cloudStUp.size) return false
                any = true
              }
            }
            return any
          } catch { return false }
        }
        const sessionsSignatureForUpload = async (root) => {
          /* 与上传循环完全同口径：sessions/<工作区>/<session-*>/session.v4.jsonl.zstd。
             [2026-11-09] 影子仓可能存 part 链：同时统计 .zstd 与 part* 文件（字节数累加、文件数累加）。
             同一会话若同时存在 .zstd 与 parts（混合形态），字节会重复计，但此时 sizes 不会相等 → 不会误触发短路。
             返回 bytes:files 指纹（与 treeSignature 同形状）；目录不存在返回 null。 */
          const { readdirSync, statSync: statSync2 } = require('node:fs')
          let bytes = 0, files = 0, exists = false
          const listWs = () => { try { return readdirSync(root, { withFileTypes: true }) } catch { return null } }
          const wsDirs = listWs()
          if (wsDirs === null) return null
          for (const ws of wsDirs) {
            if (!ws.isDirectory()) continue
            const wsPath = join(root, ws.name)
            let sessDirs = null
            try { sessDirs = readdirSync(wsPath, { withFileTypes: true }) } catch { continue }
            for (const s of sessDirs) {
              if (!s.isDirectory() || !s.name.startsWith('session-')) continue
              const sessPath = join(wsPath, s.name)
              // 先统计 .zstd
              const zst = join(sessPath, 'session.v4.jsonl.zstd')
              try { const st = statSync2(zst); if (st.size >= 1024) { bytes += st.size; files += 1; exists = true } } catch {}
              // 再统计 part* 文件（影子仓 part 链形态）
              try {
                const entries = readdirSync(sessPath)
                for (const e of entries) {
                  if (e.startsWith('session.v4.jsonl.zstd.part')) {
                    try { const st = statSync2(join(sessPath, e)); if (st.size >= 1024) { bytes += st.size; files += 1; exists = true } } catch {}
                  }
                }
              } catch {}
            }
          }
          return exists || true ? `${bytes}:${files}` : null
        }
        let allUnchanged = true
        for (const group of spec) {
          for (const src of group.sources) {
            if (src.file) continue // 单文件组（order/设置）体积小，git 层无感，不短路
            const target = join(repoDir, src.to)
            try {
              if (group.name === 'sessions') {
                /* [差量化 §A] 账本全命中 → sessions 组视为一致（C 形态极速短路的正确口径） */
                if (await sessionsLaneAllHit(src.from, target)) continue
                const sigA = await sessionsSignatureForUpload(src.from)
                const sigB = await sessionsSignatureForUpload(target)
                if (sigA !== sigB) { allUnchanged = false; break }
              } else {
                const sigOpts = { includeFiles: src.includeFiles, excludeDirs: src.excludeDirs, excludeNames: src.excludeNames, followSymlinks: src.followSymlinks }
                const sigA = await treeSignature(src.from, sigOpts)
                const sigB = await treeSignature(target, sigOpts)
                if (sigA === null || sigB === null || sigA !== sigB) { allUnchanged = false; break }
              }
            } catch { allUnchanged = false; break }
          }
          if (!allUnchanged) break
        }
        if (allUnchanged) {
          ctx.logger?.info?.('dsh-sync: 极速短路——本机与影子仓完全一致，跳过 git 层（无变化）')
          return { uploaded: false, nothingToCommit: true, fastPath: true }
        }
      } catch { /* 短路判定失败 → 照常走全流程 */ }
      /* [2026-11-15 抗堵 v1] --depth 1：上传只需要云端基线 tip（覆盖语义+force push 不需要历史）。
         对端 squash 重写后无公共对象，全量 fetch 曾达 48MB；拥塞时段 ~60KB/s 时 14min 必撞旧 10min 超时。
         depth 1 把最坏情况锁死在 tip 快照大小。副作用：影子仓 shallow 化（squash 计数已用 state 兜底）。 */
      try { await gitFetchWithHeal(eff.gitBinary, ['fetch', '--depth', '1', remote, eff.branch], repoDir, eff, ctx.logger) } catch (e) {
        if (!/could ?n[o']?t find|doesn't exist|no such|unborn|empty/i.test(String(e && e.message))) throw e
      }
      /* [skills 退役 2026-10-26] syncSkills=false 后 spec 无 skills 组，但影子仓/云端
         仍躺着历史 skills（手机曾以 true 灌过 200MB）。git add -A 会永远背着它。
         修：上传前清理【本机实例】的 skills 目标目录（幂等；云端随下次 squash 归 1
         从 tree 里自然消失）。放短路之后：短路时不碰（零变化不该有磁盘动作）。 */
      if (eff.syncSkills !== true) {
        try {
          const ownSkills = join(repoDir, `backup/${state.instanceId}/skills`)
          await fsP.rm(ownSkills, { recursive: true, force: true }).catch(() => {})
        } catch { /* 清理失败不拦上传 */ }
      }
      const hasRemote = await gitExec(eff.gitBinary, ['rev-parse', '--verify', 'FETCH_HEAD'], repoDir).then(() => true).catch(() => false)
      if (hasRemote) {
        await gitExec(eff.gitBinary, ['checkout', eff.branch], repoDir).catch(() => {})
        await gitExec(eff.gitBinary, ['reset', '--hard', 'FETCH_HEAD'], repoDir).catch(() => {})
      } else {
        await gitExec(eff.gitBinary, ['checkout', '-b', eff.branch], repoDir).catch(() => {})
      }
      for (const group of spec) {
        for (const src of group.sources) {
          const target = join(repoDir, src.to)
          /* 2026-10-14 合并式上传：这里原来无条件 rm(target) —— sessions 组的 target
             是共享的 `sessions/`，一删就把云端其他机器的会话（如手机「手机专属」工作区
             及其全部对话）整组抹掉。现在只删**本机实例独有**的 backup/<instance>/…，
             共享路径走合并（下面分支里 standalone 才 rm，merge 只增不删）。 */
          if (group.name === 'sessions' && group.strategy === 'standalone') {
            await fsP.rm(target, { recursive: true, force: true }).catch(() => {})
          }
          if (src.file) {
            /* [2026-11-03 sqlite 上传门] 本机库损坏时拒绝上传（11-03 事故：坏库被镜像
               进影子仓并随 auto-squash 推上云端，手机端旧版无下载门即中招）。
               坏库三件套备份到 dsh-sync/rescue/<stamp>/ 后跳过该文件，其余组照常。 */
            if (/\.sqlite$/i.test(String(src.to))) {
              const hbUp = sqliteHealthy(src.from)
              if (!hbUp.healthy) {
                try {
                  const stampUp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
                  const rescueDirUp = join(syncDir, 'rescue', stampUp)
                  await fsP.mkdir(rescueDirUp, { recursive: true })
                  for (const ext of ['', '-wal', '-shm']) {
                    try { const b = await fsP.readFile(src.from + ext); if (b && b.length) await fsP.writeFile(join(rescueDirUp, src.from.split(/[\\/]/).pop() + ext), b) } catch {}
                  }
                } catch {}
                skipped.push(src.to + ' (本机库损坏，拒绝上传，坏库已备份到 dsh-sync/rescue/)')
                try { ctx.logger?.warn?.('[dsh-sync] sqlite 上传门: ' + src.from + ' integrity 不通过（' + hbUp.detail + '），拒绝上传，坏库已隔离') } catch {}
                continue
              }
            }
            try {
              await fsP.access(src.from)
              await fsP.mkdir(join(target, '..'), { recursive: true })
              /* [2026-11-16 9999.9.43 raw 直进 git·探针定案] sqlite 车道退役 zstd 打包，直接落 raw：
                 探针实测（sqlite-delta-probe.mjs）git thin pack 客户端自动 delta——
                 knowledge 零变化真传 0MB、memory +117 行 0.12MB，比 zstd 整包 11.59/2.79MB
                 省 96-100%，与 patch-from/JSONL 同档而零新协议零依赖；9999.9.42 auto-squash
                 退役后提交链保留旧版 blob = thin pack 永远有 delta 基准，差量永远成立。
                 代价：云端 raw blob 比 .zst 大 2.6 倍，由攒轮数手动删仓重建+gc 体积线兜底。
                 旧 .zst/.sha1 顺手清掉（删除随 commit 传导到云端）；下载端 raw 优先+
                 .zst 解压兼容分支保留不动（云端 tip 仍是旧版 .zst 时照样能拉）。 */
              if (/\.sqlite$/i.test(String(src.to)) && eff.sqliteJsonlLane === true && sqliteJsonl) {
                /* [exp/text-export 9999.9.44-exp.1] C 车道（实验，默认关）：确定序 JSONL 导出，
                   raw/.zst/.sha1 全清——逻辑内容不变时 JSONL 字节相同 → git nothing to commit → 真传 0。 */
                await sqliteJsonl.exportSqliteJsonl(src.from, target + '.jsonl')
                await fsP.rm(target, { force: true })
                await fsP.rm(target + '.zst', { force: true })
                await fsP.rm(target + '.sha1', { force: true })
                /* [2026-11-17 挂账⑤] raw 时代误上云的 -wal/-shm 死文件（云端 memory.sqlite-shm
                   32KB/-wal 0B 长期残留）随 C 形态互斥清理一并移除（删除随 commit 传导）。 */
                await fsP.rm(target + '-wal', { force: true })
                await fsP.rm(target + '-shm', { force: true })
                /* [差量化路线 §B 9999.9.46] 导出成功即留档「本机上次已知云端状态」到
                   lane-state/<库名>.jsonl：下载端差量落地的比对基准（云端 jsonl 相对留档
                   的尾部新增行 → 直接 INSERT 进 live，免全量重建）。原子写；写失败只损失
                   下一轮差量机会（下载端留档缺失自动退回全量重建），不阻断上传。 */
                try {
                  const laneDirUp = join(syncDir, 'lane-state')
                  await fsP.mkdir(laneDirUp, { recursive: true })
                  await atomicWriteFile(join(laneDirUp, String(src.to).split(/[\\/]/).pop() + '.jsonl'), await fsP.readFile(target + '.jsonl'))
                } catch (eLaneUp) { try { ctx.logger?.warn?.('[dsh-sync] lane-state 留档失败（不影响上传）: ' + String((eLaneUp && eLaneUp.message) || eLaneUp).slice(0, 120)) } catch {} }
              } else {
                /* [2026-11-17 挂账③根修 9999.9.44-exp.4] raw copyFile 只拷主文件，-wal 里
                   未合并的写入上不了云（11-17 检验收官记忆两次丢失的根因之一）→ 上传前
                   TRUNCATE checkpoint 把 WAL 合并进主文件，copy 的即完整快照。 */
                if (/\.sqlite$/i.test(String(src.to))) walCheckpointTruncate(src.from)
                await fsP.copyFile(src.from, target)
                if (/\.sqlite$/i.test(String(src.to))) {
                  await fsP.rm(target + '.zst', { force: true })
                  await fsP.rm(target + '.sha1', { force: true })
                  await fsP.rm(target + '.jsonl', { force: true })
                }
              }
            } catch {}
          } else if (group.name === 'sessions') {
            if (group.strategy === 'standalone') {
              await fsP.rm(target, { recursive: true, force: true }).catch(() => {})
            }
            await fsP.mkdir(join(target, 'ws'), { recursive: true })
            /* [2026-11-02 路径归一上传] 目标 = ws/<工作区名编码>/（与 runPush 的 mirror
               同一形态）；本机新版覆盖云端（后来居上），云端独有（他机刚传）不动。 */
            const wsUpMap = await loadWorkspaceMap()
            for (const ws of wsUpMap) {
              const wsTarget = join(target, 'ws', ws.folderKey)
              /* 2026-10-14 上传真覆盖：ws.name 来自本机目录列举 = 本机 lineage 的云端目录。
                 [E线增量 2026-10-25] 工作区级 rm 改为「先建后并」：不再整目录清空，
                 会话级增删改在下面的循环里逐会话处理（无变化的跳过、改动的重灌、
                 云端多余的对账删除走 converge）。其他机器编码的工作区目录不经过
                 这条循环，永远保留（= 唯一例外：工作区对不上时融合）。 */
              await fsP.mkdir(wsTarget, { recursive: true })
              let sessionsUp = []
              try { sessionsUp = await fsP.readdir(join(src.from, ws.dirName), { withFileTypes: true }) } catch {}
              const uploadedIds = new Set()
              for (const s of sessionsUp) {
                if (!s.isDirectory()) continue
                // [final-A] 子代理会话目录不带 "session-" 前缀（DSH 真会话一律带），
                // 它们 UI 上看不见、跨设备同步纯属占地方。只上传真会话。
                if (!s.name.startsWith('session-')) continue
                const sPath = join(src.from, ws.dirName, s.name)
                let filesUp = []
                try { filesUp = await fsP.readdir(sPath) } catch {}
                /* [9999.9.49 精确匹配] 旧 endsWith('.zstd') 会被会话目录里的备份文件
                   （.bak-*.zstd，字母序在真身前）劫持 → 上传解的是备份内容（11-19 实锤：
                   c54ac641 修复后 33 行，云端被写回 15 行断态）。会话主文件名恒定。 */
                const zst = filesUp.find(x => x === 'session.v4.jsonl.zstd')
                if (!zst) continue
                /* [exp.3 会话 JSONL 化] sessionsJsonlLane=true：本地 .zstd 解帧 → 确定序 jsonl 上云。
                   git pack 层自动只传新增行 delta（2026-11-17 用户拍板：所有同步都要 C 方案，
                   会话二进制 blob 不再进历史）。云端旧 .zstd/.part* 互斥清理。
                   门槛=解出 ≥1 行（顺带修掉「新会话内容少被 1KB 门槛跳过不上云」的旧账）。 */
                if (eff.sessionsJsonlLane === true && sessionsJsonl) {
                  try {
                    /* [差量化路线 §A 9999.9.46] 会话级体积短路（E 线 (size,mtime) 对账的 C 形态回归，
                       10-25 f3e8b96 机制在 C 化时丢失）：本地 .zstd 的 (size,mtime) 与账本全同
                       且云端 jsonl 存在 → 整个会话跳过——不解行、不读云端、不算 sha1。
                       账本缺失/文件变过 → 走下方现流程，成功后重记账本。
                       语义对齐 B 车道 (size,mtime) 快路径：本地没变 → 不覆盖云端（云端他机更新
                       不会被本机旧数据冲掉）；本地变了 → 本地为准（9.26 钦定）照常覆盖。 */
                    const bookKeyU = ws.folderKey + '/' + s.name
                    const stZc = await fsP.stat(join(sPath, zst)).catch(() => null)
                    const bookU = (state.sessionsLaneBook && typeof state.sessionsLaneBook === 'object') ? state.sessionsLaneBook[bookKeyU] : null
                    if (stZc && bookU && Number(bookU.size) === stZc.size && Number(bookU.mtimeMs) === stZc.mtimeMs) {
                      const cloudJsonlU = join(wsTarget, s.name, 'session.v4.jsonl')
                      /* [fix 2026-11-29 单会话短路同样必须与云端对账] 旧实现只判「云端文件存在」，
                         云端内容被清空/截断也照样短路（同 A2 的病灶）。改为比对云端 jsonl
                         字节数与账本 cloudSize；对不上就落到下方现流程按本机为准重写。 */
                      const cloudStU = await fsP.stat(cloudJsonlU).catch(() => null)
                      if (cloudStU && bookU.cloudSize !== undefined && Number(bookU.cloudSize) === cloudStU.size) {
                        uploadedIds.add(s.name)
                        continue
                      }
                      /* 只在「账本有 cloudSize 但对不上 / 云端文件消失」时告警；旧账本无 cloudSize
                         属一次性迁移（下方重算后自动回填），不刷屏。 */
                      if (bookU.cloudSize !== undefined) {
                        try { ctx.logger?.warn?.('[dsh-sync] 账本与云端不符，强制重同步 ' + s.name + ': 云端字节=' + (cloudStU ? cloudStU.size : 'missing') + ' 账本=' + bookU.cloudSize) } catch {}
                      }
                    }
                    const lines = sessionsJsonl.sessionZstdLines(join(sPath, zst))
                    if (!lines.length) { skipped.push(s.name + ' (解帧 0 行，跳过)'); continue }
                    /* [exp.5 对齐 B] 单文件体积门对 C 车道生效（jsonl 字节数口径，与 B 段
                       .zstd 的 maxUploadFileMB 同值同语义） */
                    const maxMBJ = Number(eff.maxUploadFileMB) > 0 ? Number(eff.maxUploadFileMB) : 64
                    const jsonlBytes = Buffer.byteLength(lines.join('\n'), 'utf8')
                    if (jsonlBytes > maxMBJ * 1024 * 1024) {
                      ctx.logger?.warn?.(`[dsh-sync] 单文件上传门: ${s.name} jsonl ${(jsonlBytes / 1048576).toFixed(1)}MB > ${maxMBJ}MB，跳过上传`)
                      skipped.push(s.name + ` (jsonl ${(jsonlBytes / 1048576).toFixed(1)}MB > ${maxMBJ}MB)`)
                      continue
                    }
                    const sha1 = sessionsJsonl.sha1Of(lines)
                    const cloudSessJ = join(wsTarget, s.name)
                    const cloudJsonlJ = join(cloudSessJ, 'session.v4.jsonl')
                    let curSha1 = null
                    try {
                      const curText = await fsP.readFile(cloudJsonlJ, 'utf8')
                      curSha1 = sessionsJsonl.sha1Of(jsonlLinesOf(curText))
                    } catch {}
                    if (curSha1 !== sha1) {
                      await fsP.mkdir(cloudSessJ, { recursive: true })
                      /* 互斥清理：云端旧 .zstd 与 part 分片一并移除（C 形态唯一） */
                      for (const f of await fsP.readdir(cloudSessJ).catch(() => [])) {
                        /* [exp.5] session.lock 一并互斥清理：lock 是宿主运行时锁，C 形态云端
                           不该有（raw 时代残留的死 lock 由本清理随 commit 传导清除） */
                        if (f === 'session.v4.jsonl.zstd' || f === 'session.lock' || /^session\.v4\.jsonl\.zstd\.part\d{4}$/.test(f)) { try { await fsP.rm(join(cloudSessJ, f), { force: true }) } catch {} }
                      }
                      await fsP.writeFile(cloudJsonlJ, lines.join('\n'))
                    }
                    /* [差量化 §A] 账本重记：流程走完（无论本轮写没写云端）→ 本地 (size,mtime)
                       ↔ 云端 sha1 已对齐。写失败走 catch 不会到这里=账本不脏。
                       落盘时机=push 成功后的 saveState（4406），push 失败账本不落盘。 */
                    if (stZc) {
                      if (!state.sessionsLaneBook || typeof state.sessionsLaneBook !== 'object') state.sessionsLaneBook = {}
                      /* [fix 2026-11-29] 同时记云端 jsonl 字节数：短路必须拿它对账，
                         只记本地指纹会让「云端被外部清空/截断」永远检测不到。 */
                      const cloudStBook = await fsP.stat(cloudJsonlJ).catch(() => null)
                      state.sessionsLaneBook[bookKeyU] = { size: stZc.size, mtimeMs: stZc.mtimeMs, cloudSha1: sha1, cloudSize: cloudStBook ? cloudStBook.size : jsonlBytes, at: Date.now() }
                    }
                    uploadedIds.add(s.name)
                  } catch (e) { try { ctx.logger?.warn?.('[dsh-sync] 会话 JSONL 上传失败 ' + s.name + ': ' + String((e && e.message) || e).slice(0, 120)) } catch {} }
                  continue
                }
                let st = null
                try { st = await fsP.stat(join(sPath, zst)) } catch {}
                if (!st || st.size < 1024) continue
                // [2026-11-09 体积自愈] 单文件上传门：超限跳过+报错，不炸整轮
                const maxMB = Number(eff.maxUploadFileMB) > 0 ? Number(eff.maxUploadFileMB) : 64
                if (st.size > maxMB * 1024 * 1024) {
                  ctx.logger?.warn?.(`[dsh-sync] 单文件上传门: ${s.name}/${zst} ${(st.size/1048576).toFixed(1)}MB > ${maxMB}MB，跳过上传`)
                  skipped.push(s.name + '/' + zst + ` (${(st.size/1048576).toFixed(1)}MB > ${maxMB}MB)`)
                  continue
                }
                uploadedIds.add(s.name)
                /* [E线增量 2026-10-25] 会话粒度字节对比：云端同会话 zstd 的
                   (size,mtime) 与本地一致 → 整个会话跳过（不删不拷）。
                   无变化上传从「重拷全部会话」降为「stat 全部会话」——
                   本地 IO 与 git blob 双省。不一致才 rm+copyTree 重灌。 */
                const cloudSess = join(wsTarget, s.name)
                const cloudFile = join(cloudSess, zst)
                let cloudSt = null
                try { cloudSt = await fsP.stat(cloudFile) } catch {}
                if (cloudSt && cloudSt.size === st.size && cloudSt.mtimeMs === st.mtimeMs) continue
                /* [2026-11-09 part 感知重构] 使用统一的 upsertSessionToShadowParts，
                   含：相等跳过+清理混入 .zstd、追加写 delta part、重置链、sessionsParts=false 单文件白名单。 */
                await upsertSessionToShadowParts(sPath, cloudSess, eff, ctx.logger)
                continue
              }
              /* [2026-11-02 归一后取消对账删除] ws/<key>/ 是跨机共享目录：本机没有的
                 会话可能是另一台机器刚传的，按「本机删了」处理会误删他机内容。
                 会话删除从此是单机行为（云端不随本机删除而删），跨机对账由
                 converge 的新者赢统一负责。 */
            }
            // [2026-11-05 覆盖·9999.9.26] 手动上传 = 本地为准（纯机械镜像）：镜像后
            // 影子仓 ws/<工作区>/ 里本机没有的会话直接删。无基线、无墓碑、无判断。
            let pruneUpManual = { pruned: 0 }
            try { pruneUpManual = await pruneCloudExtras(repoDir, eff, ctx.logger) }
            catch (e) { try { ctx.logger?.warn?.('dsh-sync: 覆盖(上传): ' + String((e && e.message) || e)) } catch {} }
            // [converge 2026-10-20] 本机目录镜像完、云端 canonical 就位后，就地收敛
            // 云端异 lineage 目录：冗余删 / 缺失救回 / 映射不上保留。
            // 账目记日志 + 并进返回值（runUpload 无 skipped 列表——那是 runDownload
            // 的变量，这里误用会在收敛非零时抛 ReferenceError，2026-10-20 实测翻车）。
            let convergeUp = { converged: 0, rescued: 0, kept: 0 }
            try { convergeUp = await convergeCloudSessions(dshHome(), repoDir, ctx.logger) }
            catch (e) { try { ctx.logger?.warn?.('dsh-sync: converge(upload): ' + String((e && e.message) || e)) } catch {} }
            if (convergeUp.converged || convergeUp.rescued || convergeUp.kept) {
              const line = `云端收敛：删冗余 ${convergeUp.converged}、救回 ${convergeUp.rescued}、保留 ${convergeUp.kept}`
              try { ctx.logger?.info?.('dsh-sync: ' + line) } catch {}
              convergeNote = line
            }
          } else {
             // [size-skip] 源与影子的「总字节数:文件数」一致 → 整组跳过（不删不拷）。
             // 对 skills（12,941 文件 / 76MB）收益最大；体积+文件数双匹配，
             // 误判面远窄于单看时间戳；git 层仍有内容哈希兜底。
             // [2026-10-31 修正] 上面「git 层兜底」的说法不成立：mirror 没拷贝时
             // 影子仓根本没有变化，git 无东西可提交。「总字节数:文件数」签名在
             // 内容变化但总字节数恰好相等时会误判（同日实测：patch.yml +465B 配置块
             // 使本地与影子仓总字节双双 4660B，plugins 组被静默跳过 → 云端停在旧版
             // → 下载端 overwriteOnDownload 把旧版灌回 = 「设置被下载冲掉」）。
             // 因此：小组（≤SMALL_TREE_CONTENT_LIMIT 文件）在字节签名一致时，
             // 再用内容 hash 复核；hash 不同 → 整组重灌（小组文件少，代价可忽略）；
             // hash 也一致才真正跳过。大组维持字节签名（性能不变）。
             const sigOpts = { includeFiles: src.includeFiles, excludeDirs: src.excludeDirs, excludeNames: src.excludeNames, followSymlinks: src.followSymlinks }
             try {
               const sigA = await treeSignature(src.from, sigOpts)
               const sigB = await treeSignature(target, sigOpts)
               if (sigA !== null && sigB !== null && sigA === sigB) {
                 const groupFileCount = Number(String(sigA).split(':')[1] || '0')
                 let trulyUnchanged = true
                 if (groupFileCount > 0 && groupFileCount <= SMALL_TREE_CONTENT_LIMIT) {
                   const hA = await contentSignature(src.from, sigOpts, SMALL_TREE_CONTENT_LIMIT)
                   const hB = await contentSignature(target, sigOpts, SMALL_TREE_CONTENT_LIMIT)
                   if (hA !== null && hB !== null && hA !== hB) {
                     trulyUnchanged = false
                     if (group.name !== 'sessions') {
                       await fsP.rm(target, { recursive: true, force: true }).catch(() => {})
                     }
                     await copyTree(src.from, target, {
                       includeFiles: src.includeFiles,
                       excludeDirs: src.excludeDirs,
                       excludeNames: src.excludeNames,
                       followSymlinks: src.followSymlinks,
                     })
                   }
                 }
                 if (trulyUnchanged) {
                   skipped.push(src.to + ' (体积未变，跳过)')
                   continue
                 }
               }
             } catch { /* 签名失败 → 照常拷贝 */ }
            // [differential] 整组签名不同 → 逐级下钻，只拷有差异的文件，不再全量重拷
            await syncTreeDifferential(src.from, target, {
              includeFiles: src.includeFiles,
              excludeDirs: src.excludeDirs,
              excludeNames: src.excludeNames,
              followSymlinks: src.followSymlinks,
            })
          }
        }
      }
      // 排序/绑定导出：上传按钮走本处理器（非 runPush），必须在此也重写 order 文件——
      // 否则上传的是影子仓库里的陈旧版本（缺 promptBindings 等新字段，实测 2026-10-09）。
      if (eff.syncOrder !== false) {
        try {
          const orderUp = await readWorkspaceOrder()
          if (orderUp && orderUp.workspaces.length) {
            // 2026-10-14 合并而非覆盖（同 runPush：保住云端独有工作区/会话顺序）
            let cloudOrderUp = null
            try { cloudOrderUp = JSON.parse(await fsP.readFile(join(repoDir, ORDER_FILE), 'utf8')) } catch { /* 首同步无此文件 */ }
            await atomicWriteFile(join(repoDir, ORDER_FILE), JSON.stringify(mergeOrder(orderUp, cloudOrderUp), null, 2))
          }
        } catch (e) { try { ctx.logger?.warn?.('dsh-sync: order export(upload): ' + (e && e.message)) } catch {} }
      }
      assertUniqueCloudOwners(await localOwners(join(dshHome(), 'sessions')))
      await gitExec(eff.gitBinary, ['add', '-A'], repoDir)
      let commitOk = false
      try {
        await gitExec(eff.gitBinary, ['-c', 'user.name=dsh-sync', '-c', 'user.email=dsh-sync@local', 'commit', '-m', `upload ${state.instanceId} ${new Date().toISOString()}`], repoDir)
        commitOk = true
      } catch {}
      if (!commitOk) return { uploaded: false, nothingToCommit: true }
      // [2026-11-09 体积自愈] 推送前置体积巡检 + 自动 gc
      await gcIfBloated(eff.gitBinary, repoDir, eff, ctx.logger)
      {
        const pushOutMain = await pushWithSelfHeal(eff.gitBinary, ['push', remote, `HEAD:${eff.branch}`], repoDir, eff, state, ctx.logger)
        await rebuildCloudRepoIfBloated(pushOutMain, eff, repoDir, state, ctx.logger)
      }
      state.lastSyncedCommit = await gitCurrentCommit(eff.gitBinary, repoDir)
      state.lastSyncAt = new Date().toISOString()
      /* [9999.9.9 防再犯] 记录本次上传后云端实际包含的会话全集 → prune 白名单。
         下次下载只删「上次上传时在云端、现在云端没了」的会话；本机新建未上传的
         不在名单里，下载绝不删它。 */
      try {
        const cloudNow = {}
        const wsRoot = join(repoDir, 'sessions', 'ws')
        for (const wk of await fsP.readdir(wsRoot, { withFileTypes: true }).catch(() => [])) {
          if (!wk.isDirectory()) continue
          for (const se of await fsP.readdir(join(wsRoot, wk.name), { withFileTypes: true }).catch(() => [])) {
            if (se.isDirectory() && se.name.startsWith('session-')) cloudNow[se.name] = wk.name
          }
        }
        state.lastCloudSessions = cloudNow
      } catch {}
      /* [2026-11-16 9999.9.42 auto-squash 退役·用户定案「攒N轮以及是否删仓由我手动控制」]
         用户不要历史版本，squash 的唯一意义是摊薄「对端断亲→整包重下」的代价；
         改由设置页「仓库维护」手动删仓重建接管（forceRebuildCloudRepo：
         Compact→删仓→bundle 保险→基线重推），体积超限自动兜底
         （rebuildCloudRepoIfBloated，rebuildAutoEnabled 可关）保留不动。
         uploadsSinceSquash 语义改为「距上次重建上传轮数」：每轮成功上传 +1，
         forceRebuildCloudRepo 重建成功时清零，GET /api/repo/check 暴露
         roundsSinceRebuild 供 UI 维护块显示。 */
      state.uploadsSinceSquash = (Number(state && state.uploadsSinceSquash) || 0) + 1
      await saveState()
      /* [exp.7 用户拍板 11-16 方向+11-17 UI 落地] 攒 N 轮自动删仓重建：触发时机=本轮上传
         刚成功=云端已被拉平（shadow=云端 tip），此刻 DELETE 仓+POST 重建+push HEAD 零数据
         损失（11-16 定案「删仓前先拉平」天然满足）。N>0 才启用，默认 0=关。 */
      const everyN = Number(eff.rebuildEveryUploads) > 0 ? Number(eff.rebuildEveryUploads) : 0
      if (everyN > 0 && (Number(state.uploadsSinceSquash) || 0) >= everyN) {
        try {
          ctx.logger?.info?.(`[dsh-sync] 攒轮重建触发：已连续上传 ${state.uploadsSinceSquash} 轮 ≥ ${everyN}，自动删仓重建（云端已拉平，零数据损失）`)
          const healedRound = await forceRebuildCloudRepo(eff, repoDir, state, ctx.logger, `攒 ${everyN} 轮自动重建`)
          if (healedRound && healedRound.ok) {
            state.uploadsSinceSquash = 0
            await saveState()
          }
        } catch (e) { try { ctx.logger?.warn?.('[dsh-sync] 攒轮自动重建异常（不阻断同步）: ' + String((e && e.message) || e).slice(0, 160)) } catch {} }
      }
      // 无条件清理：原来 prune 只在 snapshotAuto !== false 的分支里，
      // 用户关掉每日自动快照后日常同步就永远不清理 → 上限形同虚设（曾堆到 16 份）。
      try { await pruneLocalSnapshots(join(syncDir, 'snapshots'), eff.snapshotLocalKeep || 30, state.cloudSnapshots) } catch {}
      return { uploaded: true, converge: convergeNote, skipped }
    }

    // ── 下载：云 → 本地（单向，覆盖本地） ──
    const runDownload = async (eff, { force = false } = {}) => {
      /* [2026-11-29 事故修复] 「能不能回滚」只由持久化设置 rollbackGuard 决定，
         客户端 body.force 说了不算。事故形态：客户端临时复选框没落盘 + force 一票
         否决守卫 → 本机领先云端的会话被云端旧版整份覆盖（seq 断口不可逆）。
         现在 force 只负责「整份镜像」的可见语义（删本机独有会话），不再碰 seq 守卫。 */
      const allowRollback = eff.rollbackGuard === false
      if (force && !allowRollback) {
        try { ctx.logger?.warn?.('[dsh-sync] 收到 force 下载，但防回滚保护开启（rollbackGuard=true）：本机领先云端的会话仍不会被覆盖') } catch {}
      }
      // [fix-4] 残留 index.lock 自检：上次上传被强杀时 git 会留下锁，
      // 不处理的话后面 reset --hard 必失败——而老代码把那句失败吞了，
      // 于是出现「下载完成」但仓库没更新的假成功。
      try {
        const lockFile = join(repoDir, '.git', 'index.lock')
        const lst = await fsP.stat(lockFile)
        const ageMs = Date.now() - lst.mtimeMs
        if (ageMs > 5 * 60 * 1000) {
          await fsP.unlink(lockFile)
          ctx.logger?.warn?.('dsh-sync: 清理残留 index.lock（' + Math.round(ageMs / 60000) + ' 分钟未释放，判定为上次中断遗留）')
        } else {
          throw new Error('影子仓库被 git 占用（index.lock 存在 ' + Math.round(ageMs / 1000) + ' 秒）。请稍等片刻或重启 DSH 后重试，不要强杀正在同步的进程。')
        }
      } catch (e) {
        if (e && e.code === 'ENOENT') { /* 无锁，正常 */ }
        else if (e && /^影子仓库被 git 占用/.test(String(e.message))) throw e
      }
      /* [2026-11-27] shallow.lock 等残留锁一并清（下载全走 fetch --depth 1，抢的就是它）。
         此处已持有 sync .lock，必无活 git，残留锁安全删。 */
      await clearStaleGitLock(repoDir)
      const allDownloadedSessionIds = [],
        skipped = []
      const notes = []
      const tDl0 = Date.now()
      let finalWorkspacePath = null
      const remote = await ensureShadowRepo(eff.gitBinary, eff, repoDir)
      const spec = syncSpec(eff, defaultRoots(), state.instanceId)
      /* [2026-11-15 抗堵 v1] 下载同样只需要 tip 全树（fetch --depth 1），理由同上传侧 */
      try { await gitFetchWithHeal(eff.gitBinary, ['fetch', '--depth', '1', remote, eff.branch], repoDir, eff, ctx.logger) } catch (e) {
        if (!/could ?n[o']?t find|doesn't exist|no such|unborn|empty/i.test(String(e && e.message))) throw e
        return { downloaded: false, empty: true }
      }
      const hasRemote = await gitExec(eff.gitBinary, ['rev-parse', '--verify', 'FETCH_HEAD'], repoDir).then(() => true).catch(() => false)
      if (!hasRemote) return { downloaded: false, empty: true }
      const cloudSessionOwners = cloudOwners((await gitExec(eff.gitBinary, ['ls-tree', '-r', '--name-only', 'FETCH_HEAD', 'sessions/ws'], repoDir)).split(/\r?\n/).filter(Boolean))
      const localSessionOwners = await localOwners(join(dshHome(), 'sessions'))
      /* 执行下载时，即使 FETCH_HEAD 与 HEAD 相同，也重置影子仓工作树：
         提交相同不代表工作树干净（例如上传中断后可能留有本机改动）。
         对齐影子仓不代表覆盖或删除本机会话；后续仍检查同步设置与保护条件。 */
      let headSha = null, fetchSha = null
      try {
        headSha = String(await gitExec(eff.gitBinary, ['rev-parse', 'HEAD'], repoDir)).trim()
        fetchSha = String(await gitExec(eff.gitBinary, ['rev-parse', 'FETCH_HEAD'], repoDir)).trim()
      } catch {}
      // 保留日志但不再短路
      if (headSha && fetchSha && headSha === fetchSha) {
        syncLogLine('下载极速短路已禁用: FETCH_HEAD==HEAD(' + headSha.slice(0, 10) + ')，仍执行会话下载')
      }
      {
        /* [2026-11-27 自愈] 对齐失败分两类：仓库本身坏了（对象/ref 损坏）→ 自动重建重克隆
           后重试一次；否则（多为残留 index.lock）保留原有可读报错。 */
        const alignToFetchHead = async () => {
          try {
            await gitExec(eff.gitBinary, ['checkout', eff.branch], repoDir)
          } catch (e) {
            skipped.push('checkout ' + eff.branch + ' 失败: ' + String(e && e.message))
          }
          await gitExec(eff.gitBinary, ['reset', '--hard', 'FETCH_HEAD'], repoDir)
        }
        try {
          await alignToFetchHead()
        } catch (e) {
          const msg = String(e && e.message || '')
          if (!REPO_CORRUPTION_RE.test(msg)) {
            // [fix-1] 老代码是 .catch(()=>{}) —— 失败被吞掉，界面照样报「下载完成」
            throw new Error('影子仓库更新失败：' + msg + '。最常见原因是上次中断留下的 index.lock。')
          }
          ctx.logger?.warn?.('[dsh-sync] 下载对齐失败且指向仓库损坏，自动重建后重试: ' + msg.slice(0, 160))
          await recloneShadowRepo(eff.gitBinary, eff, repoDir, ctx.logger)
          await gitFetchWithHeal(eff.gitBinary, ['fetch', '--depth', '1', remote, eff.branch], repoDir, eff, ctx.logger)
          try {
            await alignToFetchHead()
          } catch (e2) {
            throw new Error('影子仓库更新失败（自动重建后仍失败）：' + String(e2 && e2.message || e2))
          }
        }
      }
      const applied = []
      for (const group of spec) {
        for (const src of group.sources) {
          const source = join(repoDir, src.to)
          // [fix-3 已按用户要求解除 · 2026-10-14]：settings/skills/plugins 是 standalone 组，
          // 影子路径 backup/<本机实例>/…（本机自己的云端备份）——现在**下载也真覆盖**，
          // 「上传和下载都要真覆盖，仅工作区例外」。上传端差量镜像会维护这份备份的新鲜度，
          // 所以顺序上先上传再下载 = 云端即本机最新配置。
          // 边界仍在 fix-2：云端没有的组自然跳过（首次同步无备份时不会拿空覆盖）。
          /* [2026-11-15 C1 sqlite zstd 车道] raw 缺失时尝试 <source>.zst（sha1 + integrity 双校验后落地）。
             raw 优先：旧版本端/快照通道写回的 raw 必比本端上次压的 .zst 新。 */
          const isSqliteSrc = /\.sqlite$/i.test(String(src.to))
          const haveSource = await fsP.access(source).then(() => true).catch(() => false)
          const haveZst = !haveSource && isSqliteSrc && SQLITE_ZSTD_ENABLED
            ? await fsP.access(source + '.zst').then(() => true).catch(() => false)
            : false
          /* [exp/text-export 9999.9.44-exp.1] C 车道（实验，默认关）：raw/.zst 都缺且开关开 → 尝试 <source>.jsonl */
          const haveJsonl = !haveSource && !haveZst && isSqliteSrc && eff.sqliteJsonlLane === true && sqliteJsonl
            ? await fsP.access(source + '.jsonl').then(() => true).catch(() => false)
            : false
          if (!haveSource && !haveZst && !haveJsonl) {
            // [fix-2] 老代码直接 continue 且不吭声，于是「远端有但仓库没拉到」
            // 和「本机没装」长得一模一样——都表现为静默跳过 + 下载完成
            skipped.push(src.to + '（影子仓库缺失，可能未拉取成功）')
            continue
          }
          if (src.file) {
            try {
              await fsP.mkdir(join(src.from, '..'), { recursive: true })
              let skipLandingCleanup = false
              /* [2026-11-17 挂账②根修 9999.9.44-exp.4] sqlite 三条落地路径（raw/copyFile、
                 .zst 解压、jsonl 重建）统一先过 safeSqliteLanding：先删/收敛 live 旧 -wal，
                 防「WAL 帧套在被覆盖的新主文件上」新旧页错位（11-17 15:29 memory.sqlite
                 被本路径炸成 malformed 的根因；exp.1 加 jsonl 分支时漏接了门②）。
                 [9999.9.9] strict=!haveJsonl：jsonl 车道（差量 / SQL 级替换）WAL 多连接
                 并发安全，宿主在线也可进行 → 前置只做 Clean-WAL 不拦路；raw/.zst 是
                 整文件覆盖，宿主在线必须拒绝（Linux 旧守卫失效的补丁）。 */
              if (isSqliteSrc) {
                const land = await safeSqliteLanding(src.from, eff && eff.logger, { strict: !haveJsonl })
                if (!land.ok) { skipped.push(src.to + '（' + land.reason + '）'); continue }
              }
              if (!haveSource && haveZst) {
                const plain = require('node:zlib').zstdDecompressSync(await fsP.readFile(source + '.zst'))
                const sidecar = String(await fsP.readFile(source + '.sha1', 'utf8').catch(() => '')).trim()
                let hbDl = { healthy: true }
                try { hbDl = sqliteHealthyBuf(plain) } catch { }
                if (!sidecar || sha1HexBuf(plain) !== sidecar) {
                  skipped.push(src.to + '.zst（sha1 校验不可用/不符，拒绝落地）')
                  continue
                }
                if (!hbDl || hbDl.healthy === false) {
                  skipped.push(src.to + '.zst（解压后 integrity 不通过，拒绝落地）')
                  continue
                }
                await fsP.writeFile(src.from, plain)
              } else if (!haveSource && haveJsonl) {
                /* [差量化路线 §B 9999.9.46] 优先差量：云端 jsonl vs lane-state 留档（上次已知
                   状态）按表分组行级 diff——留档是云端前缀（append-only 常态）→ 只把尾部新行
                   INSERT OR REPLACE 进 live 库（node:sqlite 与宿主多连接并发安全），不再重建
                   临时库、不再覆盖主文件（11-17 15:29 事故路径整体绕开；手机写盘慢收益最大）。
                   DDL 变化/中间行分叉/表收缩/留档缺失/live 不健康/写入异常 → 一律退回下方
                   全量重建（保守兜底；差量路径事务包裹，失败 ROLLBACK 保证 live 无损）。
                   云端===留档（0 行差量）→ live 一个字节不动（比全量重建更保守更安全）。 */
                const laneBase = String(src.to).split(/[\\/]/).pop()
                const laneArchive = join(syncDir, 'lane-state', laneBase + '.jsonl')
                const tLane0 = Date.now()
                let deltaDone = false
                let forkReasonJ = null
                try {
                  const cloudTextJ = await fsP.readFile(source + '.jsonl', 'utf8')
                  const archTextJ = await fsP.readFile(laneArchive, 'utf8').catch(() => null)
                  if (archTextJ !== null && sqliteJsonl.planSqliteJsonlDelta && sqliteJsonl.applySqliteJsonlDelta) {
                    const planJ = sqliteJsonl.planSqliteJsonlDelta(cloudTextJ, archTextJ)
                    if (planJ.ok && (!planJ.tail || !planJ.tail.length)) {
                      /* [9999.9.9 零变化 no-op] 0 行差量 = live 一个字节不用动、留档一字节
                         不用重写。旧版这里仍会：开 live 库 BEGIN IMMEDIATE +
                         wal_checkpoint(TRUNCATE) + 重写整份 20MB 留档；撞上宿主写锁
                         （busy_timeout 3s）还会 throw → 静默掉进全量重建（11-21 实测
                         knowledge 车道 5s / memory 车道 172s 的不对称即此机制）。 */
                      if (cloudTextJ === archTextJ) {
                        try { ctx.logger?.info?.(`[dsh-sync] sqlite 零变化: ${laneBase}（免落库免重写留档）`) } catch {}
                        syncLogLine(`sqlite 零变化 no-op: ${laneBase} ${Date.now() - tLane0}ms`)
                        notes.push(`${laneBase}: 零变化（no-op）`)
                      } else {
                        try { await atomicWriteFile(laneArchive, cloudTextJ) } catch {}
                        syncLogLine(`sqlite 零行差量(仅对齐留档字节): ${laneBase} ${Date.now() - tLane0}ms`)
                        notes.push(`${laneBase}: 0 行差量`)
                      }
                      deltaDone = true
                    } else if (planJ.ok) {
                      const hbPre = sqliteHealthy(src.from)
                      if (!hbPre.healthy) throw new Error('live 库不健康（' + hbPre.detail + '），拒绝差量写入')
                      const rDelta = sqliteJsonl.applySqliteJsonlDelta(src.from, planJ.tail)
                      try { await atomicWriteFile(laneArchive, cloudTextJ) } catch {}
                      try { ctx.logger?.info?.(`[dsh-sync] sqlite 差量落地: ${laneBase} 尾部 ${rDelta.applied} 行（免全量重建）`) } catch {}
                      syncLogLine(`sqlite 差量落地: ${laneBase} rows=${rDelta.applied} ${Date.now() - tLane0}ms`)
                      notes.push(`${laneBase}: 差量落地 ${rDelta.applied} 行`)
                      deltaDone = true
                    } else {
                      forkReasonJ = planJ.reason
                      try { ctx.logger?.info?.(`[dsh-sync] sqlite 差量不可用（${planJ.reason}），走全量重建: ${laneBase}`) } catch {}
                    }
                  }
                } catch (eDelta) {
                  try { ctx.logger?.warn?.('[dsh-sync] sqlite 差量落地异常，退回全量重建: ' + String((eDelta && eDelta.message) || eDelta).slice(0, 160)) } catch {}
                  syncLogLine(`sqlite 差量异常退回全量重建: ${laneBase} err=${String((eDelta && eDelta.message) || eDelta).slice(0, 120)}`)
                  deltaDone = false
                }
                if (!deltaDone) {
                /* [exp/text-export] JSONL 重建→临时库→integrity 门→落地（无 sidecar：
                   git blob 自身一致 + integrity 双保险；FTS 族不导，宿主 initFts 自愈）。
                   [9999.9.9] 重建本体已包单事务（原逐行 autocommit 手机实测 203.9s → 秒级）。 */
                const tmpRebuild = src.from + '.jsonl-rebuild.tmp'
                sqliteJsonl.rebuildSqliteFromJsonl(source + '.jsonl', tmpRebuild)
                const plainJ = await fsP.readFile(tmpRebuild)
                let hbJ = { healthy: true }
                try { hbJ = sqliteHealthyBuf(plainJ) } catch { }
                if (!hbJ || hbJ.healthy === false) {
                  /* [exp.5 对齐 B] gate 失败时隔离云端 jsonl 副本留证（gateSqlitePayload 同语义） */
                  try {
                    const qDirJ = join(dshHome(), 'dsh-sync', 'quarantine')
                    await fsP.mkdir(qDirJ, { recursive: true })
                    const stampQ = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
                    await fsP.writeFile(join(qDirJ, stampQ + '-' + src.to.split(/[\\/]/).pop() + '.jsonl'), await fsP.readFile(source + '.jsonl'))
                  } catch {}
                  skipped.push(src.to + '.jsonl（重建后 integrity 不通过，云端副本已隔离，拒绝落地）')
                  syncLogLine(`sqlite 全量重建 integrity 拒绝: ${laneBase}（云端副本已隔离）`)
                  continue
                }
                /* [9999.9.9 宿主在线守卫] 整文件覆盖前：任何进程仍持有该库句柄（Linux 下
                   旧「rm -wal 失败」守卫必然失效，11-21 手机实发覆盖+孤儿 WAL）→ 改走
                   SQL 级整体替换（同语义、WAL 并发安全、宿主无需退出）；SQL 替换也失败
                   才拒跳并明说原因——不再静默吞，更不再带病覆盖。 */
                if (sqliteHostHoldsFd(src.from)) {
                  let sqlErr = null
                  try {
                    if (!sqliteJsonl.sqlReplaceLiveFromJsonl) throw new Error('sqlReplaceLiveFromJsonl 不可用（旧版模块）')
                    const rrSql = sqliteJsonl.sqlReplaceLiveFromJsonl(src.from, source + '.jsonl')
                    try { ctx.logger?.info?.(`[dsh-sync] sqlite SQL级整体替换(宿主在线): ${laneBase} rows=${rrSql.rows} tables=${rrSql.tables} ftsCleared=${rrSql.ftsCleared}`) } catch {}
                    syncLogLine(`sqlite SQL级整体替换(宿主在线): ${laneBase} rows=${rrSql.rows} ${Date.now() - tLane0}ms (fork=${forkReasonJ || 'rebuild'})`)
                    notes.push(`${laneBase}: SQL级整体替换 ${rrSql.rows} 行（宿主在线）`)
                  } catch (eSql) { sqlErr = eSql }
                  if (sqlErr) {
                    const msgSql = `${laneBase}（fork=${forkReasonJ || 'n/a'}）：宿主在线禁止整文件覆盖，SQL 级替换也失败（${String((sqlErr && sqlErr.message) || sqlErr).slice(0, 140)}）→ 本轮不落地、留档不推进；重启 DSH 后再点下载即可整文件落地。`
                    skipped.push(src.to + '（' + msgSql + '）')
                    try { ctx.logger?.warn?.('[dsh-sync] sqlite 落地拒绝: ' + msgSql) } catch {}
                    syncLogLine('sqlite 落地拒绝: ' + msgSql)
                    continue
                  }
                  skipLandingCleanup = true   /* SQL 替换走正常 WAL 提交，-wal 是活数据，绝不能删 */
                } else {
                  await fsP.writeFile(src.from, plainJ)
                }
                /* [差量化 §B] 全量重建落地成功 → 同步推进留档到云端状态（下一轮起吃差量） */
                try { await atomicWriteFile(laneArchive, await fsP.readFile(source + '.jsonl')) } catch {}
                syncLogLine(`sqlite 全量重建落地: ${laneBase} ${Date.now() - tLane0}ms (fork=${forkReasonJ || '差量不可用'})`)
                notes.push(`${laneBase}: 全量重建落地（${forkReasonJ || '差量不可用'}）`)
                }
              } else {
                await fsP.copyFile(source, src.from)
              }
              if (isSqliteSrc && !skipLandingCleanup) { try { await sqliteLandingCleanup(src.from) } catch {} }
              applied.push(src.to)
            } catch (eSrc) {
              /* [9999.9.9] 旧版纯静默——11-21「下载完成但巨慢、悄悄没落地」用户只能干等。
                 现在进 skipped 回执 + 落盘日志，失败可见（同 fix-1/fix-2 红线语义）。 */
              const msgSrc = String((eSrc && eSrc.message) || eSrc).slice(0, 200)
              skipped.push(src.to + '（处理异常: ' + msgSrc + '）')
              try { ctx.logger?.warn?.('[dsh-sync] 条目处理异常 ' + src.to + ': ' + msgSrc) } catch {}
              syncLogLine('条目处理异常: ' + src.to + ' err=' + msgSrc)
            }
          } else if (group.name === 'sessions') {
            const zlib2 = require('node:zlib')
            const downloadedSessionIds = []
            let localWorkspaces = []
            try {
              const wsFile2 = join(dshHome(), 'storages', 'workspace.json')
              const wsData2 = JSON.parse(await fsP.readFile(wsFile2, 'utf8'))
              const wsTable2 = (wsData2.tables && wsData2.tables.workspaces) || {}
              localWorkspaces = Object.entries(wsTable2).map(([id, w]) => ({ id, path: w.path, title: w.title }))
            } catch {}
            const localRoot = src.from
            await fsP.mkdir(localRoot, { recursive: true })
            let cloudWsDirs = []
            try { cloudWsDirs = await fsP.readdir(source, { withFileTypes: true }) } catch {}
            const byWorkspace = {}
            const localSessionOwners = await localOwners(localRoot)
            const cloudSessionOwners = cloudOwners((await gitExec(eff.gitBinary, ['ls-tree', '-r', '--name-only', 'FETCH_HEAD', 'sessions/ws'], repoDir)).split(/\r?\n/).filter(Boolean))
            const workspaceEntries = await loadWorkspaceMap()
            const localDirByKey = new Map(workspaceEntries.map((m) => [m.folderKey, encodeWorkspaceDir(m.path)]))
            /* [9999.9.26] 9.25 的墓碑段已退役：纯机械镜像下删除传导 = 上传删云端多余
               （pruneCloudExtras）+ 下载删本机多余（pruneLocalOnlySessions），不需要
               「删除名单」。 */
            /* 2026-11-02 会话下载重写 → 9999.9.26 机械覆盖：
                ① 收集每个会话 id 的全部云端副本（各机目录），云端内部多副本取最大
                  事件时间那份（那是云端自己的事）；
                ② [9.26 改] 本机 vs 云端不比内容新旧：云端有 → 无条件落地覆盖本机
                  （机械覆盖，用户钦定「不管啥内容新不新」）；
                ③ 本机有、云端无 → 交 pruneLocalOnlySessions 删本机（镜像）；
                ④ 单副本且与本机 size 相同 → 快路径跳过（内容相同写不写一样）；
                ⑤ 覆盖前过完整性门（gateSessionPayload）+ zstd 魔数硬校验，坏副本不落地。 */
            const fixCwd = async (dir, wsPath) => {
              let ents = []
              try { ents = await fsP.readdir(dir, { withFileTypes: true }) } catch { return }
              for (const ent of ents) {
                const full = join(dir, ent.name)
                if (ent.isDirectory()) { await fixCwd(full, wsPath); continue }
                if (!ent.name.endsWith('.zstd')) continue
                try {
                  const buf = await fsP.readFile(full)
                  const positions = []
                  for (let k = 0; k <= buf.length - 4; k++) {
                    if (buf[k] === 0x28 && buf[k+1] === 0xB5 && buf[k+2] === 0x2F && buf[k+3] === 0xFD) positions.push(k)
                  }
                  if (positions.length === 0) continue
                  const firstFrameEnd = positions.length > 1 ? positions[1] : buf.length
                  const headerFrame = buf.slice(0, firstFrameEnd)
                  const restFrames = positions.length > 1 ? buf.slice(firstFrameEnd) : Buffer.alloc(0)
                  const text = zlib2.zstdDecompressSync(headerFrame).toString('utf8')
                  const lines = text.split('\n')
                  if (!lines[0]) continue
                  const obj = JSON.parse(lines[0])
                  if (obj.cwd === wsPath) continue
                  obj.cwd = wsPath
                  lines[0] = JSON.stringify(obj)
                  const newHeaderFrame = zlib2.zstdCompressSync(Buffer.from(lines.join('\n'), 'utf8'))
                  const out = Buffer.concat([newHeaderFrame, restFrames])
                  await fsP.writeFile(full, out)
                } catch {}
              }
            }
            const sessionMaxTime = async (zstPath) => {
              try {
                const buf = await fsP.readFile(zstPath)
                const positions = []
                for (let k = 0; k <= buf.length - 4; k++) {
                  if (buf[k] === 0x28 && buf[k+1] === 0xB5 && buf[k+2] === 0x2F && buf[k+3] === 0xFD) positions.push(k)
                }
                positions.push(buf.length)
                let mx = 0
                for (let i = 0; i < positions.length - 1; i++) {
                  let text = ''
                  try { text = zlib2.zstdDecompressSync(buf.subarray(positions[i], positions[i + 1])).toString('utf8') } catch { continue }
                  for (const line of text.split('\n')) {
                    if (!line.trim()) continue
                    try { const ev = JSON.parse(line); if (typeof ev.time === 'number' && ev.time > mx) mx = ev.time } catch {}
                  }
                }
                return mx
              } catch { return 0 }
            }
            // 阶段一：收集所有云端目录 → cloudBase → 本机工作区；会话 id → 副本清单
            /* [2026-11-02 归一] ws/<key>/ 是 canonical（key=工作区 folder 名编码）：
               按 key 直接匹配本机工作区；旧 --* lineage 目录（他机旧版插件推的）仍按
               header.cwd 探测 folder 作副本源，落地后整目录归并删除（阶段三）。 */
            const wsGroups = new Map()   // targetWsDir -> { targetWs, copies: Map<id, [...]> }
            const oldLineageDirs = []
            const protectedLineageDirs = new Set()
            const skipExcisedCopy = (sid, copy, reason) => {
              skipped.push(src.to + ' -> SKIP ' + sid + ' (' + reason + ')')
              reportExcisionSkip(ctx.logger, sid, reason)
              protectedLineageDirs.add(copy.dirName)
            }
            const localByFolderKey = new Map()
            for (const m of await loadWorkspaceMap()) localByFolderKey.set(m.folderKey, m)
            const expandedDirs = []
            for (const cws of cloudWsDirs) {
              if (!cws.isDirectory()) continue
              if (cws.name === 'ws') {
                let subs = []
                try { subs = await fsP.readdir(join(source, 'ws'), { withFileTypes: true }) } catch {}
                for (const sub of subs) {
                  if (!sub.isDirectory()) continue
                  expandedDirs.push({ name: 'ws' + sep + sub.name, wsKey: sub.name })
                }
              } else {
                expandedDirs.push({ name: cws.name, wsKey: null })
              }
            }
            for (const cws of expandedDirs) {
              const cwsPath = join(source, cws.name)
              let sessionsList = []
              try { sessionsList = await fsP.readdir(cwsPath, { withFileTypes: true }) } catch {}
              let cloudBase = null
              if (cws.wsKey) {
                cloudBase = '__WSKEY__' + cws.wsKey
              } else {
                for (const se of sessionsList) {
                  if (!se.isDirectory()) continue
                  let files = []
                  try { files = await fsP.readdir(join(cwsPath, se.name)) } catch {}
                  const zst = files.find(x => x === 'session.v4.jsonl.zstd')   // [9999.9.49] 防备份文件劫持
                  if (!zst) continue
                  try {
                    const buf = await fsP.readFile(join(cwsPath, se.name, zst))
                    const text = zlib2.zstdDecompressSync(buf).toString('utf8')
                    const header = JSON.parse(text.split('\n')[0])
                    if (header.cwd) {
                      cloudBase = String(header.cwd).replace(/[\\/]+$/, '').split(/[\\/]/).pop()
                      break
                    }
                  } catch {}
                }
              }
              if (!cloudBase) continue
              let targetWs = null
              if (cws.wsKey) {
                const mk = localByFolderKey.get(cws.wsKey)
                if (mk) targetWs = localWorkspaces.find(w => w.path === mk.path) || { id: mk.id, path: mk.path, title: mk.title }
                if (!targetWs) {
                  applied.push(src.to + ' -> SKIP ws/' + cws.wsKey + ' (本机无同名工作区，按规格完全不碰)')
                  continue
                }
              } else {
                targetWs = localWorkspaces.find(w => {
                  const b = String(w.path || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop()
                  return b === cloudBase || w.title === cloudBase
                })
                if (targetWs) oldLineageDirs.push(cws.name)
              }
              if (!targetWs) {
                /* 2026-10-14 用户钦定规格（二次澄清）：一方有、另一方没有的工作区 =
                   **完全跳过，一个字节都不碰**——不在本机建、更不动它的内容。
                   跨机「融合」只允许发生在顺序表（mergeOrder 追加标题），内容层绝不越界。 */
                applied.push(src.to + ' -> SKIP ' + cloudBase + ' (本机无同名工作区，按规格完全不碰)')
                continue
              }
              const targetDirName = encodeWorkspaceDir(targetWs.path)
              const targetWsDir = join(localRoot, targetDirName)
              await fsP.mkdir(targetWsDir, { recursive: true })
              let grp = wsGroups.get(targetWsDir)
              if (!grp) {
                grp = { targetWs, targetDirName, cloudBases: [], copies: new Map() }
                wsGroups.set(targetWsDir, grp)
              }
              grp.cloudBases.push(cloudBase)
              for (const se of sessionsList) {
                if (!se.isDirectory() || !se.name.startsWith('session-')) continue   // [final-B] 子代理会话不落地
                let seFiles = []
                try { seFiles = await fsP.readdir(join(cwsPath, se.name)) } catch {}
                const seParts = eff.sessionsParts === true ? (await listSessionParts(join(cwsPath, se.name)) || []) : []
                /* [9999.9.49] 精确匹配防备份劫持（同上传端 4346 注释） */
                const seZst = seParts.length ? null : seFiles.find(x => x === 'session.v4.jsonl.zstd')
                /* [exp.5 C 车道下载适配] 云端 C 形态唯一=session.v4.jsonl（.zstd 已互斥清理）。
                   阶段一必须认 jsonl 副本，否则 B 段机械覆盖在 jsonl 形态下收集零副本=
                   会话下载空转 + wsGroups 空 → pruneLocalOnlySessions 删除对账一并失效
                   （11-17 实锤：手动按钮下载在 C 形态下会话零处理）。 */
                const seJsonl = !seZst && !seParts.length && seFiles.includes('session.v4.jsonl')
                if (!seZst && !seParts.length && !seJsonl) continue
                let size = 0
                if (seJsonl) {
                  try { size = (await fsP.stat(join(cwsPath, se.name, 'session.v4.jsonl'))).size } catch {}
                } else {
                  try { size = (await fsP.stat(join(cwsPath, se.name, seZst || seParts[0]))).size } catch {}
                  if (seParts.length) { size = 0; for (const pp of seParts) { try { size += (await fsP.stat(join(cwsPath, se.name, pp))).size } catch {} } }
                }
                const list = grp.copies.get(se.name) || []
                list.push({ dirName: cws.name, sessionDir: join(cwsPath, se.name), zstName: seJsonl ? '::jsonl::' : (seZst || '::parts::'), size, maxTime: null })
                grp.copies.set(se.name, list)
              }
            }
            // 阶段二：逐工作区落地（[9.26 机械覆盖] 云端有 → 无条件落地覆盖本机）
            for (const grp of wsGroups.values()) {
              const targetWsDir = join(localRoot, grp.targetDirName)
              const targetWorkspacePath = grp.targetWs.path
              const writtenSessionDirs = []
              const cwsSessionIds = []
              for (const [sid, remoteCopies] of grp.copies) {
                const conflict = downloadConflict(sid, localDirByKey.get(grp.targetDirName) || grp.targetDirName, localSessionOwners, cloudSessionOwners)
                if (conflict) {
                  const detail = `${grp.targetDirName}/${sid}: ${conflict}`
                  skipped.push(detail)
                  try { logger?.warn?.('[dsh-sync] 会话跨工作区保护跳过: ' + detail) } catch {}
                  continue
                }
                const dstSession = join(targetWsDir, sid)
                const localZst = join(dstSession, 'session.v4.jsonl.zstd') // [parts] 本机恒单文件
                let localSt = null
                try { localSt = await fsP.stat(localZst) } catch {}
                let copies = remoteCopies
                // 2026-11-30: exclude pre-excision copies before ranking. A clean
                // alternate can still win, even when its older sibling has more seq.
                const excisionGuard = await readGuard(dshHome(), sid)
                if (excisionGuard) {
                  copies = []
                  for (const cp of remoteCopies) {
                    const jsonl = cp.zstName === '::jsonl::'
                    const load = () => jsonl ? fsP.readFile(join(cp.sessionDir, 'session.v4.jsonl')) : readSessionBuf(cp.sessionDir, cp.zstName)
                    const reason = await checkCandidate(excisionGuard, load, jsonl ? 'jsonl' : 'zstd')
                    if (reason) skipExcisedCopy(sid, cp, reason)
                    else copies.push(cp)
                  }
                  if (!copies.length) continue
                }
                if (!excisionGuard && copies.length === 1 && localSt && copies[0].size === localSt.size) {
                  cwsSessionIds.push(sid)
                  if (!downloadedSessionIds.includes(sid)) downloadedSessionIds.push(sid)
                  if (!allDownloadedSessionIds.includes(sid)) allDownloadedSessionIds.push(sid)
                  continue
                }
                /* [9.26 机械覆盖] 本机 vs 云端不比内容新旧：云端有就落地（快路径
                   size 相同的上面已跳过）。maxTime 只用于云端内部多副本选份——
                   那是云端自己的事，与「谁覆盖谁」无关。 */
                /* [差量化 §A 9999.9.46] 单副本免 maxTime：maxTime 只用于多副本选份，
                   单副本 best 恒为唯一副本——jsonl 副本原逻辑会对全文逐行 JSON.parse 算时间，白费。 */
                if (copies.length > 1) for (const cp of copies) {
                  if (cp.maxTime !== null) continue
                  /* [exp.5] jsonl 副本直接按行取最大事件 time（免解 zstd 帧） */
                  if (cp.zstName === '::jsonl::') {
                    let mxJ = 0
                    try {
                      for (const lineJ of jsonlLinesOf(await fsP.readFile(join(cp.sessionDir, 'session.v4.jsonl'), 'utf8'))) {
                        if (!lineJ.trim()) continue
                        try { const evJ = JSON.parse(lineJ); if (typeof evJ.time === 'number' && evJ.time > mxJ) mxJ = evJ.time } catch {}
                      }
                    } catch {}
                    cp.maxTime = mxJ
                  } else {
                    cp.maxTime = sessionMaxTimeBuf(await readSessionBuf(cp.sessionDir, cp.zstName))
                  }
                }
                const best = copies.reduce((a, b) => (b.maxTime > a.maxTime ? b : a), copies[0])
                // 云端落地 → 过完整性门后覆盖本机
                // 2026-11-04 修：原先这里是 `} catch {}`，门内任何异常被吞掉后仍继续往下写
                // → 非 zstd 字节（实测 PC session-3e4b2f31 被写成 ZIP 壳 50 4b 03 04）能直接落地。
                // 现在：读失败/门抛异常一律视为「候选不可信」，跳过本会话，绝不用未经校验的字节覆盖本机。
                /* [exp.6 用户拍板 2026-11-17「我就要无条件落地，少的加上多的删掉」] 会话下载
                   回归 9.26 钦定语义：云端有 → 无条件落地覆盖本机（不管内容新旧，云端为准），
                   删除传导靠 pruneLocalOnlySessions（本机有云端无 → 删本机）。cwd 归一保留
                   （云端首行 cwd 是上传端本机路径，落地前必须换成本机路径，否则会话挂错工作区）。
                   快路径=逐行比对内容完全相同才跳过（B 段「size 相同跳过」的内容级等价物，
                   免每轮无谓 rm+重写；单帧重建字节与宿主多帧追加必然不同，不能比字节）。 */
                if (best.zstName === '::jsonl::') {
                  /* 字节数和 mtime 相同不等于内容相同，仍逐行比较 JSONL。
                     内容相同则不重写；内容不同仍须通过防回滚及落地检查。
                     整个会话的删除传导由 sessionsDeleteSync 和删除保护条件另行控制。 */
                  let cloudLines = []
                  try { cloudLines = jsonlLinesOf(await fsP.readFile(join(best.sessionDir, 'session.v4.jsonl'), 'utf8')) } catch {}
                  if (!cloudLines.length) { applied.push(src.to + ' -> SKIP ' + sid + ' (jsonl 空：' + best.dirName + ')'); continue }
                  try {
                    const headObj = JSON.parse(cloudLines[0])
                    if (headObj && typeof headObj === 'object' && 'cwd' in headObj && headObj.cwd !== targetWorkspacePath) {
                      headObj.cwd = targetWorkspacePath
                      cloudLines[0] = JSON.stringify(headObj)
                    }
                  } catch {}
                  let liveLines = []
                  try { liveLines = sessionsJsonl ? sessionsJsonl.sessionZstdLines(localZst) : [] } catch { liveLines = [] }
                  let sameContentJ = liveLines.length === cloudLines.length
                  if (sameContentJ) {
                    for (let i = 0; i < liveLines.length; i++) if (liveLines[i] !== cloudLines[i]) { sameContentJ = false; break }
                  }
                  if (sameContentJ) {
                    /* [差量化 §A] 等价跳过 → 重记账本（下轮起短路） */
                    if (copies.length === 1) {
                      try {
                        if (!state.sessionsLaneBookDl || typeof state.sessionsLaneBookDl !== 'object') state.sessionsLaneBookDl = {}
                        const stNowJ = await fsP.stat(localZst).catch(() => null)
                        if (stNowJ) state.sessionsLaneBookDl[bookKeyD] = { cloudSize: best.size, liveSize: stNowJ.size, liveMtimeMs: stNowJ.mtimeMs, at: Date.now() }
                      } catch {}
                    }
                    cwsSessionIds.push(sid)
                    if (!downloadedSessionIds.includes(sid)) downloadedSessionIds.push(sid)
                    if (!allDownloadedSessionIds.includes(sid)) allDownloadedSessionIds.push(sid)
                    continue
                  }
                  /* [9999.9.9 防再犯] 落地前验宿主内存：本机（内存或磁盘）seq 已领先云端
                     → 落地=回滚丢事件（11-22 断口事故配方），跳过。 */
                  try {
                    const liveChk = await readLiveSessionLines(ctx, sid, localZst, sessionsJsonl)
                    const liveSeqs = liveChk.lines.map(l => { try { return JSON.parse(l).seq } catch { return null } }).filter(x => typeof x === 'number')
                    const liveMaxSeq = liveSeqs.length ? Math.max(...liveSeqs) : -1
                    const cloudSeqs = cloudLines.map(l => { try { return JSON.parse(l).seq } catch { return null } }).filter(x => typeof x === 'number')
                    const cloudMaxSeq = cloudSeqs.length ? Math.max(...cloudSeqs) : -1
                    if (!allowRollback && liveMaxSeq > cloudMaxSeq) {
                      applied.push(src.to + ' -> SKIP ' + sid + ' (防回滚: 本机 seq ' + liveMaxSeq + ' > 云端 ' + cloudMaxSeq + ' [' + liveChk.source + ']，云端旧版不落地)')
                      syncLogLine('防回滚跳过: ' + sid + ' liveSeq=' + liveMaxSeq + ' cloudSeq=' + cloudMaxSeq + ' src=' + liveChk.source)
                      cwsSessionIds.push(sid)
                      if (!downloadedSessionIds.includes(sid)) downloadedSessionIds.push(sid)
                      if (!allDownloadedSessionIds.includes(sid)) allDownloadedSessionIds.push(sid)
                      continue
                    }
                  } catch {}
                  let rebuiltJ = null
                  try { rebuiltJ = sessionsJsonl.buildSessionZstd(cloudLines) } catch (e) {
                    applied.push(src.to + ' -> SKIP ' + sid + ' (jsonl 重建失败：' + String(e && e.message).slice(0, 100) + ')')
                    continue
                  }
                  if (!await gateSessionPayload(join(dstSession, 'session.v4.jsonl.zstd'), rebuiltJ, ctx.logger)) {
                    applied.push(src.to + ' -> SKIP ' + sid + ' (完整性门隔离：' + best.dirName + ')')
                    continue
                  }
                  const excision = await sessionExcisionReason(localZst, () => cloudLines, 'jsonl')
                  if (excision) { skipExcisedCopy(sid, best, excision); continue }
                  await fsP.rm(dstSession, { recursive: true, force: true }).catch(() => {})
                  await fsP.mkdir(dstSession, { recursive: true })
                  await fsP.writeFile(join(dstSession, 'session.v4.jsonl.zstd'), rebuiltJ)
                  /* [差量化 §A] 落地成功 → 记账本（云端 size + 落地后本地 size/mtime）。
                     注意：落地内容首行 cwd 已归一为本机路径 → 稍后 fixCwd 检测 cwd 已对
                     不会重写文件 → mtime 稳定，账本下轮可命中。 */
                  if (copies.length === 1) {
                    try {
                      if (!state.sessionsLaneBookDl || typeof state.sessionsLaneBookDl !== 'object') state.sessionsLaneBookDl = {}
                      const stNewJ = await fsP.stat(join(dstSession, 'session.v4.jsonl.zstd')).catch(() => null)
                      if (stNewJ) state.sessionsLaneBookDl[bookKeyD] = { cloudSize: best.size, liveSize: stNewJ.size, liveMtimeMs: stNewJ.mtimeMs, at: Date.now() }
                    } catch {}
                  }
                  writtenSessionDirs.push(dstSession)
                  cwsSessionIds.push(sid)
                  if (!downloadedSessionIds.includes(sid)) downloadedSessionIds.push(sid)
                  if (!allDownloadedSessionIds.includes(sid)) allDownloadedSessionIds.push(sid)
                  continue
                }
                let candBuf = null
                try {
                  candBuf = await readSessionBuf(best.sessionDir, best.zstName)
                  // [2026-11-09 修] gate 必须传真实 .zstd 路径（而非 '::parts::'），否则 gateSessionPayload 会绕过完整性校验。
                  if (!await gateSessionPayload(join(dstSession, 'session.v4.jsonl.zstd'), candBuf, ctx.logger)) {
                    applied.push(src.to + ' -> SKIP ' + sid + ' (完整性门隔离：' + best.dirName + ')')
                    candBuf = null
                    continue
                  }
                } catch (e) {
                  applied.push(src.to + ' -> SKIP ' + sid + ' (候选读取/校验异常：' + String(e && e.message).slice(0, 120) + ')')
                  candBuf = null
                  continue
                }
                if (!candBuf || !candBuf.length) continue
                // 第二道：魔数硬校验，非 zstd 多帧一律不落地（防门被绕过/未来改动回归）
                if (candBuf[0] !== 0x28 || candBuf[1] !== 0xb5 || candBuf[2] !== 0x2f || candBuf[3] !== 0xfd) {
                  applied.push(src.to + ' -> SKIP ' + sid + ' (非 zstd 魔数：' + candBuf.subarray(0, 4).toString('hex') + ')')
                  continue
                }
                /* [9999.9.9 防再犯] raw 车道同款防回滚守卫（内存解压 candBuf 取 seq，零临时文件） */
                try {
                  const liveChk2 = await readLiveSessionLines(ctx, sid, localZst, sessionsJsonl)
                  const liveSeqs2 = liveChk2.lines.map(l => { try { return JSON.parse(l).seq } catch { return null } }).filter(x => typeof x === 'number')
                  const liveMaxSeq2 = liveSeqs2.length ? Math.max(...liveSeqs2) : -1
                  let candMaxSeq = -1
                  try {
                    const cText = sessionsJsonl.sessionZstdToText(candBuf)
                    const cLines = cText.split('\n').filter(Boolean)
                    const cs = cLines.map(l => { try { return JSON.parse(l).seq } catch { return null } }).filter(x => typeof x === 'number')
                    candMaxSeq = cs.length ? Math.max(...cs) : -1
                  } catch {}
                  if (!allowRollback && liveMaxSeq2 > candMaxSeq && candMaxSeq >= 0) {
                    applied.push(src.to + ' -> SKIP ' + sid + ' (防回滚: 本机 seq ' + liveMaxSeq2 + ' > 云端 ' + candMaxSeq + ' [' + liveChk2.source + '])')
                    syncLogLine('防回滚跳过(raw): ' + sid + ' liveSeq=' + liveMaxSeq2 + ' candSeq=' + candMaxSeq)
                    cwsSessionIds.push(sid)
                    if (!downloadedSessionIds.includes(sid)) downloadedSessionIds.push(sid)
                    if (!allDownloadedSessionIds.includes(sid)) allDownloadedSessionIds.push(sid)
                    continue
                  }
                } catch {}
                const excision = await sessionExcisionReason(localZst, () => candBuf, 'zstd')
                if (excision) { skipExcisedCopy(sid, best, excision); continue }
                await fsP.rm(dstSession, { recursive: true, force: true }).catch(() => {})
                /* [parts] 云端可能是 part 链 → 本机落地恒为拼接后的单文件（原 copyTree 复制 parts 目录会带病） */
                await fsP.mkdir(dstSession, { recursive: true })
                await fsP.writeFile(join(dstSession, 'session.v4.jsonl.zstd'), candBuf)
                try { await fsP.copyFile(join(best.sessionDir, 'session.lock'), join(dstSession, 'session.lock')) } catch {}
                writtenSessionDirs.push(dstSession)
                cwsSessionIds.push(sid)
                if (!downloadedSessionIds.includes(sid)) downloadedSessionIds.push(sid)
                if (!allDownloadedSessionIds.includes(sid)) allDownloadedSessionIds.push(sid)
              }
              if (writtenSessionDirs.length) {
                // 2026-11-30: do not rewrite a skipped session's header indirectly.
                for (const dir of writtenSessionDirs) { try { await fixCwd(dir, targetWorkspacePath) } catch {} }
                try {
                  const projDir = join(dshHome(), 'storages', 'session_projcache', 'sessions')
                  for (const sid of cwsSessionIds) {
                    await fsP.rm(join(projDir, sid + '.json'), { force: true }).catch(() => {})
                  }
                } catch {}
              }
              if (!finalWorkspacePath) finalWorkspacePath = targetWorkspacePath
              const key = grp.targetWs.id || ('__new__' + targetWorkspacePath)
              if (!byWorkspace[key]) byWorkspace[key] = { id: grp.targetWs.id, path: targetWorkspacePath, title: grp.targetWs.title, sessionIds: [] }
              for (const sid of cwsSessionIds) {
                if (!byWorkspace[key].sessionIds.includes(sid)) byWorkspace[key].sessionIds.push(sid)
              }
              applied.push(src.to + ' -> ' + grp.targetDirName + ' (' + grp.cloudBases.join('+') + ', ' + cwsSessionIds.length + ')')
            }
            /* [2026-11-05 覆盖·下载 9999.9.26] 下载 = 云端为准（纯机械镜像）：同工作区
               内「本机有 && 云端已无」的会话直接删本机份——不判断是不是本机新建、
               不比较内容新旧。工作区级保护照旧：云端没有该工作区目录的，上面循环
               根本不进 wsGroups，这里一个字节都碰不到（10-14 规格延续）。 */
            if (eff.sessionsDeleteSync !== false && eff.sessionsStrategy !== 'standalone' && wsGroups.size > 0) {
              try {
                const pruneR = await pruneLocalOnlySessions(repoDir, wsGroups, { eff, logger: ctx.logger, ctx, state, force })
                if (pruneR.guarded && pruneR.guarded.length > 0) {
                  applied.push(src.to + ' -> prune 守卫: 保留 ' + pruneR.guarded.length + ' 个受保护的本机会话')
                  for (const retained of pruneR.guarded.filter(entry => entry.endsWith('(删轮保护,保留)'))) {
                    skipped.push(src.to + ' -> SKIP ' + retained)
                  }
                }
                if (pruneR.pruned > 0) {
                  applied.push(src.to + ' -> 覆盖(下载): 删本机 ' + pruneR.pruned + ' 个云端已无会话: ' + pruneR.prunedIds.join(', '))
                  /* workspace.json 的 sessionIds 同步摘除（防幽灵条目） */
                  try {
                    const wsJsonPath2 = join(dshHome(), 'storages', 'workspace.json')
                    const wsDoc2 = JSON.parse(await fsP.readFile(wsJsonPath2, 'utf8'))
                    let touched2 = false
                    for (const w of Object.values(wsDoc2?.tables?.workspaces ?? {})) {
                      if (!Array.isArray(w.sessionIds)) continue
                      const next = w.sessionIds.filter((sid) => !pruneR.prunedIds.includes(sid))
                      if (next.length !== w.sessionIds.length) { w.sessionIds = next; touched2 = true }
                    }
                    if (touched2) await fsP.writeFile(wsJsonPath2, JSON.stringify(wsDoc2, null, 2), 'utf8')
                  } catch {}
                }
              } catch (e) { try { ctx.logger?.warn?.('[dsh-sync] 覆盖对齐(下载): ' + String((e && e.message) || e)) } catch {} }
            }
            /* [2026-11-02 阶段三] 旧 lineage 目录内容已按新者赢落地本机/并入 ws/
               canonical → 从影子仓移除，下次 push 云端即归一形态。 */
            // 2026-11-30: local guard rejection does not authorize shadow removal.
            const consolidatedLineageDirs = oldLineageDirs.filter(dir => !protectedLineageDirs.has(dir))
            for (const od of consolidatedLineageDirs) {
              await fsP.rm(join(source, od), { recursive: true, force: true }).catch(() => {})
            }
            if (consolidatedLineageDirs.length > 0) {
              try { ctx.logger?.info?.('dsh-sync: 旧 lineage 目录已归并移除: ' + consolidatedLineageDirs.join(', ')) } catch {}
            }
            /* [9999.9.26] 9.25 的「下载落地后基线并入」已随基线机制退役。 */
            try {
              const workspaceJsonPath = join(dshHome(), 'storages', 'workspace.json')
              let wsData = null
              try { wsData = JSON.parse(await fsP.readFile(workspaceJsonPath, 'utf8')) } catch {}
              if (wsData && wsData.tables && wsData.tables.workspaces) {
                for (const entry of Object.values(byWorkspace)) {
                  let wsId = null
                  for (const [id, w] of Object.entries(wsData.tables.workspaces)) {
                    if (w.path === entry.path) { wsId = id; break }
                  }
                  if (!wsId) wsId = entry.id
                  if (!wsId) {
                    wsId = randomUUID()
                    wsData.tables.workspaces[wsId] = {
                      path: entry.path,
                      title: entry.title || entry.path.split(/[\\/]/).filter(Boolean).pop() || 'Workspace',
                      sessionIds: [],
                      createdAt: new Date().toISOString(),
                      updatedAt: new Date().toISOString(),
                    }
                    if (!Array.isArray(wsData.global.workspaceIds)) wsData.global.workspaceIds = []
                    if (!wsData.global.workspaceIds.includes(wsId)) wsData.global.workspaceIds.push(wsId)
                  }
                  const w = wsData.tables.workspaces[wsId]
                  if (!Array.isArray(w.sessionIds)) w.sessionIds = []
                  for (const sid of entry.sessionIds) {
                    if (!w.sessionIds.includes(sid)) w.sessionIds.push(sid)
                  }
                  w.updatedAt = new Date().toISOString()
                }
                await fsP.writeFile(workspaceJsonPath, JSON.stringify(wsData, null, 2), 'utf8')
              }
            } catch (e) { try { ctx.logger.warn('dsh-sync: workspace.json update failed: ' + (e && e.message)) } catch {} }

            if (allDownloadedSessionIds.length > 0) {
              await new Promise((resolve) => {
                try {
                  ctx.inject(['workspaceRegistry'], async (svcs) => {
                    try {
                      const reg = svcs.workspaceRegistry
                      for (const entry of Object.values(byWorkspace)) {
                        if (!entry || !entry.path) continue
                        let ws = await reg.resolveByPath(entry.path)
                        if (!ws) ws = await reg.create(entry.path)
                        for (const sid of entry.sessionIds || []) {
                          try { await ws.detachSession(sid) } catch {}
                          try { await ws.attachSession(sid) } catch (e) { try { ctx.logger.warn('attach ' + sid + ': ' + (e && e.message)) } catch {} }
                        }
                      }
                    } catch (e) {}
                    resolve()
                  })
                } catch { resolve() }
              })
            }
} else if (group.name === 'plugins') {
            // plugins 组：只覆盖，不删本地目录（node_modules 等保命）
            await copyTree(source, src.from, {})
            applied.push(src.to + ' (merge)')
          } else {
            // [differential] 云端覆盖本地也走差量：只写有变化的，未变的原地不动
            const dr = await syncTreeDifferential(source, src.from, {})
            applied.push(src.to + (dr.signed ? ' (体积未变)' : ' (差量 拷' + dr.copied + ' 删' + dr.removed + ')'))
          }
        }
      }
      // 通过 workspaceRegistry 正规注册会话（attachSession），让 UI 看到
      if (finalWorkspacePath && allDownloadedSessionIds.length > 0) {
        await new Promise((resolve) => {
          try {
            ctx.inject(['workspaceRegistry'], async (svcs) => {
              try {
                const reg = svcs.workspaceRegistry
                let ws = await reg.resolveByPath(finalWorkspacePath)
                if (!ws) ws = await reg.create(finalWorkspacePath)
                for (const sid of allDownloadedSessionIds) {
                  try { await ws.detachSession(sid) } catch {}
                  try { await ws.attachSession(sid) } catch (e) { try { ctx.logger.warn('dsh-sync: attachSession ' + sid + ': ' + (e && e.message)) } catch {} }
                }
              } catch (e) { try { ctx.logger.warn('dsh-sync: workspaceRegistry: ' + (e && e.message)) } catch {} }
              resolve()
            })
          } catch { resolve() }
        })
      }
      // [archive-reconcile] 下载复活的会话摘掉本地过期墓碑——否则僵尸：文件回来了、
      // 名字被墓碑藏着（2026-10-08 实测：上传→删除→下载 → archivedSessionIds 不随云端走）。
      if (allDownloadedSessionIds.length > 0) {
        let removed = 0
        const reconcile = async () => {
          const restored = new Set(allDownloadedSessionIds)
          const pick = (cur) => {
            const next = cur.filter((x) => !restored.has(x))
            removed += cur.length - next.length
            return next
          }
          const domain = ctx.storageDomain?.get?.('workspace')
          if (domain?.global) {
            const st = domain.global.get() || {}
            const cur = Array.isArray(st.archivedSessionIds) ? st.archivedSessionIds : []
            const next = pick(cur)
            if (next.length !== cur.length) {
              await domain.global.set({ ...st, archivedSessionIds: next })
              try { ctx.workspaceRegistry.archivedSessionIds = next } catch { /* 内存面尽力而为 */ }
            }
          } else if (typeof ctx.workspaceRegistry?.requireState === 'function' && typeof ctx.workspaceRegistry?.setState === 'function') {
            const st = ctx.workspaceRegistry.requireState() || {}
            const cur = Array.isArray(st.archivedSessionIds) ? st.archivedSessionIds : []
            const next = pick(cur)
            if (next.length !== cur.length) await ctx.workspaceRegistry.setState({ ...st, archivedSessionIds: next })
          }
        }
        try {
          if (typeof ctx.workspaceRegistry?.enqueueOperation === 'function') await ctx.workspaceRegistry.enqueueOperation(reconcile)
          else await reconcile()
          if (removed > 0) {
            applied.push(`archive-reconcile (摘除 ${removed} 个过期墓碑)`)
            try { ctx.logger?.info?.(`dsh-sync: archive-reconcile removed ${removed} stale tombstones`) } catch {}
          }
        } catch (e) { try { ctx.logger?.warn?.('dsh-sync: archive-reconcile: ' + (e && e.message)) } catch {} }
      }
      // 排序同步：应用云端顺序到 live workspace.json。必须排在上面会话注册
      // (attachSession) 与 archive-reconcile 之后——否则刚追加的会话顺序被打乱。
      // 只重排数组、不增删条目、不碰标题/绑定/墓碑（applyWorkspaceOrder 内保证）。
      if (eff.syncOrder !== false) {
        try {
          const orderBuf = await fsP.readFile(join(repoDir, ORDER_FILE)).catch(() => null)
          if (orderBuf) {
            const orderRes = await applyWorkspaceOrder(JSON.parse(orderBuf.toString('utf8')), ctx)
            if (orderRes?.ok && orderRes.changed) {
              applied.push(`workspace-order（重排 ${orderRes.sessions} 个工作区的会话顺序）`)
              try { ctx.logger?.info?.('dsh-sync: workspace order applied') } catch {}
            } else if (!orderRes?.ok) {
              try { ctx.logger?.warn?.('dsh-sync: workspace order failed: ' + (orderRes?.error ?? '')) } catch {}
            }
          }
        } catch (e) { try { ctx.logger?.warn?.('dsh-sync: workspace order: ' + (e && e.message)) } catch {} }
      }
      // 下载后归一化+去重：把外来（跨设备）会话的 cwd 改本机路径、搬进本机目录，
      // 同一会话无论哪台设备推的都落同一目录 → 覆盖生效、无重复（宿主不再报 duplicate）。
      try {
        const dd = await normalizeDownloadedSessions(dshHome(), ctx.logger)
        if (dd.normalized > 0 || dd.deduped > 0) {
          applied.push(`session-normalize（归一化 ${dd.normalized} 个、去重 ${dd.deduped} 个跨设备会话）`)
          try { ctx.logger?.info?.(`dsh-sync: session-normalize normalized=${dd.normalized} deduped=${dd.deduped}`) } catch {}
          try { ctx.inject(['sessions'], async (svcs) => { if (typeof svcs?.sessions?.refresh === 'function') await svcs.sessions.refresh() }) } catch {}
        }
      } catch (e) { try { ctx.logger?.warn?.('dsh-sync: session-normalize: ' + (e && e.message)) } catch {} }
      // 强制扫盘刷新：下载后无条件刷新会话列表 + 触发投影预热，让新会话不重启就显示
      try { ctx.inject(['sessions'], async (svcs) => { if (typeof svcs?.sessions?.refresh === 'function') await svcs.sessions.refresh() }) } catch {}
      try { ctx.logger?.info?.('dsh-sync: download done, sessions refresh dispatched') } catch {}
      state.lastSyncAt = new Date().toISOString()
      await saveState()
      syncLogLine(`下载完成${allowRollback ? '(回滚已允许)' : (force ? '(强制覆盖·防回滚仍生效)' : '')}: applied=${applied.length} skipped=${skipped.length} 总耗时${((Date.now() - tDl0) / 1000).toFixed(1)}s`)
      return { downloaded: true, forced: force, allowRollback, applied, skipped, notes }
    }
    // ── Agent-run jobs (action buttons → apiproxy 主对话级 session) ──
    // conflictRunJobs: 冲突 PR 解决；alignRunJobs: AI 智能对齐（语义合并双方改动）
    // remoteAlignRunJobs: 远端浏览中的 AI 对齐（从其他机器备份合并到本机）
    const conflictRunJobs = new Map()
    const alignRunJobs = new Map()
    const remoteAlignRunJobs = new Map()
    // 动态注入 sessions 服务：agent run 走 apiproxy 创建主对话级 session 后，
    // 用 ctx.sessions.get(sessionId).events 流式读 agent 输出（像 agents.create 事件泵，
    // 但这个 agent 有 bash）
    let sessionsSvc = null
    try {
      if (ctx.inject && typeof ctx.inject === 'function') {
        ctx.inject(['sessions'], (svcs) => { sessionsSvc = svcs && svcs.sessions })
      }
    } catch {}
    // 动态注入 connection 服务：0.1.2-rc.1 起 /api 需要 BrowserAuth cookie，
    // 由 connection.authenticatedUrl 铸造（缺失时回退 0.1.1 无认证形态）
    try {
      if (ctx.inject && typeof ctx.inject === 'function') {
        ctx.inject(['connection'], (svcs) => { connectionSvcRef = svcs && svcs.connection })
      }
    } catch {}

    // AI 智能对齐 job（手动按钮 /align/run 与自动对齐共用）：先建备份目录，再创建
    // 主对话级 agent session 语义合并 bothModified 文件
    const startAlignJob = async (eff, both) => {
      const baseCommit = state.lastSyncedCommit   // 双方分叉的共同基线（reconcile 前）
      const backupDir = join(syncDir, 'align-backups', new Date().toISOString().replace(/[:.]/g, '-'))
      await fsP.mkdir(backupDir, { recursive: true })
      const fileList = both.length
        ? both.map((f, i) => `${i + 1}. ${f.shadowPath}（本机：${displayPath(f.livePath)}；该文件基线：${f.baseCommit || '同全局基线'}）`).join('\n')
        : '（无——确定性同步已处理全部差异）'
      const roots = defaultRoots()
      const prompt = substituteParams(ALIGN_PROMPT_ZH, {
        shadowDir: repoDir,
        skillsDsh: roots.dshSkills, skillsAgents: roots.agentsSkills,
        sessions: roots.sessions, settingsFile: roots.settingsFile, profiles: roots.profiles,
        backupDir, apiBase: APIPROXY_BASE, token: eff.token,
        fileCount: both.length, fileList,
        lastSynced: baseCommit || '（无共同基线，仓库首次同步）',
      })
      alignState.active = true
      const job = createAgentRunJob({
        // cwd 提到 home：沙箱 workspace 必须覆盖 live 同步根、备份目录与影子仓库，
        // 否则 agent 写备份/写 live 全被拦（真机实证：cwd=影子仓库时写 ~/.dsh/dsh-sync 被拒）
        prompt, dir: homedir(), jobs: alignRunJobs, logger: ctx.logger, sessions: sessionsSvc, token: eff.token,
        onFinish: () => {
          alignState.active = false
          // 对齐成功 → 销账（本机版本已是语义合并结果，随下一次推送传播）+ 补一次
          // 确定性同步把它推上去；失败则保留挂账，文件继续被 preserve 保护。
          // 延迟 + 锁重试：agent 自己最后一步 curl 的同步可能还持着锁
          if (job.code === 0 && both.length > 0) {
            for (const f of both) delete state.pendingBoth[f.shadowPath]
            saveState()
            const post = async (n) => {
              const release = await acquireLock(lockFile)
              if (release === null) { if (n < 4) setTimeout(() => post(n + 1), 5000); return }
              activeDirections.add('upload')
              try { await runUpload(syncSettings()) }
              catch (e) { ctx.logger.warn(`dsh-sync: post-align upload: ${e && e.message}`) }
              finally { activeDirections.delete('upload'); release() }
            }
            setTimeout(() => post(0).catch(e => ctx.logger.warn(`dsh-sync: post-align upload: ${e && e.message}`)), 3000)
          }
        },
      })
      return job
    }

    // 远端对齐 job（浏览远端 → 预览 → AI 对齐）：把其他机器备份中的选中文件
    // 与本机版本语义合并（逐键/并集），而不是整文件覆盖。agent 读远端版用
    // git show refs/dshsync/browse:<path>，读本机版直接读 live，合并后写 live。
    const startRemoteAlignJob = async (eff, planItems) => {
      const backupDir = join(syncDir, 'remote-align-backups', new Date().toISOString().replace(/[:.]/g, '-'))
      await fsP.mkdir(backupDir, { recursive: true })
      const roots = defaultRoots()
      const spec = logicalSpec(eff, roots)
      // 只对齐有警告的项（跨机 settings/plugins），且本机已有 live 文件
      const targets = planItems.filter(p => p.warn && p.action === 'apply' && p.livePath)
        .map(p => {
          const livePath = resolveLivePath(spec, p.logicalPath)
          return { shadowPath: p.remotePath, logicalPath: p.logicalPath, livePath, warn: p.warn }
        })
        .filter(t => t.livePath)
      const fileList = targets.length
        ? targets.map((f, i) => `${i + 1}. ${f.shadowPath}（本机：${displayPath(f.livePath)}）`).join('\n')
        : '（无）'
      const prompt = substituteParams(REMOTE_ALIGN_PROMPT_ZH, {
        shadowDir: repoDir,
        settingsFile: roots.settingsFile, profiles: roots.profiles,
        backupDir, apiBase: APIPROXY_BASE,
        fileCount: targets.length, fileList,
      })
      const job = createAgentRunJob({
        prompt, dir: homedir(), jobs: remoteAlignRunJobs, logger: ctx.logger, sessions: sessionsSvc, token: eff.token,
        onFinish: () => {
          // 对齐成功后补一次同步把合并结果推上去（延迟 + 锁重试）
          if (job.code === 0 && targets.length > 0) {
            const post = async (n) => {
              const release = await acquireLock(lockFile)
              if (release === null) { if (n < 4) setTimeout(() => post(n + 1), 5000); return }
              activeDirections.add('upload')
              try { await runUpload(syncSettings()) }
              catch (e) { ctx.logger.warn(`dsh-sync: post-remote-align upload: ${e && e.message}`) }
              finally { activeDirections.delete('upload'); release() }
            }
            setTimeout(() => post(0).catch(e => ctx.logger.warn(`dsh-sync: post-remote-align upload: ${e && e.message}`)), 3000)
          }
        },
      })
      return { job, targets }
    }

    // 两个独立单向动作：启动时只下载；定时器只上传。autoSync 兼容旧配置键名，含义=自动上传。
    ctx.effect(() => {
      const runDirection = async (direction) => {
        await stateLoaded
        const eff = syncSettings()
        if (!eff.repoUrl || !eff.token) return
        if (activeDirections.size) return
        const release = await acquireLock(lockFile)
        if (release === null) return
        activeDirections.add(direction)
        try {
          if (direction === 'upload') await runUpload(eff)
          else await runDownload(eff, { force: false })
        } catch (e) { ctx.logger.warn(`dsh-sync: ${direction}: ${e && e.message}`) }
        finally { activeDirections.delete(direction); release() }
      }
      if (syncSettings().syncOnStartup) runDirection('download').catch(e => ctx.logger.warn(`dsh-sync: startup download setup: ${e && e.message}`))
      // autoSync=false 时启动绝不自动上传；true 也只按下方 interval 定时上传。
      const timer = setInterval(() => { if (syncSettings().autoSync) runDirection('upload').catch(e => ctx.logger.warn(`dsh-sync: periodic upload setup: ${e && e.message}`)) }, Math.max(5, (syncSettings().intervalMinutes || 30)) * 60 * 1000)
      if (typeof timer.unref === 'function') timer.unref()
      return () => clearInterval(timer)
    }, 'dsh-sync: directional-auto')

    // ── HTTP API ──
    ctx.effect(() => ctx.webServer.register({
      kind: 'prefix',
      path: '/dsh-sync/api',
      // [2026-11-27] dsh 0.2.0 把路由准入收归 webServer：register 新增 auth 策略
      // （anonymous/required/deny，默认 required），同时从 connection 移除
      // requestRejection/ConnectionRequestRejection。显式声明 required 与新老语义一致：
      // 老宿主忽略未知字段、仍由下面的能力探测栅栏把关；新宿主由准入层把关。
      auth: 'required',
      handler: async (req, res) => {
        // 与其它 host 路由一致的信任栅栏：connection 服务的 Host/Origin 检查
        // 加浏览器认证，防止本机任意网页跨站调用。
        // [2026-11-27] 0.2.0 已删除 connection.requestRejection —— 原来直接调用会抛
        // TypeError 冒泡出 handler，路由回 400 空 body，客户端 getJson 抛错而 refresh
        // 没有 catch，设置页「同步」永远停在加载中（用户实测：不停转圈）。
        // 改为能力探测：老宿主继续用原栅栏，新宿主交给上面的 auth 准入层。
        const rejection = typeof (ctx.connection && ctx.connection.requestRejection) === 'function'
          ? ctx.connection.requestRejection(req)
          : undefined
        if (rejection !== undefined) {
          res.writeHead(rejection)
          res.end()
          return
        }
        try {
          const url = new URL(req.url || '/', 'http://dsh.local')
          const apiPath = url.pathname.replace(/\/+$/, '')
          const query = url.searchParams

          // GET /dsh-sync/api/status
          if (req.method === 'GET' && apiPath.endsWith('/dsh-sync/api/status')) {
            await stateLoaded
            const eff = syncSettings()
            const { token, ...safe } = eff
            const repoExists = await fsP.access(join(repoDir, '.git')).then(() => true).catch(() => false)
            sendJson(res, 200, { configOk: !!Config, schemaOk: !!Schema, configError: configError || null,
              repoUrl: eff.repoUrl, branch: eff.branch, dir: displayPath(repoDir), repoExists,
              instanceId: state.instanceId,
              gitAvailable: await gitAvailable(eff.gitBinary),
              lastSyncAt: state.lastSyncAt, lastResult: state.lastResult,
              autoSync: eff.autoSync, syncOnStartup: eff.syncOnStartup,
              intervalMinutes: eff.intervalMinutes, conflictMode: eff.conflictMode,
              syncSkills: eff.syncSkills, syncSessions: eff.syncSessions,
              syncSettings: eff.syncSettings, syncPlugins: eff.syncPlugins,
              syncMemory: eff.syncMemory, syncKnowledge: eff.syncKnowledge,
              sessionsParts: eff.sessionsParts !== false,   // [2026-11-04] 设置面板开关回填依据
              sessionsDeleteSync: eff.sessionsDeleteSync !== false,   // 删除传导开关回填
              rollbackGuard: eff.rollbackGuard !== false,             // 持久防回滚开关回填
              // [2026-11-11 UI 化] 体积自愈配置回填（设置面板）
              repoGcThresholdMB: eff.repoGcThresholdMB || 500,
              gcOrphanRatio: Number(eff.gcOrphanRatio) > 0 ? Number(eff.gcOrphanRatio) : 0.5,
              gcOrphanMinPackMB: Number(eff.gcOrphanMinPackMB) > 0 ? Number(eff.gcOrphanMinPackMB) : 64,
              rebuildAutoEnabled: eff.rebuildAutoEnabled !== false,
              rebuildEveryUploads: Number(eff.rebuildEveryUploads) > 0 ? Math.floor(Number(eff.rebuildEveryUploads)) : 0,
              /* [9999.9.47] C 车道开关回填（11-18 毁容事故教训：运行时值不可见=排查挖了一上午 git） */
              sqliteJsonlLane: eff.sqliteJsonlLane === true,
              sessionsJsonlLane: eff.sessionsJsonlLane === true,
              strategies: {
                skills: STRATEGY_VALUES.includes(eff.skillsStrategy) ? eff.skillsStrategy : 'standalone',
                sessions: STRATEGY_VALUES.includes(eff.sessionsStrategy) ? eff.sessionsStrategy : 'merge',
                settings: STRATEGY_VALUES.includes(eff.settingsStrategy) ? eff.settingsStrategy : 'standalone',
                plugins: STRATEGY_VALUES.includes(eff.pluginsStrategy) ? eff.pluginsStrategy : 'standalone',
                knowledge: STRATEGY_VALUES.includes(eff.knowledgeStrategy) ? eff.knowledgeStrategy : 'merge',
                memory: STRATEGY_VALUES.includes(eff.memoryStrategy) ? eff.memoryStrategy : 'merge',
              },
              snapshot: { skills: eff.snapshotSkills === true, auto: eff.snapshotAuto !== false, localKeep: eff.snapshotLocalKeep || 30 },
              hasToken: typeof token === 'string' && token !== '',
              syncing: activeDirections.size > 0,
              pendingConflict: state.lastResult && state.lastResult.push && state.lastResult.push.conflict === true
                ? { branch: state.lastPushedBranch, prNumber: state.lastPrNumber } : null,
              bothModifiedPending: Object.keys(state.pendingBoth && typeof state.pendingBoth === 'object' ? state.pendingBoth : {}),
              settingsPreserved: !!(state.lastResult && state.lastResult.push && state.lastResult.push.settingsPreserved),
              alignRunning: alignState.active,
            })
            return
          }

          // POST /dsh-sync/api/upload → 本地 → 云
          if (req.method === 'POST' && apiPath.endsWith('/dsh-sync/api/upload')) {
            await stateLoaded
            const eff = syncSettings()
            if (!eff.repoUrl || !eff.token) { sendJson(res, 400, { error: '未配置仓库或令牌' }); return }
            const release = await acquireLock(lockFile)
            if (release === null) { sendJson(res, 400, { error: '另一个同步进程正在运行' }); return }
            try {
              activeDirections.add('upload')
              assertUniqueCloudOwners(await localOwners(join(dshHome(), 'sessions')))
              const r = await runUpload(eff)
              sendJson(res, 200, r)
            } catch (e) { sendJson(res, 400, { error: String(e && e.message || e) }) }
            finally { activeDirections.delete('upload'); release() }
            return
          }
          // POST /dsh-sync/api/download → 云 → 本地（先拍安全快照）
          if (req.method === 'POST' && apiPath.endsWith('/dsh-sync/api/download')) {
            await stateLoaded
            const eff = syncSettings()
            if (!eff.repoUrl || !eff.token) { sendJson(res, 400, { error: '未配置仓库或令牌' }); return }
            const release = await acquireLock(lockFile)
            if (release === null) { sendJson(res, 400, { error: '另一个同步进程正在运行' }); return }
            try {
              // 强制覆盖是用户显式确认的单次操作：必须先把本机 sessions 整组原样备份，
              // 包括尚未落盘的宿主内存尾巴。普通下载仍按 snapshotSafety 配置，不堆自动快照。
              const body = await readJsonBody(req)
              const force = body.force === true
              /* [2026-11-29] 只要本次下载「可能覆盖本机」，就先整组备份——包括
                 rollbackGuard=false（允许回滚）的普通下载，不只 force。 */
              const mayOverwrite = force || eff.rollbackGuard === false
              let safetyName
              if (mayOverwrite) {
                safetyName = `pre-force-download-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`
                try {
                  const liveSessions = join(dshHome(), 'sessions')
                  const liveBackup = join(syncDir, 'snapshots', safetyName, 'sessions')
                  await fsP.mkdir(liveBackup, { recursive: true })
                  await copyTree(liveSessions, liveBackup, {})
                  await ctx.inject(['sessions'], async (svcs) => {
                    for (const sid of Object.keys(state.lastCloudSessions || {})) {
                      try {
                        const s = svcs?.sessions?.get(sid)
                        if (!s || typeof s.snapshotEvents !== 'function' || !sessionsJsonl) continue
                        const evs = s.snapshotEvents()
                        if (!Array.isArray(evs) || !evs.length || typeof s.header?.cwd !== 'string') continue
                        const memLines = [JSON.stringify(s.header), ...evs.map(e => JSON.stringify(e))]
                        const memPath = join(liveBackup, encodeWorkspaceDir(s.header.cwd), sid, 'session.v4.jsonl.zstd')
                        await fsP.mkdir(join(memPath, '..'), { recursive: true })
                        await fsP.writeFile(memPath, sessionsJsonl.buildSessionZstd(memLines))
                      } catch (e) { try { ctx.logger?.warn?.('dsh-sync: 强制覆盖内存备份 ' + sid + ': ' + String((e && e.message) || e)) } catch {} }
                    }
                  })
                } catch (e) {
                  sendJson(res, 400, { error: '强制覆盖前备份失败，已取消下载：' + String((e && e.message) || e) })
                  return
                }
              } else if (eff.snapshotSafety === true) {
                safetyName = `pre-download-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`
                try { await createLocalSnapshot(eff, safetyName) } catch {}
              }
              activeDirections.add('download')
              const r = await runDownload(eff, { force })
              sendJson(res, 200, { ...r, safetySnapshot: safetyName })
            } catch (e) { sendJson(res, 400, { error: String(e && e.message || e) }) }
            finally { activeDirections.delete('download'); release() }
            return
          }

          // POST /dsh-sync/api/stop → 安全停止当前同步（杀 git 进程树；.lock 随原请求 finally 释放）
          if (req.method === 'POST' && apiPath.endsWith('/dsh-sync/api/stop')) {
            const n = stopActiveGitJobs()
            if (n === 0) { sendJson(res, 400, { error: '当前没有正在运行的同步 git 进程' }); return }
            sendJson(res, 200, { stopped: n })
            return
          }

          // PUT /dsh-sync/api/settings
          if (req.method === 'PUT' && apiPath.endsWith('/dsh-sync/api/settings')) {
            const body = await readJsonBody(req)
            await stateLoaded
            const patch = {}
            let settingsPersistFailed = null
            for (const key of ['repoUrl', 'branch', 'gitBinary', 'conflictMode', 'downloadWorkspacePath']) {
              if (typeof body[key] === 'string' && body[key] !== '') patch[key] = body[key]
            }
            /* [2026-11-04 修正] sessionsParts 是布尔开关，曾被误放进这个「策略枚举」组——
               策略组只收 STRATEGY_VALUES（'standalone'/'merge'）里的字符串，布尔值永远不匹配，
               于是设置面板就算传了它也存不进去（静默丢弃）。挪到下面的布尔组。 */
            for (const key of ['skillsStrategy', 'sessionsStrategy', 'settingsStrategy', 'pluginsStrategy', 'knowledgeStrategy', 'memoryStrategy']) {
              if (STRATEGY_VALUES.includes(body[key])) patch[key] = body[key]
            }
            for (const key of ['snapshotSkills', 'snapshotAuto']) {
              if (typeof body[key] === 'boolean') patch[key] = body[key]
            }
            if (typeof body.snapshotLocalKeep === 'number' && body.snapshotLocalKeep >= 1) patch.snapshotLocalKeep = Math.floor(body.snapshotLocalKeep)
            for (const key of ['autoSync', 'syncOnStartup', 'syncSkills', 'syncSessions', 'syncSettings', 'syncPlugins', 'syncKnowledge', 'syncMemory', 'sessionsParts', 'sessionsDeleteSync', 'rollbackGuard']) {
              if (typeof body[key] === 'boolean') patch[key] = body[key]
            }
            if (typeof body.intervalMinutes === 'number' && body.intervalMinutes >= 1) patch.intervalMinutes = body.intervalMinutes
            if (typeof body.maxUploadFileMB === 'number' && body.maxUploadFileMB >= 1) patch.maxUploadFileMB = Math.floor(body.maxUploadFileMB)
            if (typeof body.repoGcThresholdMB === 'number' && body.repoGcThresholdMB >= 10) patch.repoGcThresholdMB = Math.floor(body.repoGcThresholdMB)
            // [2026-11-11 UI 化] 孤儿占比线（0.05-1）/体积下限（≥8MB）/自动删仓重建总闸
            if (typeof body.gcOrphanRatio === 'number' && body.gcOrphanRatio >= 0.05 && body.gcOrphanRatio <= 1) patch.gcOrphanRatio = body.gcOrphanRatio
            if (typeof body.gcOrphanMinPackMB === 'number' && body.gcOrphanMinPackMB >= 8) patch.gcOrphanMinPackMB = Math.floor(body.gcOrphanMinPackMB)
            if (typeof body.rebuildAutoEnabled === 'boolean') patch.rebuildAutoEnabled = body.rebuildAutoEnabled
            // token: non-empty sets; null/'' clears. Never echoed.
            let clearToken = false
            if (typeof body.token === 'string' && body.token !== '') patch.token = body.token
            if (body.token === null || body.token === '') clearToken = true
            // 私仓硬校验：带 repoUrl+token（首次或换仓库）时拒绝公共仓库
            if (patch.token && (patch.repoUrl || syncSettings().repoUrl)) {
              const checkUrl = patch.repoUrl || syncSettings().repoUrl
              const check = await checkRepoPrivate(patch.token, checkUrl)
              if (!check.ok) { sendJson(res, 400, { error: check.error, isPublic: !!check.isPublic }); return }
            }
            if (clearToken) delete settingsOverrides.token
            else Object.assign(settingsOverrides, patch)
            // 0.1.7 持久化：平铺 patch 挂进 sync: 子对象；token 清空走 mutate.unset
            if (ctx.settings && typeof ctx.settings.update === 'function') {
              try {
                // 延后构建：启动期有 cosmokit 并发 import 竞态，用户点保存时再（带重试）建
                await ensureConfig()
                if (!Config) throw new Error("Config 仍不可用: " + (configError || "Schema 为 null"))
                if (Object.keys(patch).length > 0) await ctx.settings.update(SYNC_SETTINGS_NS, { sync: patch })
                if (clearToken) await ctx.settings.mutate(SYNC_SETTINGS_NS, [{ op: 'unset', path: ['sync', 'token'] }])
              } catch (e) {
                // host 侧 Config 在加载期已固化为 null（竞态），settings 服务这条路走不通。
                // 直接写回 profile —— 与 settings 服务写的是同一个文件，效果等价。
                try {
                  writeProfileFileSync(syncSettings(), clearToken)
                  settingsPersistFailed = null
                } catch (e2) {
                  settingsPersistFailed = ((e && e.message) || String(e)) + " | 直写回退失败: " + ((e2 && e2.message) || String(e2))
                }
              }
            }
            const eff = syncSettings()
            const { token, ...safe } = eff
            // 设置写回失败必须让 UI 知道：原来只 warn，界面仍提示「已保存」→ 重启即丢
            // 诊断：把本次保存收到的字段与走哪条路径落盘，便于定位"改了没生效"
            try {
              const __fs = require('node:fs')
              const __dir = typeof dshHome === 'function' ? dshHome() : null
              if (__dir) {
                __fs.mkdirSync(join(__dir, 'logs'), { recursive: true })
                __fs.appendFileSync(join(__dir, 'logs', 'dsh-sync-init.log'), `${new Date().toISOString()} PUT patchKeys=[${Object.keys(patch)}] eff={intervalMinutes:${syncSettings().intervalMinutes},syncMemory:${syncSettings().syncMemory},sessionsStrategy:${syncSettings().sessionsStrategy},snapshotLocalKeep:${syncSettings().snapshotLocalKeep},sessionsDeleteSync:${syncSettings().sessionsDeleteSync},rollbackGuard:${syncSettings().rollbackGuard}} fail=${settingsPersistFailed ? JSON.stringify(settingsPersistFailed) : 'none'}\n`)
              }
            } catch {}
            if (settingsPersistFailed) { sendJson(res, 500, { error: "设置写回失败（仅本次运行生效，重启会丢）: " + settingsPersistFailed + (configError ? " [Config层: " + configError + "]" : "") }); return }
            // 诊断：把本次保存收到的字段与走哪条路径落盘，便于定位"改了没生效"
            try {
              const __fs = require('node:fs')
              const __dir = typeof dshHome === 'function' ? dshHome() : null
              if (__dir) {
                __fs.mkdirSync(join(__dir, 'logs'), { recursive: true })
                __fs.appendFileSync(join(__dir, 'logs', 'dsh-sync-init.log'), `${new Date().toISOString()} PUT patchKeys=[${Object.keys(patch)}] eff={intervalMinutes:${syncSettings().intervalMinutes},syncMemory:${syncSettings().syncMemory},sessionsStrategy:${syncSettings().sessionsStrategy},snapshotLocalKeep:${syncSettings().snapshotLocalKeep},sessionsDeleteSync:${syncSettings().sessionsDeleteSync},rollbackGuard:${syncSettings().rollbackGuard}} fail=${settingsPersistFailed ? JSON.stringify(settingsPersistFailed) : 'none'}\n`)
              }
            } catch {}
            sendJson(res, 200, { settings: safe, hasToken: typeof token === 'string' && token !== '' })
            return
          }

          // POST /dsh-sync/api/conflict/run {prNumber?, branch?} → AI resolves
          if (req.method === 'POST' && apiPath.endsWith('/dsh-sync/api/conflict/run')) {
            const body = await readJsonBody(req)
            await stateLoaded
            const eff = syncSettings()
            if (!eff.repoUrl || !eff.token) { sendJson(res, 400, { error: '未配置仓库或令牌' }); return }
            // [2026-11-12 AI 冲突处理平台化] GitCode 用原版指引（PRIVATE-TOKEN + API squash 合并，生产实测）；
            // GitHub/Gitee 用通用模板（CONFLICT_PROMPT_GENERIC）：解完冲突后 sync tip 已是 main 后代，
            // 直推 main 即 fast-forward——不调平台合并 API，天然绕开 Gitee 强制审查（405）。
            const __pd = detectPlatform(eff.repoUrl)
            const promptTmpl = (__pd && __pd.platform === 'gitcode') ? CONFLICT_PROMPT_ZH : CONFLICT_PROMPT_GENERIC
            const branch = body.branch || state.lastPushedBranch
            const prNumber = body.prNumber || state.lastPrNumber
            if (!branch || !prNumber) { sendJson(res, 400, { error: '没有待解决的冲突 PR' }); return }
            const prompt = substituteParams(promptTmpl, {
              repoUrl: eff.repoUrl, shadowDir: repoDir, branch, prNumber, token: eff.token,
              remoteUrl: authedUrl(eff.repoUrl, eff.token), baseBranch: eff.branch || 'main',
            })
            const job = createAgentRunJob({ prompt, dir: homedir(), jobs: conflictRunJobs, logger: ctx.logger, sessions: sessionsSvc, token: eff.token })
            sendJson(res, 202, { jobId: job.id, status: job.status })
            return
          }

          // GET /dsh-sync/api/conflict/run?id= → job status/output
          if (req.method === 'GET' && apiPath.endsWith('/dsh-sync/api/conflict/run')) {
            const id = query.get('id') || ''
            const job = conflictRunJobs.get(id)
            if (job === undefined) { sendJson(res, 404, { error: 'job not found' }); return }
            sendJson(res, 200, { ...job, output: (job.output || '').slice(-32 * 1024) })
            return
          }

          // POST /dsh-sync/api/align/run → 只对齐：显式只读对账后交 agent 合并，
          // 不执行旧的 push→pull 双向同步；合并完成后只上传结果。
          if (req.method === 'POST' && apiPath.endsWith('/dsh-sync/api/align/run')) {
            await stateLoaded
            const eff = syncSettings()
            if (!eff.repoUrl || !eff.token) { sendJson(res, 400, { error: '未配置仓库或令牌' }); return }
            const release = await acquireLock(lockFile)
            if (release === null) { sendJson(res, 400, { error: '另一个同步进程正在运行' }); return }
            let rec = null
            try {
              await ensureShadowRepo(eff.gitBinary, eff, repoDir)
              rec = await reconcileRemote(eff.gitBinary, eff, { repoDir, instanceId: state.instanceId, state, logger: ctx.logger })
              await saveState()
            } catch (e) { release(); sendJson(res, 400, { error: '对账预检失败：' + String(e && e.message || e) }); return }
            finally { release() }
            const fresh = (rec && Array.isArray(rec.bothModified)) ? rec.bothModified : []
            state.pendingBoth = state.pendingBoth && typeof state.pendingBoth === 'object' ? state.pendingBoth : {}
            const both = [...fresh, ...Object.keys(state.pendingBoth)
              .filter(p => !fresh.some(f => f.shadowPath === p))
              .map(p => {
                const livePath = resolveLivePath(syncSpec(eff, defaultRoots(), state.instanceId), p)
                return livePath ? { shadowPath: p, livePath, baseCommit: state.pendingBoth[p] } : null
              })
              .filter(Boolean)]
            const job = await startAlignJob(eff, both)
            sendJson(res, 202, {
              jobId: job.id, status: job.status,
              bothModified: both.map(f => f.shadowPath),
              reconcile: rec ? { applied: rec.applied, bothModified: rec.bothModified.length, remoteDeleted: rec.remoteDeleted } : null,
            })
            return
          }

          // GET /dsh-sync/api/align/run?id= → job status/output
          if (req.method === 'GET' && apiPath.endsWith('/dsh-sync/api/align/run')) {
            const id = query.get('id') || ''
            const job = alignRunJobs.get(id)
            if (job === undefined) { sendJson(res, 404, { error: 'job not found' }); return }
            sendJson(res, 200, { ...job, output: (job.output || '').slice(-32 * 1024) })
            return
          }

          // POST /dsh-sync/api/prune-branches → 清理已合并的 sync/* 遗留分支。
          // squash 合并后分支 tip 不在 main 历史里，merge-base 判不了，改用
          // 「已合并 PR 的 head 分支名」集合来判定
          if (req.method === 'POST' && apiPath.endsWith('/dsh-sync/api/prune-branches')) {
            await stateLoaded
            const eff = syncSettings()
            if (!eff.repoUrl || !eff.token) { sendJson(res, 400, { error: '未配置仓库或令牌' }); return }
            const parsed = detectPlatform(eff.repoUrl)
            if (!parsed) { sendJson(res, 400, { error: '仅支持 gitcode.com / github.com / gitee.com 仓库' }); return }
            const hasShadow = await fsP.access(join(repoDir, '.git')).then(() => true).catch(() => false)
            if (!hasShadow) { sendJson(res, 400, { error: '影子仓库未初始化，先同步一次' }); return }
            const remote = authedUrl(eff.repoUrl, eff.token)
            try { await gitExec(eff.gitBinary, ['fetch', remote, eff.branch], repoDir) } catch (e) {
              sendJson(res, 400, { error: 'fetch 失败：' + String(e && e.message || e) }); return
            }
            // 收集已合并 PR 的 head 分支（翻页直到取完，上限 20 页 × 100）
            const mergedHeads = new Set()
            for (let page = 1; page <= 20; page++) {
              const r = await platformRequest(eff.token, parsed.platform, 'GET', `/repos/${parsed.owner}/${parsed.repo}/pulls?state=merged&per_page=100&page=${page}`, undefined, { apiBase: parsed.apiBase })
              if (!r.ok || !Array.isArray(r.json) || r.json.length === 0) break
              for (const pr of r.json) { if (pr.head && pr.head.ref) mergedHeads.add(pr.head.ref) }
              if (r.json.length < 100) break
            }
            const ls = await gitExec(eff.gitBinary, ['ls-remote', '--heads', remote, 'refs/heads/sync/*'], repoDir).catch(() => '')
            const refs = ls.split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => {
              const [sha, ref] = l.split(/\t/)
              return { sha, branch: String(ref || '').replace('refs/heads/', '') }
            }).filter(x => x.branch)
            const deleted = [], kept = [], errors = []
            for (const { branch } of refs) {
              if (!mergedHeads.has(branch)) { kept.push(branch); continue }
              try {
                await gitExec(eff.gitBinary, ['push', remote, '--delete', branch], repoDir)
                deleted.push(branch)
              } catch (e) { errors.push(`${branch}: ${String(e && e.message || e).slice(0, 120)}`) }
            }
            sendJson(res, 200, { deleted, kept, errors, scanned: refs.length })
            return
          }

          // GET /dsh-sync/api/repo/check → 本地影子仓体积画像（只读）：pack 体积 / 孤儿占比 /
          // 松散对象 / 基线 commit / 双触发线判定。供设置页「检查仓库体积」按钮。
          if (req.method === 'GET' && apiPath.endsWith('/dsh-sync/api/repo/check')) {
            await stateLoaded
            const eff = syncSettings()
            try {
              const st = await packOrphanStats(eff.gitBinary, repoDir)
              const gcThreshold = Number(eff.repoGcThresholdMB) > 0 ? Number(eff.repoGcThresholdMB) : 500
              const ratioLine = Number(eff.gcOrphanRatio) > 0 ? Number(eff.gcOrphanRatio) : GC_ORPHAN_RATIO
              const floorMb = Number(eff.gcOrphanMinPackMB) > 0 ? Number(eff.gcOrphanMinPackMB) : GC_ORPHAN_MIN_PACK_MB
              const commit = await gitCurrentCommit(eff.gitBinary, repoDir).catch(() => null)
              const needGc = st.mb >= gcThreshold || (st.mb >= floorMb && st.orphanRatio >= ratioLine)
              const pd = detectPlatform(eff.repoUrl)
              sendJson(res, 200, {
                mb: Math.round(st.mb * 10) / 10,
                inPack: st.inPack, loose: st.looseCount, reachable: st.reachable,
                orphans: st.orphans, orphanRatio: Math.round(st.orphanRatio * 1000) / 1000,
                gcThresholdMb: gcThreshold, orphanLinePct: Math.round(ratioLine * 100),
                gcOrphanMinPackMB: floorMb, rebuildAutoEnabled: eff.rebuildAutoEnabled !== false,
                // [2026-11-16 9999.9.42] auto-squash 退役后语义=「距上次重建上传轮数」，UI 维护块显示
                roundsSinceRebuild: Number(state && state.uploadsSinceSquash) || 0,
                needGc, commit,
                // [2026-11-11 多平台] 平台画像：platform/label 供维护块徽标；rebuildSupported 决定按钮可用
                platform: pd ? pd.platform : null, platformLabel: pd ? pd.label : null,
                rebuildSupported: !!pd, isGitCode: pd ? pd.platform === 'gitcode' : !!parseRepoUrl(eff.repoUrl), hasToken: !!eff.token,
              })
            } catch (e) { sendJson(res, 500, { error: String((e && e.message) || e) }) }
            return
          }

          // POST /dsh-sync/api/repo/rebuild → 手动删仓重建（危险操作：client 侧已 confirm；
          // 服务端再校验 GitCode 远端 + 令牌 + 同步锁）。与自动阶梯共用 forceRebuildCloudRepo。
          if (req.method === 'POST' && apiPath.endsWith('/dsh-sync/api/repo/rebuild')) {
            await stateLoaded
            const eff = syncSettings()
            if (!eff.repoUrl || !eff.token) { sendJson(res, 400, { error: '未配置仓库或令牌' }); return }
            if (!detectPlatform(eff.repoUrl)) { sendJson(res, 400, { error: '不支持的平台（仅 gitcode.com / github.com / gitee.com 远端可删仓重建）' }); return }
            const release = await acquireLock(lockFile)
            if (release === null) { sendJson(res, 400, { error: '另一个同步进程正在运行，稍后再试' }); return }
            try {
              const r = await forceRebuildCloudRepo(eff, repoDir, state, ctx.logger, '手动删仓重建（设置页按钮）')
              /* [2026-11-16 9999.9.42] rebuild 成功时 forceRebuildCloudRepo 已清零轮数计数，
                 此处落盘（自动路径由 runUpload 计数段 saveState 兜住）。 */
              if (r.ok) { try { await saveState() } catch {} }
              sendJson(res, r.ok ? 200 : 400, r)
            } catch (e) { sendJson(res, 500, { error: String((e && e.message) || e) }) }
            finally { release() }
            return
          }

          // POST /dsh-sync/api/snapshot/run {name?, cloud?} → 打快照；勾选 cloud 才上 git
          if (req.method === 'POST' && apiPath.endsWith('/dsh-sync/api/snapshot/run')) {
            const body = await readJsonBody(req)
            await stateLoaded
            const eff = syncSettings()
            if (!eff.repoUrl || !eff.token) { sendJson(res, 400, { error: '未配置仓库或令牌' }); return }
            let name = sanitizeSnapshotName(body.name)
            if (!name) name = `manual-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`
            const dup = await fsP.access(join(syncDir, 'snapshots', name)).then(() => true).catch(() => false)
            if (dup) name = `${name}-${Date.now()}`
            const dir = await createLocalSnapshot(eff, name)
            let promoted = false, promoteResult = null
            if (body.cloud === true) {
              const release = await acquireLock(lockFile)
              if (release === null) { sendJson(res, 400, { error: '另一个同步进程正在运行，稍后再试' }); return }
              try {
                promoteResult = await promoteSnapshotToCloud(eff.gitBinary, eff, { repoDir, instanceId: state.instanceId, state, logger: ctx.logger }, name, dir)
                promoted = promoteResult.promoted === true
                if (promoted && !(state.cloudSnapshots || []).includes(name)) { state.cloudSnapshots.push(name); await saveState() }
              } catch (e) { sendJson(res, 400, { error: String(e && e.message || e) }); return }
              finally { release() }
            }
            const pruned = await pruneLocalSnapshots(join(syncDir, 'snapshots'), eff.snapshotLocalKeep || 30, state.cloudSnapshots).catch(() => [])
            sendJson(res, 200, { name, promoted, promoteResult, pruned })
            return
          }

          // GET /dsh-sync/api/snapshot/list → 本地快照 + 云端名单
          if (req.method === 'GET' && apiPath.endsWith('/dsh-sync/api/snapshot/list')) {
            await stateLoaded
            const dir = join(syncDir, 'snapshots')
            const local = []
            // 创建时间：①元数据文件（创建时写，最可靠）②名字里内嵌的 ISO 时间戳
            // ③目录 mtime。不用 birthtime——拷贝/同步后会变，跨设备不一致。
            const tsFromName = (n) => {
              // 名字里的时间是 toISOString() 生成的 UTC，解析必须当 UTC（补 Z），
              // 否则当本地时间会双重偏移（偏一个时区）。UI 再 toLocale 转本地显示。
              const m = String(n).match(/(\d{4}-\d{2}-\d{2})[T_](\d{2})[-:](\d{2})[-:](\d{2})/)
              if (m) { const d = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`); if (!isNaN(d)) return d.toISOString() }
              const d2 = String(n).match(/(\d{4}-\d{2}-\d{2})/)
              if (d2) { const d = new Date(`${d2[1]}T00:00:00Z`); if (!isNaN(d)) return d.toISOString() }
              return undefined
            }
            try {
              for (const ent of await fsP.readdir(dir, { withFileTypes: true })) {
                if (!ent.isDirectory()) continue
                let created = undefined
                try { created = (await fsP.readFile(join(dir, ent.name, '.snap-created'), 'utf8')).trim() || undefined } catch {}
                if (!created || isNaN(new Date(created))) created = tsFromName(ent.name)
                if (!created) { try { created = (await fsP.stat(join(dir, ent.name))).mtime.toISOString() } catch {} }
                local.push({ name: ent.name, created, inCloud: (state.cloudSnapshots || []).includes(ent.name) })
              }
            } catch {}
            local.sort((a, b) => b.name.localeCompare(a.name))
            sendJson(res, 200, { local, cloud: state.cloudSnapshots || [] })
            return
          }

          // POST /dsh-sync/api/snapshot/restore {name} → 恢复（先拍 pre-restore 安全快照）
          // POST /dsh-sync/api/snapshot/delete {name} → 删除本地快照（云端保留，可再取回）
          if (req.method === 'POST' && apiPath.endsWith('/dsh-sync/api/snapshot/delete')) {
            const body = await readJsonBody(req)
            await stateLoaded
            const name = sanitizeSnapshotName(body.name)
            if (!name) { sendJson(res, 400, { error: '缺少快照名' }); return }
            const dir = join(syncDir, 'snapshots', name)
            const exists = await fsP.access(dir).then(() => true).catch(() => false)
            if (!exists && !(state.cloudSnapshots || []).includes(name)) { sendJson(res, 404, { error: '没有这个快照' }); return }
            if (exists) {
              try { await fsP.rm(dir, { recursive: true, force: true }) }
              catch (e) { sendJson(res, 500, { error: String(e && e.message || e) }); return }
            }
            // 若云端也存在，从云端名单里一并摘除（避免 list 里出现取不到的幽灵项）
            if (state.cloudSnapshots && state.cloudSnapshots.includes(name)) {
              state.cloudSnapshots = state.cloudSnapshots.filter(n => n !== name)
              await saveState()
            }
            sendJson(res, 200, { name, removed: true })
            return
          }

          // POST /dsh-sync/api/snapshot/rename {name, newName} → 重命名本地+云端名单
          if (req.method === 'POST' && apiPath.endsWith('/dsh-sync/api/snapshot/rename')) {
            const body = await readJsonBody(req)
            await stateLoaded
            const name = sanitizeSnapshotName(body.name)
            const newName = sanitizeSnapshotName(body.newName)
            if (!name || !newName) { sendJson(res, 400, { error: '缺少快照名' }); return }
            if (name === newName) { sendJson(res, 400, { error: '新旧名字相同' }); return }
            const from = join(syncDir, 'snapshots', name)
            const to = join(syncDir, 'snapshots', newName)
            const hasFrom = await fsP.access(from).then(() => true).catch(() => false)
            if (!hasFrom) { sendJson(res, 404, { error: '本地没有这个快照' }); return }
            const hasTo = await fsP.access(to).then(() => true).catch(() => false)
            if (hasTo) { sendJson(res, 409, { error: '同名快照已存在' }); return }
            try { await fsP.rename(from, to) }
            catch (e) { sendJson(res, 500, { error: String(e && e.message || e) }); return }
            if (state.cloudSnapshots && state.cloudSnapshots.includes(name)) {
              state.cloudSnapshots = state.cloudSnapshots.map(n => n === name ? newName : n)
              await saveState()
            }
            sendJson(res, 200, { name, newName })
            return
          }

          if (req.method === 'POST' && apiPath.endsWith('/dsh-sync/api/snapshot/restore')) {
            const body = await readJsonBody(req)
            await stateLoaded
            const eff = syncSettings()
            if (!eff.repoUrl || !eff.token) { sendJson(res, 400, { error: '未配置仓库或令牌' }); return }
            const name = sanitizeSnapshotName(body.name)
            if (!name) { sendJson(res, 400, { error: '缺少快照名' }); return }
            let srcDir = join(syncDir, 'snapshots', name)
            const localExists = await fsP.access(srcDir).then(() => true).catch(() => false)
            if (!localExists) {
              if (!(state.cloudSnapshots || []).includes(name)) { sendJson(res, 404, { error: `本地与云端都没有快照 ${name}` }); return }
              const release = await acquireLock(lockFile)
              if (release === null) { sendJson(res, 400, { error: '另一个同步进程正在运行，稍后再试' }); return }
              try {
                const remote = authedUrl(eff.repoUrl, eff.token)
                await gitExec(eff.gitBinary, ['fetch', remote, eff.branch], repoDir)
                const cloudPath = `backup/${state.instanceId}/snapshots/${name}`
                await gitExec(eff.gitBinary, ['checkout', 'FETCH_HEAD', '--', cloudPath], repoDir)
                await copyTree(join(repoDir, cloudPath), srcDir, {})
                await gitExec(eff.gitBinary, ['reset', '--hard', 'FETCH_HEAD'], repoDir).catch(() => {})
                if (!(state.cloudSnapshots || []).includes(name)) { state.cloudSnapshots.push(name); await saveState() }
              } catch (e) { sendJson(res, 400, { error: String(e && e.message || e) }); return }
              finally { release() }
            }
            // 恢复前给当前状态拍安全快照（opt-in：snapshotSafety===true 才建，用户不要自动快照）
            let safetyName
            if (eff.snapshotSafety === true) {
              safetyName = `pre-restore-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`
              try { await createLocalSnapshot(eff, safetyName) } catch {}
            }
            // 反向写回 live（快照里有哪些组就恢复哪些）
            const spec = snapshotMirrorSpec(eff, defaultRoots(), state.instanceId, name)
            const restored = [], excisionSkips = []
            for (const group of spec) {
              for (const src of group.sources) {
                const snapPath = join(syncDir, src.to)   // src.to 已含 snapshots/<名字>/ 前缀，快照根就是 syncDir
                const have = await fsP.access(snapPath).then(() => true).catch(() => false)
                if (!have) continue
                if (src.file) {
                  await fsP.mkdir(join(src.from, '..'), { recursive: true })
                  await fsP.copyFile(snapPath, src.from)
                } else {
                  // 2026-11-30: both local and fetched snapshots may predate an excision.
                  const beforeCopy = group.name === 'sessions' ? async (from, to) => {
                    const reason = await sessionExcisionFileReason(to, () => fsP.readFile(from), () => readSessionBuf(dirname(from), '::parts::'))
                    if (!reason) return true
                    const id = sessionIdForPayload(to)
                    excisionSkips.push({ id, reason })
                    reportExcisionSkip(ctx.logger, id, reason)
                    return false
                  } : undefined
                  await copyTree(snapPath, src.from, { includeFiles: src.includeFiles, excludeDirs: src.excludeDirs, excludeNames: src.excludeNames, followSymlinks: src.followSymlinks, beforeCopy })
                }
                if (!restored.includes(group.name)) restored.push(group.name)
              }
            }
            await pruneLocalSnapshots(join(syncDir, 'snapshots'), eff.snapshotLocalKeep || 30, state.cloudSnapshots).catch(() => [])
            // 恢复把 cordis.patch.yml 写回了，但插件内存里的 liveSettings 还是旧值 ——
            // 恢复后只上传恢复结果；旧双向 runSync 已退役。
            refreshLive()
            await new Promise((r) => setTimeout(r, 500))
            const releaseRestore = await acquireLock(lockFile)
            if (releaseRestore) {
              activeDirections.add('upload')
              try { await runUpload(syncSettings()) }
              catch (e) { ctx.logger.warn(`dsh-sync: post-restore upload: ${e && e.message}`) }
              finally { activeDirections.delete('upload'); releaseRestore() }
            }
            sendJson(res, 200, { restored, safetySnapshot: safetyName, ...(excisionSkips.length ? { excisionSkips } : {}) })
            return
          }

          // GET /dsh-sync/api/remote/browse → 实例列表 + 根目录树
          if (req.method === 'GET' && apiPath.endsWith('/dsh-sync/api/remote/browse')) {
            await stateLoaded
            const eff = syncSettings()
            if (!eff.repoUrl || !eff.token) { sendJson(res, 400, { error: '未配置仓库或令牌' }); return }
            if (!(await gitAvailable(eff.gitBinary))) { sendJson(res, 400, { error: 'PATH 上找不到 git' }); return }
            try {
              const result = await browseRemote(eff.gitBinary, eff, { repoDir, state })
              sendJson(res, 200, result)
            } catch (e) { sendJson(res, 400, { error: String(e && e.message || e) }) }
            return
          }

          // GET /dsh-sync/api/remote/tree?path= → 子目录内容（只读浏览）
          if (req.method === 'GET' && apiPath.endsWith('/dsh-sync/api/remote/tree')) {
            await stateLoaded
            const eff = syncSettings()
            if (!eff.repoUrl || !eff.token) { sendJson(res, 400, { error: '未配置仓库或令牌' }); return }
            try {
              const result = await browseRemoteTree(eff.gitBinary, eff, { repoDir }, query.get('path') || '')
              sendJson(res, 200, result)
            } catch (e) { sendJson(res, 400, { error: String(e && e.message || e) }) }
            return
          }

          // POST /dsh-sync/api/remote/pull {paths, apply?} → 预览计划 / 应用拉取
          // apply=false（默认）→ 只返回计划（哪些可拉、哪些被阻止及原因），不写盘
          // apply=true → 拍 pre-remote-pull 安全快照 → 写入安全的文件 → 触发同步传播
          if (req.method === 'POST' && apiPath.endsWith('/dsh-sync/api/remote/pull')) {
            const body = await readJsonBody(req)
            await stateLoaded
            const eff = syncSettings()
            if (!eff.repoUrl || !eff.token) { sendJson(res, 400, { error: '未配置仓库或令牌' }); return }
            const hasShadow = await fsP.access(join(repoDir, '.git')).then(() => true).catch(() => false)
            if (!hasShadow) { sendJson(res, 400, { error: '影子仓库未初始化，先同步一次' }); return }
            await fetchBrowseRef(eff.gitBinary, eff, repoDir).catch(() => {})
            const planResult = await planRemotePull(eff.gitBinary, eff, { repoDir, state, roots: defaultRoots() }, body.paths || [])
            if (!body.apply) { sendJson(res, 200, planResult); return }
            const release = await acquireLock(lockFile)
            if (release === null) { sendJson(res, 400, { error: '另一个同步进程正在运行，稍后再试' }); return }
            let safetyName
            try {
              // pre-remote-pull 安全快照改 opt-in（同 pre-download）
              if (eff.snapshotSafety === true) {
                safetyName = `pre-remote-pull-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`
                try { await createLocalSnapshot(eff, safetyName) } catch {}
              }
              const applyResult = await applyRemotePullPlan(eff.gitBinary, eff, { repoDir, state, roots: defaultRoots() }, planResult.plan)
              // 远端拉取只写本机；需要传播时由用户点上传，不再触发旧双向同步。
              try { await pruneLocalSnapshots(join(syncDir, 'snapshots'), eff.snapshotLocalKeep || 30, state.cloudSnapshots) } catch {}
              sendJson(res, 200, { ...applyResult, safetySnapshot: safetyName, plan: planResult.plan })
            } catch (e) { sendJson(res, 400, { error: String(e && e.message || e) }) }
            finally { release() }
            return
          }

          // POST /dsh-sync/api/remote/align {paths} → AI 对齐：把选中的跨机
          // 文件与本机版本语义合并（逐键/并集），而非整文件覆盖。先拍安全快照，
          // 再启动 agent job 做合并。
          if (req.method === 'POST' && apiPath.endsWith('/dsh-sync/api/remote/align')) {
            const body = await readJsonBody(req)
            await stateLoaded
            const eff = syncSettings()
            if (!eff.repoUrl || !eff.token) { sendJson(res, 400, { error: '未配置仓库或令牌' }); return }
            const hasShadow = await fsP.access(join(repoDir, '.git')).then(() => true).catch(() => false)
            if (!hasShadow) { sendJson(res, 400, { error: '影子仓库未初始化，先同步一次' }); return }
            await fetchBrowseRef(eff.gitBinary, eff, repoDir).catch(() => {})
            const planResult = await planRemotePull(eff.gitBinary, eff, { repoDir, state, roots: defaultRoots() }, body.paths || [])
            const targets = planResult.plan.filter(p => p.warn && p.action === 'apply' && p.livePath)
            if (targets.length === 0) { sendJson(res, 400, { error: '选中的文件中没有需要 AI 对齐的项（跨机 settings/plugins）' }); return }
            const { job } = await startRemoteAlignJob(eff, planResult.plan)
            sendJson(res, 202, {
              jobId: job.id, status: job.status,
              bothModified: targets.map(t => t.remotePath),
              backupDir: job.dir,
            })
            return
          }

          // GET /dsh-sync/api/remote/align?id= → job status/output
          if (req.method === 'GET' && apiPath.endsWith('/dsh-sync/api/remote/align')) {
            const id = query.get('id') || ''
            const job = remoteAlignRunJobs.get(id)
            if (job === undefined) { sendJson(res, 404, { error: 'job not found' }); return }
            sendJson(res, 200, { ...job, output: (job.output || '').slice(-32 * 1024) })
            return
          }

          // GET /dsh-sync/api/remote/preview?path= → 文件内容预览（文本，上限 64KB）
          if (req.method === 'GET' && apiPath.endsWith('/dsh-sync/api/remote/preview')) {
            await stateLoaded
            const eff = syncSettings()
            if (!eff.repoUrl || !eff.token) { sendJson(res, 400, { error: '未配置仓库或令牌' }); return }
            const path = query.get('path') || ''
            if (!path) { sendJson(res, 400, { error: '缺少 path 参数' }); return }
            let refOk = true
            try { await gitExec(eff.gitBinary, ['rev-parse', '--verify', BROWSE_REF], repoDir) } catch { refOk = false }
            if (!refOk) { sendJson(res, 400, { error: '浏览 ref 不存在，先刷新远端' }); return }
            try {
              const buf = await gitShowBuf(eff.gitBinary, `${BROWSE_REF}:${path}`, repoDir)
              // 简单二进制检测：含 null byte → 二进制
              if (buf.includes(0)) { sendJson(res, 200, { path, binary: true, size: buf.length }); return }
              const text = buf.toString('utf8')
              const cap = 65536
              const truncated = text.length > cap
              sendJson(res, 200, { path, content: truncated ? text.slice(0, cap) : text, size: buf.length, truncated })
            } catch (e) { sendJson(res, 400, { error: String(e && e.message || e) }) }
            return
          }

          sendJson(res, 404, { error: 'not found' })
        } catch (error) { sendJson(res, 400, { error: String(error && error.message || error) }) }
      },
    }), 'dsh-sync: api route')
  },
}
