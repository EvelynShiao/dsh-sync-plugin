/* Generated from client/index.js by scripts/build-client.mjs — do not edit by hand.
 * Regenerate with: npm run build:client
 */
window.__ModuleLoader__.load({
  id: "@weibaohui/dsh-sync",
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" })
    var React = require("react")
    /**
     * dsh-plugin-dsh-sync - Browser half.
     *
     * Single surface: the host settings page section. (The sidebar footer entry
     * was removed by user decision — settings is the only entrance.) All
     * interactive controls are host primitives (@deepseek-ai/dsh-client-ui-
     * primitives); all colors come from the ui-theme `--dsw-*` token layers so
     * light/dark follows the shell; all copy comes from the locale registry
     * (`zh`/`en`). The client never sees the access token in cleartext — only
     * `hasToken`.
     */

    // React is a loader platform module. Under plain Node (contract tests) a
    // minimal createElement/hook shim keeps the source loadable for assertions.
    let __React = null
    try { __React = require('react') } catch {}
    if (!__React || typeof __React.createElement !== 'function') {
      __React = {
        createElement(type, props, ...kids) {
          return { type, props: props || {}, kids: kids.flat(9).filter(k => k !== null && k !== undefined && k !== false && k !== true || true) }
        },
        useState(init) { const v = [typeof init === 'function' ? init() : init]; return [v[0], x => { v[0] = typeof x === 'function' ? x(v[0]) : x }] },
        useEffect() {}, useMemo(fn) { return fn() }, useRef(v = null) { return { current: v } },
      }
    }
    const { createElement: h, useState, useEffect, useMemo, useRef } = __React

    // Platform module — always present in the loader's seeded require table.
    // Under plain Node (tests) it is absent; a tagged-element shim keeps the
    // tree structurally testable while every real surface ships primitives.
    let P = null
    try { P = require('@deepseek-ai/dsh-client-ui-primitives') } catch {}

    // NOTE: no class components in this module. A `class X extends
    // React.Component` error boundary defined here silently killed rendering in
    // the plugin loader — render-time crashes are handled by the try/catch inside
    // SettingsSection and recorded into globalThis.__skErrors instead.

    /** Idempotent stylesheet injection. */
    function ensureStyles() {
      if (typeof document === 'undefined' || document.getElementById('dshsync-styles')) return
      const holder = document.createElement('div')
      holder.id = 'dshsync-styles'
      holder.style.display = 'none'
      holder.innerHTML = STYLE
      document.head.appendChild(holder)
    }

    const prim = (name) => P && P[name]
      ? P[name]
      : function Shim(props) {
          const { children, ...rest } = props
          return h('button', { ...rest, 'data-p-shim': name }, children)
        }

    // Sessions service (client runtime): opens the conflict run's conversation
    // in the real UI. Resolved through dynamic ctx.inject; absence degrades the
    // 打开对话 button to hidden.
    let sessionsApi = null
    const sessionsSvc = () => sessionsApi

    // ── Locale ───────────────────────────────────────────────────────────────

    const NS = 'dshSync'

    const ZH = {
      title: '同步',
      panelWaiting: '正在读取同步状态…',
      panelUnavailable: '同步状态读取失败',
      panelUnavailableHint: '面板拿不到状态就会一直停在「正在读取」。上面是后端返回的原始错误；重开 DSH 后仍失败，请把这一行发给维护者。',
      syncing: '同步中，可能需要一分钟…',
      syncDone: '同步完成',
      syncFailed: '同步失败',
      repoMaintTitle: '仓库维护',
      repoRoundsLine: '距上次重建',
      repoCheckBtn: '检查仓库体积',
      rebuildBtn: '删仓重建（危险）',
      rebuildHint: '删除云端仓库并重建 + 重推当前基线（云端历史清零、基线 sha 不变、各端无感知）。仅在平台报体积超限且自动自愈无效时使用。删仓重建需令牌带 delete_repo 权限',
      rebuildConfirm: '确定删除云端仓库并重建？\n· 云端仓历史清零（本机影子仓/各端内容不受影响，基线会立即重推）\n· 重建前自动打 bundle 保险到本地\n确定继续？',
      rebuildDone: '删仓重建完成',
      rebuildFailed: '删仓重建失败',
      repoPackLine: '本地 pack',
      repoOrphans: '孤儿',
      repoLoose: '松散',
      repoCommit: '基线',
      repoCheckLines: '触发线',
      repoCheckHealthy: '✅ 健康：体积与孤儿均在触发线内，无需处理',
      repoCheckNeedGc: '⚠ 已达 gc 触发线：下次上传将自动瘦身',
      repoNotGitCode: '不支持的平台远端，删仓重建不可用（支持 gitcode.com / github.com / gitee.com）',
      repoPlatformLine: '平台',
      selfHealTitle: '体积自愈',
      selfHealHint: 'pack 体积 ≥「gc 体积线」，或 pack ≥「孤儿 gc 下限」且孤儿占比 ≥「孤儿占比线」时，上传自动 git gc 瘦身',
      gcThresholdLabel: 'gc 体积线（MB）',
      gcOrphanRatioLabel: '孤儿占比线（%）',
      gcOrphanMinPackLabel: '孤儿 gc 下限（MB）',
      rebuildAutoLabel: '自动删仓重建',
      rebuildAutoHint: '远端报体积超限（exceeds limit）时自动「删仓重建→重推基线」；关闭后仅本地 gc 重试+报错留人工处置。手动按钮不受此开关限制。删仓重建要求令牌带 delete_repo 权限',
      rebuildEveryLabel: '攒轮自动重建',
      rebuildEveryHint: '每 N 轮上传自动「删仓重建→重推基线」控制历史体积（0=关）。重建紧跟上传成功执行：云端先拉平再删仓，无数据损失。删仓重建要求令牌带 delete_repo 权限',
      snapshotDelete: '删除',
      snapshotRename: '重命名',
      snapshotDeleteConfirm: '确定删除快照 {name}？此操作不可恢复。',
      snapshotDeleted: '快照已删除',
      snapshotRenamePrompt: '重命名快照 {name}：',
      snapshotRenamed: '快照已重命名',
      uploadBtn: '上传',
      downloadBtn: '下载',
      uploadHint: '本地 → 云端：把本机的会话、设置、插件清单、技能、知识库推上去',
      downloadHint: '云端 → 本地：普通下载会保留本机领先云端的会话，防止未上传内容被旧版回滚',
      rollbackGuardLabel: '防回滚保护（持久）',
      rollbackGuardHint: '开启（默认）：任何下载都不会把本机领先云端的会话覆盖成旧版，防丢对话。关闭：允许云端旧版覆盖本机，下载前自动整组备份到 pre-force-download 快照。改动需点「保存」才生效，且重启 DSH 后仍保留。',
      forceDownloadConfirm: '确定允许「云端旧版覆盖本机」？\n· 本机领先云端的会话会被倒回云端版本，不可逆（只能靠备份快照恢复）\n· 本机有而云端没有的会话也可能被删除\n· 操作前会整组备份到 pre-force-download 快照\n· 覆盖后需重启 DSH，避免已打开会话的内存旧状态写回磁盘\n确定继续？',
      forceDownloadDone: '已允许回滚的下载完成（重启 DSH 后生效；快照可恢复）',
      stopBtn: '停止同步',
      stopHint: '安全停止当前同步：杀掉在跑的 git 进程树，锁与半截包自动清理，可立即重试',
      stopDone: '已停止（终止 git 进程）',
      stopNone: '当前没有进行中的同步',
      strategyStandalone: '各机独立（本机专属目录，与对方互不覆盖）',
      strategyMerge: '共用同一份（同一路径；上传=覆盖云端，下载=覆盖本地）',
      save: '保存',
      saved: '设置已保存',
      repoUrlLabel: '仓库地址',
      branchLabel: '分支',
      instanceLabel: '实例 ID',
      lastSyncLabel: '上次同步',
      dirLabel: '本地镜像目录',
      gitMissing: '未检测到 git',
      repoMissing: '尚未初始化，点「立即同步」',
      notConfigured: '未配置仓库地址或访问令牌',
      tokenLabel: '平台访问令牌',
      tokenConfigured: '已配置',
      tokenHint: '需为目标私有仓库所在平台的令牌（gitcode.com / github.com / gitee.com），且有读写权限。删仓重建需额外带 delete_repo 权限',
      clearToken: '清除',
      autoSyncLabel: '定时自动上传',
      syncOnStartupLabel: '启动时下载',
      intervalLabel: '自动上传间隔（分钟）',
      sessionsDeleteSyncLabel: '会话删除传导',
      sessionsDeleteSyncHint: '开启后：上传时本机已删的会话会同步删云端；下载时云端已删的会话会同步删本机。关闭则删除操作互不影响（同名会话的覆盖同步不受此开关控制）。有防回滚/防误删守卫',
      conflictModeLabel: '冲突处理',
      conflictModeAi: 'AI 处理（推荐）',
      conflictModeManual: '人工网页合并',
      conflictModeHint: '两台机器改了同一文件时：AI 模式弹出按钮由 AI 自动解决；人工模式 PR 挂起等你去平台网页合并',
      toggleSkills: '技能 skills',
            toggleMemory: '长期记忆（session-kit）',
            toggleKnowledge: '知识库（knowledge-sqlite）',
      toggleSessions: '会话 sessions',
      toggleSettings: '设置 settings',
      togglePlugins: '插件 plugins',
      groupHint: '勾选要同步的类别，再为每类选策略',
      strategyHint: '各机独立=文件落云端 backup/实例ID/ 专属目录，本机是权威、远端永不回写；共用=双方读写同一路径，上传覆盖云端、下载覆盖本地（会话组特殊：按新者赢逐条对账＋双向同步删除；只有两边都改过的文件才交 AI 对齐/冲突 PR）',
      snapshotTitle: '快照',
      snapshotNow: '立即快照',
      snapshotNamePlaceholder: '快照名（可选）',
      snapshotCloud: '上传到云端 git',
      snapshotAutoLabel: '每天自动快照',
      snapshotSkillsLabel: '快照含技能',
      snapshotKeepLabel: '本地保留份数',
      snapshotHint: '快照优先存本地：滚动保留、超窗真删除真释放；勾了云端的才会写进 git 永久存档；恢复前会自动把当前状态再拍一份。',
      snapshotEmpty: '还没有快照',
      snapshotInCloud: '已上云',
      snapshotLocalOnly: '仅本地',
      snapshotRestore: '恢复',
      snapshotBusy: '快照处理中…',
      restoreDone: '已恢复（当前状态已先拍快照），同步已触发',
      conflictTitle: '解决同步冲突',
      conflictHint: '检测到未合并的同步 PR（两台机器改了同一文件）。点击下方按钮，AI 会读取本机令牌、分析两边改动、解决冲突并合并 PR。',
      conflictPending: '有未解决的冲突 PR',
      resolveBtn: 'AI 解决冲突',
      alignBtn: 'AI 智能对齐',
      alignTitle: 'AI 智能对齐',
      alignHint: '先自动拉回远端新增内容（不覆盖本机改动），再由 AI 语义合并两边都改过的文件；动手前自动备份本机文件，合并后自动推送，仍冲突的 PR 会顺手解掉。',
      alignFiles: '待语义合并文件',
      alignNoFiles: '无双方改动——确定性同步已处理全部差异',
      alignBackup: '备份目录',
      reconcileLine: '远端回填 {applied} 项 · 待 AI 对齐 {both} 项',
      openChat: '打开对话',
      running: '执行中…（可能需要几分钟）',
      runDone: '解决完成',
      runFailed: '执行失败',
      outputLabel: '输出',
      repoUrlPlaceholder: 'https://example.com/<owner>/<repo>.git',
      operationFailed: '操作失败',
      browseRemote: '浏览远端',
      browseTitle: '浏览远端备份',
      browseHint: '识别本机与其他机器的备份，选择文件拉取到本地。跨机拉取插件清单和 settings.yaml 会警告（可能导致宿主崩溃），技能文件可安全拉取。写入前自动拍安全快照可回滚。',
      browseMine: '本机',
      browseRoot: '根目录',
      browseEmpty: '远端为空或未同步',
      browseNoRepo: '影子仓库未初始化，先同步一次',
      browseSelectHint: '点击文件夹浏览，勾选文件后预览拉取',
      browseDir: '目录',
      browsePreview: '预览拉取',
      browseApply: '应用',
      browseAppliedN: '将应用 {n} 项',
      browseWarnedN: '{n} 项警告',
      browseBlockedN: '已阻止 {n} 项',
      browseApplyDone: '拉取完成（当前状态已先拍快照），同步已触发',
      browseSelectSome: '请先勾选要拉取的文件',
      browseNSelected: '已选 {n} 项',
      browseBack: '返回',
      browseUp: '返回上级',
      remoteAlignBtn: 'AI 对齐',
      remoteAlignTitle: '远端 AI 对齐',
      remoteAlignHint: '把选中文件与其他机器的版本做语义合并（逐键/并集），而非整文件覆盖。动手前自动备份本机文件，合并后触发同步。',
      browseRefresh: '刷新',
      browseCommit: '远端版本',
      browsePreview: '预览',
      browseBinary: '二进制文件，无法预览',
      browseTruncated: '（内容过长，已截断）',
      browseLoading: '加载中…',
    }

    const EN = {
      title: 'Sync',
      panelWaiting: 'Reading sync status…',
      panelUnavailable: 'Could not read sync status',
      panelUnavailableHint: 'Without a status the panel stays on "reading" forever. The raw backend error is above; if it persists after reopening DSH, send that line to the maintainer.',
      syncing: 'Syncing, may take a minute…',
      syncDone: 'Sync complete',
      syncFailed: 'Sync failed',
      repoMaintTitle: 'Repo maintenance',
      repoRoundsLine: 'Rounds since last rebuild',
      repoCheckBtn: 'Check repo size',
      rebuildBtn: 'Rebuild cloud repo (danger)',
      rebuildHint: 'Deletes the remote repo, recreates it and re-pushes the current baseline (remote history reset, baseline sha unchanged, other devices unaffected). Only for size-limit cases where auto self-heal failed. Repo rebuild needs a token with delete_repo',
      rebuildConfirm: 'Delete and recreate the remote GitCode repo?\n· Remote history is reset (local shadow repo & devices unaffected, baseline re-pushed immediately)\n· A bundle backup is saved locally first\nContinue?',
      rebuildDone: 'Repo rebuilt',
      rebuildFailed: 'Rebuild failed',
      repoPackLine: 'Local pack',
      repoOrphans: 'orphans',
      repoLoose: 'loose',
      repoCommit: 'baseline',
      repoCheckLines: 'trigger lines',
      repoCheckHealthy: '✅ Healthy: size & orphans below trigger lines',
      repoCheckNeedGc: '⚠ GC trigger reached: auto-slim on next upload',
      repoNotGitCode: 'Unsupported platform remote: rebuild unavailable (gitcode.com / github.com / gitee.com only)',
      repoPlatformLine: 'Platform',
      selfHealTitle: 'Size self-heal',
      selfHealHint: 'Auto git gc on upload when pack ≥ size line, or pack ≥ orphan floor and orphan ratio ≥ ratio line',
      gcThresholdLabel: 'GC size line (MB)',
      gcOrphanRatioLabel: 'Orphan ratio line (%)',
      gcOrphanMinPackLabel: 'Orphan GC floor (MB)',
      rebuildAutoLabel: 'Auto repo rebuild',
      rebuildAutoHint: 'On remote size-limit banner: auto rebuild repo + re-push baseline. Off = local gc retry + error only. Manual button unaffected. Rebuild needs a token with delete_repo scope',
      snapshotDelete: 'Delete',
      snapshotRename: 'Rename',
      snapshotDeleteConfirm: 'Delete snapshot {name}? This cannot be undone.',
      snapshotDeleted: 'Snapshot deleted',
      snapshotRenamePrompt: 'Rename snapshot {name}:',
      snapshotRenamed: 'Snapshot renamed',
      uploadBtn: 'Upload',
      downloadBtn: 'Download',
      uploadHint: 'Local → remote: push sessions, settings, plugins, skills and knowledge',
      downloadHint: 'Remote → local: safe download preserves local sessions ahead of the cloud to prevent rollback',
      rollbackGuardLabel: 'Rollback protection (persisted)',
      rollbackGuardHint: 'On (default): no download can replace a local session that is ahead of the cloud with an older cloud version. Off: allow the cloud version to overwrite local content; sessions are backed up to a pre-force-download snapshot first. Click Save to persist; survives DSH restart.',
      forceDownloadConfirm: 'Allow the cloud version to overwrite local content?\n· Sessions ahead of the cloud will be rolled back to the cloud version — irreversible except via the backup snapshot\n· Local-only sessions may be deleted\n· All local sessions are backed up to a pre-force-download snapshot first\n· Restart DSH afterward so in-memory state cannot write old content back\nContinue?',
      forceDownloadDone: 'Download finished with rollback allowed (restart DSH to apply; the snapshot can restore it)',
      stopBtn: 'Stop sync',
      stopHint: 'Safely stop the running sync: kills the git process tree; locks and partial packs are auto-cleaned, retry immediately',
      stopDone: 'Stopped (git processes killed)',
      stopNone: 'No sync running',
      strategyStandalone: 'Separate per machine (private dir under backup/, neither side overwrites the other)',
      strategyMerge: 'Shared (same path; upload overwrites cloud, download overwrites local)',
      save: 'Save',
      saved: 'Settings saved',
      repoUrlLabel: 'Repository URL',
      branchLabel: 'Branch',
      instanceLabel: 'Instance ID',
      lastSyncLabel: 'Last sync',
      dirLabel: 'Local mirror dir',
      gitMissing: 'git not found',
      repoMissing: 'Not initialized — hit Sync now',
      notConfigured: 'Repo URL or access token not configured',
      tokenLabel: 'Platform access token',
      tokenConfigured: 'configured',
      tokenHint: 'Must be a token of the platform hosting the target private repo (gitcode.com / github.com / gitee.com), with read/write access. Repo rebuild additionally needs delete_repo',
      clearToken: 'Clear',
      autoSyncLabel: 'Auto upload on schedule',
      syncOnStartupLabel: 'Download on startup',
      intervalLabel: 'Auto-upload interval (minutes)',
      sessionsDeleteSyncLabel: 'Session deletion sync',
      sessionsDeleteSyncHint: 'When on: uploading deletes cloud sessions removed locally; downloading deletes local sessions removed from cloud. When off, deletions do not propagate (overwrite of same-id sessions is unaffected). Rollback and accidental-deletion guards apply',
      conflictModeLabel: 'Conflict handling',
      conflictModeAi: 'AI resolve (recommended)',
      conflictModeManual: 'Manual web merge',
      conflictModeHint: 'When two machines edit the same file: AI mode shows a button the AI resolves; manual mode leaves the PR open for you to merge on the platform web UI',
      toggleSkills: 'Skills',
            toggleMemory: 'Long-term memory (session-kit)',
            toggleKnowledge: 'Knowledge base (knowledge-sqlite)',
      toggleSessions: 'Sessions',
      toggleSettings: 'Settings',
      togglePlugins: 'Plugins',
      groupHint: 'Toggle a category, then pick its strategy',
      strategyHint: 'Per-machine = files land in cloud backup/<instanceId>/ (local is authoritative, never overwritten by remote); Shared = both sides read/write one path: upload overwrites cloud, download overwrites local (sessions differ: per-item newest-wins reconcile + two-way deletion sync; only files edited on both sides go to AI align / conflict PR)',
      snapshotTitle: 'Snapshots',
      snapshotNow: 'Snapshot now',
      snapshotNamePlaceholder: 'snapshot name (optional)',
      snapshotCloud: 'Upload to cloud git',
      snapshotAutoLabel: 'Daily auto snapshot',
      snapshotSkillsLabel: 'Include skills',
      snapshotKeepLabel: 'Local keep count',
      snapshotHint: 'Snapshots are local-first: rolling window, over-window ones are truly deleted; only checked ones are written to git as permanent archive; the current state is snapshotted automatically before any restore.',
      snapshotEmpty: 'No snapshots yet',
      snapshotInCloud: 'in cloud',
      snapshotLocalOnly: 'local',
      snapshotRestore: 'Restore',
      snapshotBusy: 'Working…',
      restoreDone: 'Restored (current state snapshotted first); sync triggered',
      conflictTitle: 'Resolve sync conflict',
      conflictHint: 'An unmerged sync PR exists (two machines edited the same file). Click below: the AI reads the local token, analyzes both sides, resolves the conflict and merges the PR.',
      conflictPending: 'Unresolved conflict PR',
      resolveBtn: 'AI resolve conflict',
      alignBtn: 'AI align',
      alignTitle: 'AI smart align',
      alignHint: 'Pulls remote-only changes first (never overwrites local edits), then the AI semantically merges files both sides changed; live files are backed up before merging, the result is pushed automatically, and any still-conflicting PR is resolved in the same run.',
      alignFiles: 'Files to semantically merge',
      alignNoFiles: 'No both-side changes — deterministic sync handled everything',
      alignBackup: 'Backup dir',
      reconcileLine: 'pulled {applied} remote items · {both} awaiting AI align',
      openChat: 'Open chat',
      running: 'Running… (may take minutes)',
      runDone: 'Resolved',
      runFailed: 'Run failed',
      outputLabel: 'Output',
      repoUrlPlaceholder: 'https://example.com/<owner>/<repo>.git',
      operationFailed: 'Operation failed',
      browseRemote: 'Browse remote',
      browseTitle: 'Browse remote backups',
      browseHint: 'Identify this machine and other machines\' backups, select files to pull locally. Cross-machine plugin manifests and settings.yaml pull with a warning (may crash the host); skill files are safe. A safety snapshot is taken before writing for rollback.',
      browseMine: 'this machine',
      browseRoot: 'Root',
      browseEmpty: 'Remote is empty or not synced',
      browseNoRepo: 'Shadow repo not initialized — sync first',
      browseSelectHint: 'Click a folder to browse, check files then preview pull',
      browseDir: 'dir',
      browsePreview: 'Preview pull',
      browseApply: 'Apply',
      browseAppliedN: 'will apply {n}',
      browseWarnedN: '{n} warned',
      browseBlockedN: '{n} blocked',
      browseApplyDone: 'Pull complete (current state snapshotted first); sync triggered',
      browseSelectSome: 'Select files to pull first',
      browseNSelected: '{n} selected',
      browseBack: 'Back',
      browseUp: 'Up',
      remoteAlignBtn: 'AI align',
      remoteAlignTitle: 'Remote AI align',
      remoteAlignHint: 'Semantically merge selected files with the other machine\'s version (per-key/union) instead of wholesale overwrite. Live files are backed up first, sync triggered after.',
      browseRefresh: 'Refresh',
      browseCommit: 'Remote ref',
      browsePreview: 'Preview',
      browseBinary: 'Binary file, cannot preview',
      browseTruncated: '(content too long, truncated)',
      browseLoading: 'Loading…',
    }

    // ── Pure helpers ────────────────────────────────────────────────────────

    function substituteParams(template, params) {
      let out = template
      for (const [key, value] of Object.entries(params)) {
        out = out.split(`{{${key}}}`).join(String(value))
      }
      return out
    }

    const API = '/dsh-sync/api'

    function formatTime(iso) {
      if (!iso) return '-'
      try {
        const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000)
        if (days > 30) return new Date(iso).toLocaleDateString()
        if (days > 0) return days + 'd'
        const hours = Math.floor((Date.now() - new Date(iso).getTime()) / 3600000)
        if (hours > 0) return hours + 'h'
        const minutes = Math.floor((Date.now() - new Date(iso).getTime()) / 60000)
        if (minutes > 0) return minutes + 'm'
        return 'now'
      } catch { return '-' }
    }

    // ── Token-based stylesheet (light/dark adaptive by construction) ────────

    const STYLE = `<style>
    .sk-page{position:relative;display:flex;flex-direction:column;gap:14px;color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family);font-size:var(--dsw-font-sm-14,14px)}
    .sk-body{display:flex;flex-direction:column;gap:14px}
    .sk-toolbar{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
    .sk-spacer{flex:1}
    .sk-hint{color:var(--dsw-alias-label-secondary)}
    .sk-dir{color:var(--dsw-alias-label-tertiary);font-size:var(--dsw-font-xs-13,12px)}
    .sk-tag{display:inline-flex;align-items:center;padding:2px 9px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);font-size:11.5px}
    .sk-tag.accent{color:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary)}
    .sk-tag.danger{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
    .sk-card{display:flex;flex-direction:column;gap:10px;padding:16px;border-radius:12px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}
    .sk-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
    .sk-toggles{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:8px}
    .sk-gcard{display:flex;flex-direction:column;gap:7px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}
    .sk-gcard.on{border-color:var(--dsw-alias-state-business-primary)}
    .sk-select{min-height:30px;width:100%;font-size:12.5px;padding:4px 8px}
    .sk-toggle{display:flex;align-items:center;gap:8px;padding:8px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:13px;cursor:pointer}
    .sk-toggle.on{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary);background:var(--dsw-alias-interactive-bg-hover)}
    .sk-spin{width:22px;height:22px;border-radius:50%;border:3px solid var(--dsw-alias-border-l2);border-top-color:var(--dsw-alias-brand-primary,var(--dsw-alias-state-business-primary));animation:dshspin .7s linear infinite}
    @keyframes dshspin{to{transform:rotate(360deg)}}
    .sk-dlg-backdrop{position:fixed;inset:0;z-index:30;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:24px}
    .sk-dlg{background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);border-radius:14px;min-width:340px;max-width:640px;max-height:82vh;overflow:auto;padding:18px;box-shadow:var(--dsw-shadow-lv3);color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family)}
    .sk-dlg h3{margin:0 0 12px;font-size:15px}
    .sk-dlg-foot{display:flex;gap:8px;justify-content:flex-end;margin-top:14px}
    .sk-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:32px;padding:6px 16px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:13px;font-weight:500;cursor:pointer;font-family:var(--dsw-font-family);white-space:nowrap}
    .sk-btn:hover{border-color:var(--dsw-alias-border-l3);background:var(--dsw-alias-interactive-bg-hover)}
    .sk-btn:disabled{opacity:.5;cursor:not-allowed}
    .sk-btn-primary{background:var(--dsw-alias-state-business-primary);border-color:transparent;color:var(--dsw-alias-label-primary-inverted,#fff)}
    .sk-btn-primary:hover{filter:brightness(1.08);background:var(--dsw-alias-state-business-primary)}
    .sk-btn-sm{min-height:28px;padding:4px 12px;font-size:12.5px;min-width:64px}
    .sk-input{min-height:32px;padding:6px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:13px;font-family:var(--dsw-font-family);outline:none;box-sizing:border-box}
    .sk-input:focus{border-color:var(--dsw-alias-state-business-primary)}
    .sk-input::placeholder{color:var(--dsw-alias-label-tertiary)}
    .sk-toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:40;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:999px;padding:8px 18px;font-size:13px;box-shadow:var(--dsw-shadow-lv2)}
    </style>`

    // ── Fetch layer ─────────────────────────────────────────────────────────

    async function getJson(url) {
      const r = await fetch(url)
      if (!r.ok) throw new Error('HTTP ' + r.status)
      return r.json()
    }

    // ── Small building blocks ────────────────────────────────────────────────

    const Tag = ({ tone, children }) =>
      h('span', { className: 'sk-tag' + (tone ? ' ' + tone : '') }, children)

    function ButtonLite({ primary, danger, small, children, ...rest }) {
      const cls = 'sk-btn' + (primary ? ' sk-btn-primary' : '') + (danger ? ' sk-btn-primary' : '') + (small ? ' sk-btn-sm' : '')
      if (prim('Button')) {
        return h(P.Button, { variant: primary || danger ? 'primary' : 'outline', size: small ? 'sm' : 'md', className: cls, ...rest }, children)
      }
      return h('button', { className: cls, ...rest }, children)
    }

    /** In-page dialog: fixed backdrop inside the settings page stacking context. */
    function SkDialog({ title, onClose, footer, children, wide }) {
      return h('div', { className: 'sk-dlg-backdrop', onClick: onClose },
        h('div', { className: 'sk-dlg', style: wide ? { maxWidth: 920, width: '92vw' } : undefined,
            onClick: e => e.stopPropagation() },
          title && h('h3', null, title),
          children,
          footer && h('div', { className: 'sk-dlg-foot' }, footer)))
    }

    function InToast({ text }) {
      return h('div', { className: 'sk-toast' }, text)
    }

    // ── Agent-run dialog: action-button pattern for three modes ──
    //    conflict:    user opens it, then clicks run (needs pending PR info)
    //    align:       parent already POSTed (which ran a deterministic sync first),
    //                 dialog opens with the job streaming and the both-modified list
    //    remoteAlign: parent (BrowseRemoteDialog) already POSTed, dialog opens
    //                 with the job streaming and the cross-machine file list
    //    All poll the same shape of job endpoint and can open the agent session.

    function AgentRunDialog({ t, mode, pending, initial, onClose, onToast }) {
      const align = mode === 'align'
      const remoteAlign = mode === 'remote-align'
      const endpoint = remoteAlign ? API + '/remote/align' : (align ? API + '/align/run' : API + '/conflict/run')
      const [job, setJob] = useState(initial && initial.jobId ? { jobId: initial.jobId, status: 'running', output: '', code: null } : null)
      const [busy, setBusy] = useState(false)
      useEffect(() => {
        if (job === null || job.status !== 'running') return
        const timer = setInterval(() => {
          getJson(endpoint + '?id=' + encodeURIComponent(job.jobId))
            .then(d => setJob(prev => prev && { ...prev, status: d.status, output: d.output || '', code: d.code, sessionId: d.sessionId || prev.sessionId }))
            .catch(() => {})
        }, 2000)
        if (typeof timer.unref === 'function') timer.unref()
        return () => clearInterval(timer)
      }, [job && job.status, endpoint])
      const doRun = async () => {
        setBusy(true)
        try {
          const r = await fetch(endpoint, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(align ? {} : { branch: pending && pending.branch, prNumber: pending && pending.prNumber }),
          })
          const d = await r.json().catch(() => ({}))
          if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status)
          setJob({ jobId: d.jobId, status: 'running', output: '', code: null })
        } catch (e) { onToast(t('runFailed') + ': ' + e.message) } finally { setBusy(false) }
      }
      const openChat = () => {
        try {
          const svc = sessionsSvc()
          if (svc && typeof svc.open === 'function' && job && job.sessionId) svc.open(job.sessionId)
        } catch {}
      }
      const row = (label, value) => h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 12, padding: '3px 0' } },
        h('span', { className: 'sk-dir' }, label), h('span', { className: 'sk-hint', style: { wordBreak: 'break-all', textAlign: 'right' } }, value))
      const files = initial && Array.isArray(initial.bothModified) ? initial.bothModified : null
      const showFileList = align || remoteAlign
      const title = remoteAlign ? t('remoteAlignTitle') : (align ? t('alignTitle') : t('conflictTitle'))
      const hint = remoteAlign ? t('remoteAlignHint') : (align ? t('alignHint') : t('conflictHint'))
      return h(SkDialog, { title, onClose, wide: true },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 380 } },
          h('div', { className: 'sk-hint' }, hint),
          !align && !remoteAlign && pending && h('div', null,
            row('PR', '#' + (pending.prNumber || '-')),
            row('Branch', pending.branch || '-')),
          showFileList && h('div', { className: 'sk-card' },
            h('div', { className: 'sk-dir', style: { marginBottom: 4 } }, t('alignFiles')),
            files && files.length
              ? h('pre', { style: { margin: 0, whiteSpace: 'pre-wrap', fontSize: 12, maxHeight: 120, overflow: 'auto' } }, files.join('\n'))
              : h('div', { className: 'sk-hint' }, t('alignNoFiles')),
            initial && initial.backupDir && row(t('alignBackup'), initial.backupDir)),
          job !== null && h('div', null,
            h('div', { className: 'sk-dir', style: { margin: '4px 0' } },
              t('outputLabel') + ' · ' + (job.status === 'running' ? t('running') : job.status === 'done' ? t('runDone') : t('runFailed') + (job.code != null ? ' (' + job.code + ')' : ''))),
            h('pre', { className: 'sk-card', style: { maxHeight: 220, margin: 0, whiteSpace: 'pre-wrap', fontSize: 12, overflow: 'auto' } },
              job.output || '…')),
          h('div', { className: 'sk-dlg-foot', style: { marginTop: 0 } },
            job !== null && job.sessionId && sessionsSvc() && h(ButtonLite, { onClick: openChat }, t('openChat')),
            !align && !remoteAlign && h(ButtonLite, { primary: true, disabled: busy || (job !== null && job.status === 'running'), onClick: doRun },
              job !== null && job.status === 'running' ? t('running') : t('resolveBtn')))))
    }

    // ── Remote backup browser dialog: browse the remote tree, identify which
    //    machine each backup belongs to, select files to pull. Two-phase pull:
    //    preview (dry-run plan with safety decisions) → apply (writes to live
    //    with a pre-pull safety snapshot). Plugin manifests and settings.yaml
    //    from another machine are blocked server-side (crash guard).

    function BrowseRemoteDialog({ t, onClose, onToast }) {
      const [browse, setBrowse] = useState(null)
      const [tree, setTree] = useState(null)
      const [selected, setSelected] = useState({})
      const [preview, setPreview] = useState(null)
      const [busy, setBusy] = useState(false)
      const [applying, setApplying] = useState(false)
      const [alignOpen, setAlignOpen] = useState(false)
      const [alignInitial, setAlignInitial] = useState(null)
      const [filePreview, setFilePreview] = useState(null)

      const refreshBrowse = () => {
        setBusy(true); setPreview(null); setSelected({}); setFilePreview(null)
        getJson(API + '/remote/browse').then(d => {
          setBrowse(d)
          setTree({ path: '', entries: d.rootEntries || [] })
        }).catch(e => onToast(e.message || t('operationFailed'), 4000))
          .finally(() => setBusy(false))
      }
      useEffect(() => { refreshBrowse() }, [])

      const navigateTo = (path) => {
        if (!path) { refreshBrowse(); return }
        setBusy(true); setPreview(null); setSelected({}); setFilePreview(null)
        getJson(API + '/remote/tree?path=' + encodeURIComponent(path)).then(d => {
          if (d.repoReady === false) { onToast(t('browseNoRepo'), 3500); return }
          if (d.fetchOk === false) { onToast(t('browseEmpty'), 3500); return }
          setTree(d)
        }).catch(e => onToast(e.message || t('operationFailed'), 3000))
          .finally(() => setBusy(false))
      }

      const previewFile = (path) => {
        setFilePreview({ path, loading: true })
        getJson(API + '/remote/preview?path=' + encodeURIComponent(path)).then(d => {
          setFilePreview(d)
        }).catch(e => { setFilePreview(null); onToast(e.message || t('operationFailed'), 3000) })
      }

      const fullPath = (name) => tree && tree.path ? tree.path + '/' + name : name
      const toggleSelect = (name) => {
        const fp = fullPath(name)
        setSelected(prev => { const n = { ...prev }; if (n[fp]) delete n[fp]; else n[fp] = true; return n })
      }
      const selectedCount = Object.keys(selected).length

      const doPreview = async () => {
        const paths = Object.keys(selected)
        if (!paths.length) { onToast(t('browseSelectSome'), 2500); return }
        setBusy(true)
        try {
          const r = await fetch(API + '/remote/pull', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paths, apply: false }) })
          const d = await r.json().catch(() => ({}))
          if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status)
          setPreview(d)
        } catch (e) { onToast(e.message || t('operationFailed'), 4000) }
        finally { setBusy(false) }
      }

      const doApply = async () => {
        const paths = Object.keys(selected)
        setApplying(true)
        try {
          const r = await fetch(API + '/remote/pull', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paths, apply: true }) })
          const d = await r.json().catch(() => ({}))
          if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status)
          onToast(t('browseApplyDone'), 3500)
          setPreview(null); setSelected({})
          refreshBrowse()
        } catch (e) { onToast(e.message || t('operationFailed'), 4000) }
        finally { setApplying(false) }
      }

      const doRemoteAlign = async () => {
        const paths = Object.keys(selected)
        if (!paths.length) { onToast(t('browseSelectSome'), 2500); return }
        setBusy(true)
        try {
          const r = await fetch(API + '/remote/align', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paths }) })
          const d = await r.json().catch(() => ({}))
          if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status)
          setAlignInitial({ jobId: d.jobId, bothModified: d.bothModified || [], backupDir: d.backupDir })
          setAlignOpen(true)
        } catch (e) { onToast(e.message || t('operationFailed'), 4000) }
        finally { setBusy(false) }
      }

      const segments = tree && tree.path ? tree.path.split('/').filter(Boolean) : []
      const instChips = browse && browse.instances ? browse.instances : []
      const entries = tree ? (tree.entries || []) : []
      const applyCount = preview ? preview.applyCount : 0
      const blockCount = preview ? preview.blockCount : 0
      const warnCount = preview ? preview.warnCount : 0

      // Build sub-sections as variables to avoid deeply-nested ternary parens.
      const isInstActive = (instId) => tree && tree.path && tree.path.startsWith('backup/' + instId)
      // 本机 tag 用绿色（success），选中态用蓝色加粗描边——两色截然不同
      const mineStyle = { color: 'var(--dsw-alias-state-success-primary, #16a34a)', borderColor: 'var(--dsw-alias-state-success-primary, #16a34a)' }
      const activeStyle = { fontWeight: 700, borderColor: 'var(--dsh-alias-state-business-primary)', borderWidth: '2px' }
      const instChipsEl = instChips.length > 0
        ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
            instChips.map(inst => h('button', {
              key: inst.id,
              className: 'sk-tag',
              style: {
                cursor: 'pointer', background: 'transparent',
                ...(inst.isMine ? mineStyle : {}),
                ...(isInstActive(inst.id) ? activeStyle : {}),
              },
              onClick: () => navigateTo('backup/' + inst.id),
            }, inst.id + (inst.isMine ? ' · ' + t('browseMine') : ''))),
            h('button', {
              className: 'sk-tag',
              style: { cursor: 'pointer', background: 'transparent', ...(tree && !tree.path ? activeStyle : {}) },
              onClick: () => navigateTo(''),
            }, t('browseRoot')))
        : null

      // commit hash + 刷新按钮：让用户知道数据来源版本
      const commitBar = browse && browse.lastCommit
        ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 11 } },
            h('span', { className: 'sk-dir' }, t('browseCommit') + ': ' + String(browse.lastCommit).slice(0, 8)),
            busy && h('div', { className: 'sk-spin', style: { width: 14, height: 14, borderWidth: 2 } }),
            h('span', { className: 'sk-spacer' }),
            h(ButtonLite, { small: true, disabled: busy, onClick: refreshBrowse }, t('browseRefresh')))
        : null

      const crumb = h('div', { style: { display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap' } },
        h('button', { className: 'sk-dir', style: { cursor: 'pointer', background: 'transparent', border: 'none', padding: 0 }, onClick: () => navigateTo('') }, t('browseRoot')),
        segments.map((seg, i) => h('span', { key: i, style: { display: 'flex', alignItems: 'center', gap: 2 } },
          h('span', { className: 'sk-dir' }, '/'),
          h('button', { className: 'sk-dir', style: { cursor: 'pointer', background: 'transparent', border: 'none', padding: 0 }, onClick: () => navigateTo(segments.slice(0, i + 1).join('/')) }, seg))),
        tree && tree.path && h('button', { className: 'sk-dir', style: { cursor: 'pointer', background: 'transparent', border: 'none', padding: 0, marginLeft: 4 }, onClick: () => navigateTo(segments.slice(0, -1).join('/')) }, '↑ ' + t('browseUp')))

      const entryList = entries.length === 0
        ? h('div', { className: 'sk-hint', style: { padding: 12 } }, t('browseEmpty'))
        : h('div', { style: { maxHeight: 240, overflow: 'auto', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8 } },
            entries.map(e => {
              const fp = fullPath(e.name)
              const isPreviewing = filePreview && filePreview.path === fp
              return h('div', { key: e.name, style: { display: 'flex', alignItems: 'center', gap: 8, padding: '5px 8px', borderBottom: '1px solid var(--dsw-alias-border-l1)', ...(isPreviewing ? { background: 'var(--dsw-alias-interactive-bg-hover)' } : {}) } },
                h('input', { type: 'checkbox', checked: !!selected[fp], onChange: () => toggleSelect(e.name) }),
                e.type === 'tree'
                  ? h('button', { style: { cursor: 'pointer', background: 'transparent', border: 'none', color: 'var(--dsw-alias-state-business-primary)', padding: 0, fontSize: 13, fontFamily: 'var(--dsw-font-family)' }, onClick: () => navigateTo(fp) }, '📁 ' + e.name)
                  : h('button', { style: { cursor: 'pointer', background: 'transparent', border: 'none', color: isPreviewing ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-label-primary)', padding: 0, fontSize: 13, fontFamily: 'var(--dsw-font-family)' }, onClick: () => previewFile(fp) }, '📄 ' + e.name))
            }))

      // 文件预览面板：点击文件名后显示内容
      const filePreviewEl = filePreview && h('div', { className: 'sk-card', style: { maxHeight: 200, overflow: 'auto', padding: '8px 12px' } },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 } },
          h('span', { className: 'sk-dir', style: { wordBreak: 'break-all' } }, filePreview.path),
          filePreview.size != null && h('span', { className: 'sk-dir', style: { flexShrink: 0 } }, filePreview.size + ' B'),
          h('button', { style: { cursor: 'pointer', background: 'transparent', border: 'none', color: 'var(--dsw-alias-label-tertiary)', fontSize: 14, padding: '0 4px' }, onClick: () => setFilePreview(null) }, '✕')),
        filePreview.loading
          ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: 8 } }, h('div', { className: 'sk-spin', style: { width: 14, height: 14, borderWidth: 2 } }), t('browseLoading'))
          : filePreview.binary
            ? h('div', { className: 'sk-hint' }, t('browseBinary'))
            : h('pre', { style: { margin: 0, whiteSpace: 'pre-wrap', fontSize: 11.5, lineHeight: 1.4, fontFamily: 'var(--dsw-font-family)' } },
                filePreview.content || '', filePreview.truncated && h('span', { className: 'sk-dir' }, '\n' + t('browseTruncated'))))

      const browseBody = browse === null
        ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, padding: 20 } }, h('div', { className: 'sk-spin' }), '…')
        : browse.repoReady === false
          ? h('div', { className: 'sk-hint', style: { padding: 12 } }, t('browseNoRepo'))
          : browse.fetchOk === false
            ? h('div', { className: 'sk-hint', style: { padding: 12 } }, t('browseEmpty'))
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                instChipsEl, commitBar, crumb,
                h('div', { className: 'sk-dir' }, t('browseSelectHint')),
                entryList, filePreviewEl)

      const previewEl = preview && h('div', { className: 'sk-card' },
        h('div', { style: { display: 'flex', gap: 10, marginBottom: 6 } },
          h(Tag, { tone: 'accent' }, t('browseAppliedN', { n: applyCount })),
          warnCount > 0 && h(Tag, { tone: 'danger' }, t('browseWarnedN', { n: warnCount })),
          blockCount > 0 && h(Tag, { tone: 'danger' }, t('browseBlockedN', { n: blockCount }))),
        preview.plan && preview.plan.length > 0 && h('div', { style: { maxHeight: 180, overflow: 'auto', fontSize: 12, lineHeight: 1.5 } },
          preview.plan.map((p, i) => h('div', { key: i, style: { padding: '2px 0', display: 'flex', gap: 6, alignItems: 'flex-start' } },
            h('span', { style: { color: p.action === 'block' ? 'var(--dsw-alias-state-error-primary)' : p.warn ? 'var(--dsw-alias-state-warning-primary, #e6a700)' : 'var(--dsw-alias-state-business-primary)', flexShrink: 0 } }, p.action === 'block' ? '✗' : p.warn ? '⚠' : '✓'),
            h('span', { style: { flex: 1, wordBreak: 'break-all' } }, p.remotePath,
              p.livePath && h('span', { className: 'sk-dir', style: { display: 'block', fontSize: 11 } }, '→ ' + p.livePath)),
            p.warn && h('span', { className: 'sk-dir', style: { maxWidth: '55%', flexShrink: 0, color: 'var(--dsw-alias-state-warning-primary, #e6a700)' } }, p.warn),
            p.action === 'block' && h('span', { className: 'sk-dir', style: { maxWidth: '55%', flexShrink: 0 } }, p.reason)))))

      const applyLabel = applying ? '…' : t('browseApply') + ' (' + applyCount + ')'
      const footer = h('div', { className: 'sk-dlg-foot' },
        h('span', { className: 'sk-dir' }, t('browseNSelected', { n: selectedCount })),
        h('span', { className: 'sk-spacer' }),
        h(ButtonLite, { onClick: onClose }, t('browseBack')),
        // 有警告项时多一个「AI 对齐」按钮：语义合并而非整文件覆盖
        preview && warnCount > 0 && h(ButtonLite, { disabled: busy || applying, onClick: doRemoteAlign }, t('remoteAlignBtn')),
        preview
          ? h(ButtonLite, { primary: true, disabled: applying || applyCount === 0, onClick: doApply }, applyLabel)
          : h(ButtonLite, { primary: true, disabled: busy || selectedCount === 0, onClick: doPreview }, t('browsePreview')))

      return h('div', null,
        h(SkDialog, { title: t('browseTitle'), onClose, wide: true },
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 400, maxWidth: 720 } },
            h('div', { className: 'sk-hint' }, t('browseHint')),
            browseBody, previewEl, footer)),
        alignOpen && h(AgentRunDialog, {
          t, mode: 'remote-align', initial: alignInitial,
          onClose: () => { setAlignOpen(false); refreshBrowse() }, onToast,
        }))
    }

    // ── Settings section: the single entrance (host settings page section) ──

    function SettingsSection({ t }) {
      const [status, setStatus] = useState(null)
      const [busy, setBusy] = useState(false)
      const [repoInfo, setRepoInfo] = useState(null)
      const [repoCheckBusy, setRepoCheckBusy] = useState(false)
      const [rebuildBusy, setRebuildBusy] = useState(false)
      const [alignBusy, setAlignBusy] = useState(false)
      const [conflictOpen, setConflictOpen] = useState(false)
      const [alignOpen, setAlignOpen] = useState(false)
      const [alignInitial, setAlignInitial] = useState(null)
      const [toastText, setToastText] = useState(null)
      const [repoUrl, setRepoUrl] = useState('')
      const [branch, setBranch] = useState('')
      const [token, setToken] = useState('')
      const [intervalMinutes, setIntervalMinutes] = useState(30)
      const [autoSync, setAutoSync] = useState(true)
      const [syncOnStartup, setSyncOnStartup] = useState(false)
      // [2026-11-04] 会话增量上传：默认 true（用户钦定默认开，可在面板关）。
      // 会话删除传导：默认 true（上传删云端多余 + 下载删本机多余；有防回滚/prune 白名单守卫）。
      const [sessionsDeleteSync, setSessionsDeleteSync] = useState(true)
      // [2026-11-29 事故修复] 防回滚保护改为持久设置（后端 rollbackGuard）。
      // 原实现只有 useState(true)：refresh 不回填、PUT 不接收、也不落盘 →
      // 页面一刷新回到默认，用户勾没勾完全无从保证（11-29 覆盖事故的直接成因之一）。
      // 现在：初值只是占位，refresh() 立刻用后端值覆盖；保存时随 patch 一起提交。
      const [rollbackGuard, setRollbackGuard] = useState(true)
      const [conflictMode, setConflictMode] = useState('ai')
      // [2026-11-11 UI 化] 体积自愈：gc 体积线 / 孤儿占比线（UI 用 %）/ 孤儿 gc 下限 / 自动删仓重建总闸
      const [gcThreshold, setGcThreshold] = useState(500)
      const [gcOrphanRatioPct, setGcOrphanRatioPct] = useState(50)
      const [gcOrphanMinPack, setGcOrphanMinPack] = useState(64)
      const [rebuildAuto, setRebuildAuto] = useState(true)
      const [rebuildEvery, setRebuildEvery] = useState(0)
      const [g, setG] = useState({ skills: true, sessions: false, settings: true, plugins: true , memory: true, knowledge: true })
      const [gs, setGs] = useState({ skills: 'standalone', sessions: 'merge', settings: 'standalone', plugins: 'standalone' , memory: 'merge', knowledge: 'merge' })
      const [snapCfg, setSnapCfg] = useState({ auto: true, skills: false, localKeep: 30 })
      const [snapList, setSnapList] = useState(null)
      const [snapName, setSnapName] = useState('')
      const [snapCloud, setSnapCloud] = useState(false)
      const [snapBusy, setSnapBusy] = useState(false)
      const [browseOpen, setBrowseOpen] = useState(false)
      // [2026-11-27] 面板状态读取失败必须可见：此前 refresh 的 .catch(() => {}) 把错误全吞了，
      // 后端一回非 200（例如 dsh 0.2.0 删掉 connection.requestRejection 让路由抛 400），
      // status 永远是 null，界面就停在「正在读取」——用户看到的就是「同步插件用不了/一直转圈」。
      const [statusError, setStatusError] = useState(null)

      const onToast = (text, ms = 3000) => { setToastText(text); setTimeout(() => setToastText(null), ms) }
      const refresh = () => getJson(API + '/status').then(d => {
        setStatusError(null)
        setStatus(d)
        setRepoUrl(d.repoUrl)
        setBranch(d.branch)
        setIntervalMinutes(d.intervalMinutes)
        setAutoSync(d.autoSync)
        setSyncOnStartup(d.syncOnStartup)
        // 后端缺字段（旧版宿主半）时按默认开处理，避免面板显示成关
        setSessionsDeleteSync(d.sessionsDeleteSync !== false)
        // [2026-11-29] 防回滚保护从后端回填（持久值）；缺字段按「保护开」处理
        setRollbackGuard(d.rollbackGuard !== false)
        setConflictMode(d.conflictMode)
        // [2026-11-11 UI 化] 体积自愈配置回填（后端缺字段按默认处理；占比 UI 存 %，后端存 0-1）
        setGcThreshold(Number(d.repoGcThresholdMB) > 0 ? Number(d.repoGcThresholdMB) : 500)
        setGcOrphanRatioPct(Number(d.gcOrphanRatio) > 0 ? Math.round(Number(d.gcOrphanRatio) * 100) : 50)
        setGcOrphanMinPack(Number(d.gcOrphanMinPackMB) > 0 ? Number(d.gcOrphanMinPackMB) : 64)
        setRebuildAuto(d.rebuildAutoEnabled !== false)
        setRebuildEvery(Number(d.rebuildEveryUploads) > 0 ? Math.floor(Number(d.rebuildEveryUploads)) : 0)
            setG(prev => ({ ...prev, skills: d.syncSkills, sessions: d.syncSessions, settings: d.syncSettings, plugins: d.syncPlugins, ...(d.syncMemory !== undefined ? { memory: d.syncMemory } : {}), ...(d.syncKnowledge !== undefined ? { knowledge: d.syncKnowledge } : {}) }))
        if (d.strategies) setGs(prev => ({ ...prev, ...d.strategies }))
        if (d.snapshot) setSnapCfg(d.snapshot)
        getJson(API + '/snapshot/list').then(l => setSnapList(l)).catch(() => {})
      }).catch((err) => {
        // 不再静默吞错：留下可读原因，配合下面的 status===null 分支把「一直转圈」变成明确报错。
        const msg = String((err && err.message) || err || 'status request failed')
        setStatusError(msg)
        try { (globalThis.__skErrors = globalThis.__skErrors || []).push('status: ' + msg) } catch {}
      })
      useEffect(() => {
        refresh()
        const timer = setInterval(refresh, 15000)
        if (typeof timer.unref === 'function') timer.unref()
        return () => clearInterval(timer)
      }, [])

      // AI smart align: POST runs a deterministic sync first (remote-only files
      // pulled back), then streams the semantic-merge agent run; dialog opens
      // already running with the both-modified file list.
      // 单向上传：本地 → 云端（只推不拉，不覆盖本地）
      const doUpload = async () => {
        setBusy(true)
        try {
          const r = await fetch(API + '/upload', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
          const d = await r.json().catch(() => ({}))
          if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status)
          onToast(t('syncDone'), 2600)
        } catch (e) { onToast(t('syncFailed') + ': ' + e.message, 4000) }
        finally { setBusy(false); refresh() }
      }
      // [2026-11-29 事故修复] 下载不再由「面板临时勾选」决定覆盖强度：
      //   · rollbackGuard（持久设置）= 允许云端旧版覆盖本机？true 时任何下载都不会倒回旧版。
      //   · 请求体恒发 force:false —— force 只影响「删本机独有会话」的白名单门槛，
      //     不该再兼职「绕过 seq 防回滚守卫」（那正是 11-29 丢会话的写法）。
      //   · rollbackGuard=false 时服务端会自动先备份整组会话到 pre-force-download 快照。
      const doDownload = async () => {
        if (!rollbackGuard && typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(t('forceDownloadConfirm'))) return
        setBusy(true)
        try {
          const r = await fetch(API + '/download', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ force: false }) })
          const d = await r.json().catch(() => ({}))
          if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status)
          onToast(t(rollbackGuard ? 'syncDone' : 'forceDownloadDone'), rollbackGuard ? 2600 : 5000)
        } catch (e) { onToast(t('syncFailed') + ': ' + e.message, 4000) }
        finally { setBusy(false); refresh() }
      }
      // [2026-11-15 安全停止] 杀掉在跑的 git 进程树；.lock 随原请求 finally 释放，tmp_pack 由 clearStaleGitLock 清
      const doStop = async () => {
        try {
          const r = await fetch(API + '/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
          const d = await r.json().catch(() => ({}))
          if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status)
          onToast(t('stopDone') + ' ×' + (d.stopped || 0), 2600)
        } catch (e) { onToast(t('syncFailed') + ': ' + e.message, 3200) }
        finally { refresh() }
      }
      // [2026-11-10 仓库维护] 只读体积画像 + 手动删仓重建（危险，confirm 后走服务端同款主体）
      const repoInfoText = (d) => {
        if (d.rebuilt) return '✔ ' + (d.rebuildDetail || t('rebuildDone'))
        if (d.error) return '⚠ ' + d.error
        const pct = Math.round((d.orphanRatio || 0) * 100)
        return [
          `${t('repoPlatformLine')}: ${d.platformLabel || '-'} · ${d.rebuildAutoEnabled === false ? '⛔ ' + t('rebuildAutoLabel') : '✔ ' + t('rebuildAutoLabel')}`,
          `${t('repoPackLine')}: ${d.mb}MB · ${d.inPack} obj · ${t('repoOrphans')} ${d.orphans}/${d.inPack} (${pct}%) · ${t('repoLoose')} ${d.loose}`,
          `${t('repoCommit')}: ${String(d.commit || '-').slice(0, 10)} · ${t('repoCheckLines')}: ${d.gcThresholdMb}MB / ${d.orphanLinePct}% / ${d.gcOrphanMinPackMB ?? 64}MB`,
          // [2026-11-16 9999.9.42] auto-squash 退役后展示「距上次重建 N 轮」，删仓时机由用户手动决定
          `${t('repoRoundsLine')}: ${d.roundsSinceRebuild ?? '-'}`,
          d.needGc ? t('repoCheckNeedGc') : t('repoCheckHealthy'),
        ].join('\n')
      }
      const doRepoCheck = async () => {
        setRepoCheckBusy(true)
        try {
          const r = await fetch(API + '/repo/check')
          const d = await r.json().catch(() => ({}))
          if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status)
          setRepoInfo(d)
        } catch (e) { onToast(e.message || t('operationFailed'), 4000) }
        finally { setRepoCheckBusy(false) }
      }
      const doRepoRebuild = async () => {
        if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
          if (!window.confirm(t('rebuildConfirm'))) return
        }
        setRebuildBusy(true)
        try {
          const r = await fetch(API + '/repo/rebuild', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
          const d = await r.json().catch(() => ({}))
          if (!r.ok) throw new Error(d.error || d.detail || 'HTTP ' + r.status)
          setRepoInfo({ rebuilt: true, rebuildDetail: d.detail })
          onToast(t('rebuildDone'), 3000)
        } catch (e) { onToast(t('rebuildFailed') + ': ' + e.message, 5000) }
        finally { setRebuildBusy(false) }
      }
      const doAlign = async () => {
        setAlignBusy(true)
        try {
          const r = await fetch(API + '/align/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
          const d = await r.json().catch(() => ({}))
          if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status)
          setAlignInitial({ jobId: d.jobId, bothModified: d.bothModified || [], backupDir: d.backupDir })
          setAlignOpen(true)
        } catch (e) { onToast(e.message || t('operationFailed'), 4000) }
        finally { setAlignBusy(false); refresh() }
      }
      const putSettings = async (patch) => {
        const r = await fetch(API + '/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) })
        const d = await r.json().catch(() => ({}))
        if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status)
        return d
      }
      const doSave = async () => {
        try {
          const patch = { repoUrl, branch, intervalMinutes, autoSync, syncOnStartup, conflictMode, syncSkills: g.skills, syncSessions: g.sessions, syncSettings: g.settings, syncPlugins: g.plugins, syncMemory: g.memory, syncKnowledge: g.knowledge, memoryStrategy: gs.memory, knowledgeStrategy: gs.knowledge, skillsStrategy: gs.skills, sessionsStrategy: gs.sessions, settingsStrategy: gs.settings, pluginsStrategy: gs.plugins, snapshotAuto: snapCfg.auto, snapshotSkills: snapCfg.skills, snapshotLocalKeep: snapCfg.localKeep, sessionsDeleteSync, rollbackGuard, repoGcThresholdMB: gcThreshold, gcOrphanRatio: (Number(gcOrphanRatioPct) || 0) / 100, gcOrphanMinPackMB: gcOrphanMinPack, rebuildAutoEnabled: rebuildAuto, rebuildEveryUploads: rebuildEvery }
          if (token !== '') patch.token = token
          await putSettings(patch)
          setToken('')
          onToast(t('saved'), 2200)
          refresh()
        } catch (e) { onToast(e.message || t('operationFailed'), 4000) }
      }
      const doSnapshot = async () => {
        setSnapBusy(true)
        try {
          const r = await fetch(API + '/snapshot/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: snapName || undefined, cloud: snapCloud }) })
          const d = await r.json().catch(() => ({}))
          if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status)
          setSnapName('')
          onToast(t('restoreDone') === '' ? '' : t('saved'), 2200)
          refresh()
        } catch (e) { onToast(e.message || t('operationFailed'), 4000) }
        finally { setSnapBusy(false) }
      }
      const doRestore = async (name) => {
        setSnapBusy(true)
        try {
          const r = await fetch(API + '/snapshot/restore', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) })
          const d = await r.json().catch(() => ({}))
          if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status)
          onToast(t('restoreDone'), 3000)
          refresh()
        } catch (e) { onToast(e.message || t('operationFailed'), 4000) }
        finally { setSnapBusy(false) }
      }
      const doDelete = async (name) => {
        if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
          if (!window.confirm(t('snapshotDeleteConfirm', { name }))) return
        }
        setSnapBusy(true)
        try {
          const r = await fetch(API + '/snapshot/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) })
          const d = await r.json().catch(() => ({}))
          if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status)
          onToast(t('snapshotDeleted'), 2400)
          refresh()
        } catch (e) { onToast(e.message || t('operationFailed'), 4000) }
        finally { setSnapBusy(false) }
      }
      const doRename = async (name) => {
        if (typeof window === 'undefined' || typeof window.prompt !== 'function') return
        const newName = window.prompt(t('snapshotRenamePrompt', { name }), name)
        if (!newName || newName === name) return
        setSnapBusy(true)
        try {
          const r = await fetch(API + '/snapshot/rename', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, newName }) })
          const d = await r.json().catch(() => ({}))
          if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status)
          onToast(t('snapshotRenamed'), 2400)
          refresh()
        } catch (e) { onToast(e.message || t('operationFailed'), 4000) }
        finally { setSnapBusy(false) }
      }

      const doClearToken = async () => {
        try { await putSettings({ token: null }); onToast(t('saved'), 2200); refresh() }
        catch (e) { onToast(e.message || t('operationFailed'), 4000) }
      }

      // [2026-11-27] status 还没读到就先给一个明确的等待/失败态，不进 body 的巨型三元（那里
      // 直接读 status.repoUrl 会抛错，只能落到 catch 里显示一句无上下文的异常）。
      if (status === null) {
        return h('div', { className: 'sk-page' },
          h('div', { className: 'sk-body' },
            h('div', { className: 'sk-card' },
              statusError === null
                ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
                    h('div', { className: 'sk-spin', style: { width: 14, height: 14, borderWidth: 2 } }),
                    t('panelWaiting'))
                : h('div', null,
                    h('div', { style: { color: 'var(--dsw-alias-state-error-primary)', fontWeight: 600 } },
                      '\u26A0\uFE0F ' + t('panelUnavailable')),
                    h('div', { className: 'sk-dir', style: { wordBreak: 'break-word', margin: '4px 0' } }, statusError),
                    h('div', { className: 'sk-dir', style: { marginTop: 2 } }, t('panelUnavailableHint'))))))
      }

      let body
      try {
        const row = (label, value) => h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 12, padding: '3px 0' } },
          h('span', { className: 'sk-dir' }, label), h('span', { className: 'sk-hint', style: { wordBreak: 'break-all', textAlign: 'right' } }, value))
        // 只留后端 STRATEGY_VALUES 真正认的两个值：之前给的 backup/union/remote/local 后端一律回退 standalone，选了等于没选
        const STRATS = ['standalone', 'merge']
        const cap = (v) => v[0].toUpperCase() + v.slice(1)
        const groupCard = (key, label) => h('div', { key, className: 'sk-gcard' + (g[key] ? ' on' : '') },
          h('label', { className: 'sk-toggle' + (g[key] ? ' on' : ''), style: { border: 'none', background: 'transparent', padding: 0, cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: g[key], onChange: e => setG(prev => ({ ...prev, [key]: e.target.checked })) }), label),
          g[key] && h('select', { className: 'sk-input sk-select', value: gs[key] || 'backup',
            onChange: e => setGs(prev => ({ ...prev, [key]: e.target.value })) },
            STRATS.map(v => h('option', { key: v, value: v }, t('strategy' + cap(v))))))
        body = status === null
          ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, padding: 24, color: 'var(--dsw-alias-label-secondary)' } },
              h('div', { className: 'sk-spin' }), '…')
          : h('div', { className: 'sk-body' },
              status.gitAvailable === false && h('div', { className: 'sk-tag danger' }, t('gitMissing')),
              (!status.repoUrl || !status.hasToken) && h('div', { className: 'sk-tag accent' }, t('notConfigured')),
              status.pendingConflict && h('div', { className: 'sk-card', style: { borderColor: 'var(--dsw-alias-state-error-primary)' } },
                h('div', { className: 'sk-head' },
                  h(Tag, { tone: 'danger' }, t('conflictPending')),
                  h('span', { className: 'sk-spacer' }),
                  h(ButtonLite, { primary: true, small: true, onClick: () => setConflictOpen(true) }, t('resolveBtn'))),
                h('div', { className: 'sk-hint' }, t('conflictHint'))),
              h('div', { className: 'sk-card' },
                h('div', { className: 'sk-head' },
                  h('span', { className: 'sk-dir' }, t('instanceLabel')),
                  h('span', { className: 'sk-hint' }, status.instanceId || '-'),
                  h('span', { className: 'sk-spacer' }),
                  status.syncing && h(Tag, { tone: 'accent' }, t('syncing'))),
                row(t('repoUrlLabel'), status.repoUrl || '-'),
                row(t('branchLabel'), status.branch || '-'),
                row(t('dirLabel'), status.dir),
                row(t('lastSyncLabel'), status.lastSyncAt ? formatTime(status.lastSyncAt) : t('repoMissing'))),
              (() => {
                const rec = status.lastResult && status.lastResult.reconcile
                const applied = rec && Array.isArray(rec.applied) ? rec.applied.length : 0
                const both = rec && Array.isArray(rec.bothModified) ? rec.bothModified.length : 0
                if (!rec || (!applied && !both)) return null
                return h(Tag, { tone: both ? 'danger' : 'accent' }, t('reconcileLine', { applied, both }))
              })(),
              h('div', null,
                h('div', { className: 'sk-dir', style: { margin: '4px 0' } }, t('groupHint')),
                h('div', { className: 'sk-toggles' },
                  groupCard('skills', t('toggleSkills')), groupCard('sessions', t('toggleSessions')),
                  groupCard('settings', t('toggleSettings')), groupCard('plugins', t('togglePlugins')),
              groupCard('memory', t('toggleMemory')), groupCard('knowledge', t('toggleKnowledge'))),
                h('div', { className: 'sk-dir' }, t('strategyHint'))),
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, color: 'var(--dsw-alias-label-secondary)', fontSize: 13 } },
                  h('input', { type: 'checkbox', checked: autoSync, onChange: e => setAutoSync(e.target.checked) }), t('autoSyncLabel')),
                h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, color: 'var(--dsw-alias-label-secondary)', fontSize: 13 } },
                  h('input', { type: 'checkbox', checked: syncOnStartup, onChange: e => setSyncOnStartup(e.target.checked) }), t('syncOnStartupLabel')),
                h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, color: 'var(--dsw-alias-label-secondary)', fontSize: 13 } },
                  h('input', { type: 'checkbox', checked: sessionsDeleteSync, onChange: e => setSessionsDeleteSync(e.target.checked) }), t('sessionsDeleteSyncLabel')),
                h('div', { className: 'sk-hint', style: { marginTop: -2 } }, t('sessionsDeleteSyncHint')),
                h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, color: 'var(--dsw-alias-label-secondary)', fontSize: 13 }, title: t('rollbackGuardHint') },
                  h('input', { type: 'checkbox', checked: rollbackGuard, disabled: busy || status.syncing, onChange: e => setRollbackGuard(e.target.checked) }), t('rollbackGuardLabel')),
                h('div', { className: 'sk-hint', style: { marginTop: -2 } }, t('rollbackGuardHint')),
                h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, color: 'var(--dsw-alias-label-secondary)', fontSize: 13 } },
                  t('intervalLabel'), h('input', { className: 'sk-input', type: 'number', min: 5, value: intervalMinutes, onChange: e => setIntervalMinutes(Math.max(1, Number(e.target.value) || 30)), style: { width: 80 } }))),
              h('div', { className: 'sk-card' },
                h('div', { className: 'sk-head' },
                  h('span', { className: 'sk-dir' }, t('snapshotTitle')),
                  h('span', { className: 'sk-spacer' }),
                  snapBusy && h(Tag, { tone: 'accent' }, t('snapshotBusy')),
                  h('input', { className: 'sk-input', value: snapName, onChange: e => setSnapName(e.target.value), placeholder: t('snapshotNamePlaceholder'), style: { width: 180 } }),
                  h('label', { style: { display: 'flex', alignItems: 'center', gap: 5, color: 'var(--dsw-alias-label-secondary)', fontSize: 12.5 } },
                    h('input', { type: 'checkbox', checked: snapCloud, onChange: e => setSnapCloud(e.target.checked) }), t('snapshotCloud')),
                  h(ButtonLite, { primary: true, small: true, disabled: snapBusy, onClick: doSnapshot }, t('snapshotNow'))),
                h('div', { className: 'sk-hint' }, t('snapshotHint')),
                h('div', { style: { display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'center', color: 'var(--dsw-alias-label-secondary)', fontSize: 13 } },
                  h('label', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                    h('input', { type: 'checkbox', checked: snapCfg.auto, onChange: e => setSnapCfg(p => ({ ...p, auto: e.target.checked })) }), t('snapshotAutoLabel')),
                  h('label', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                    h('input', { type: 'checkbox', checked: snapCfg.skills, onChange: e => setSnapCfg(p => ({ ...p, skills: e.target.checked })) }), t('snapshotSkillsLabel')),
                  h('label', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                    t('snapshotKeepLabel'),
                    h('input', { className: 'sk-input', type: 'number', min: 1, value: snapCfg.localKeep, onChange: e => setSnapCfg(p => ({ ...p, localKeep: Math.max(1, Number(e.target.value) || 30) })), style: { width: 64 } }))),
                snapList === null
                  ? null
                  : (snapList.local.length === 0
                    ? h('div', { className: 'sk-hint' }, t('snapshotEmpty'))
                    : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                        snapList.local.map(s => h('div', { key: s.name, style: { display: 'flex', alignItems: 'center', gap: 10, padding: '4px 8px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8 } },
                          h('span', { style: { fontSize: 12.5 } }, s.name),
                          h(Tag, { tone: s.inCloud ? 'accent' : undefined }, s.inCloud ? t('snapshotInCloud') : t('snapshotLocalOnly')),
                          h('span', { className: 'sk-spacer' }),
                          h(ButtonLite, { small: true, disabled: snapBusy, onClick: () => doRestore(s.name) }, t('snapshotRestore')),
                          h(ButtonLite, { small: true, disabled: snapBusy, onClick: () => doRename(s.name) }, t('snapshotRename')),
                          h(ButtonLite, { small: true, disabled: snapBusy, onClick: () => doDelete(s.name) }, t('snapshotDelete'))))))),
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                h('input', { className: 'sk-input', value: repoUrl, onChange: e => setRepoUrl(e.target.value), placeholder: t('repoUrlPlaceholder'), style: { width: '100%' } }),
                h('input', { className: 'sk-input', value: branch, onChange: e => setBranch(e.target.value), placeholder: t('branchLabel'), style: { width: '100%' } }),
                h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                  h('input', { className: 'sk-input', type: 'password', value: token, onChange: e => setToken(e.target.value),
                    placeholder: status && status.hasToken ? `${t('tokenLabel')} · ${t('tokenConfigured')}` : t('tokenLabel'), style: { flex: 1 } }),
                  status && status.hasToken && h(ButtonLite, { onClick: doClearToken }, t('clearToken'))),
                h('div', { className: 'sk-dir' }, t('tokenHint'))),
              h('div', null,
                h('div', { className: 'sk-dir', style: { margin: '4px 0' } }, t('conflictModeLabel')),
                h('div', { className: 'sk-toggles' },
                  h('label', { className: 'sk-toggle' + (conflictMode === 'ai' ? ' on' : '') },
                    h('input', { type: 'radio', checked: conflictMode === 'ai', onChange: () => setConflictMode('ai') }), t('conflictModeAi')),
                  h('label', { className: 'sk-toggle' + (conflictMode === 'manual' ? ' on' : '') },
                    h('input', { type: 'radio', checked: conflictMode === 'manual', onChange: () => setConflictMode('manual') }), t('conflictModeManual'))),
                h('div', { className: 'sk-dir', style: { marginTop: 4 } }, t('conflictModeHint'))),
              // [2026-11-11 UI 化] 体积自愈：gc 双触发线（体积/孤儿）+ 自动删仓重建总闸
              h('div', null,
                h('div', { className: 'sk-dir', style: { margin: '4px 0' } }, t('selfHealTitle')),
                h('div', { style: { display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' } },
                  h('label', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                    t('gcThresholdLabel'),
                    h('input', { className: 'sk-input', type: 'number', min: 10, value: gcThreshold, onChange: e => setGcThreshold(Math.max(10, Number(e.target.value) || 500)), style: { width: 76 } })),
                  h('label', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                    t('gcOrphanRatioLabel'),
                    h('input', { className: 'sk-input', type: 'number', min: 5, max: 100, value: gcOrphanRatioPct, onChange: e => setGcOrphanRatioPct(Math.min(100, Math.max(5, Number(e.target.value) || 50))), style: { width: 64 } })),
                  h('label', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                    t('gcOrphanMinPackLabel'),
                    h('input', { className: 'sk-input', type: 'number', min: 8, value: gcOrphanMinPack, onChange: e => setGcOrphanMinPack(Math.max(8, Number(e.target.value) || 64)), style: { width: 64 } })),
                  h('label', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                    h('input', { type: 'checkbox', checked: rebuildAuto, onChange: e => setRebuildAuto(e.target.checked) }), t('rebuildAutoLabel')),
                  h('label', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                    h('input', { type: 'checkbox', checked: rebuildEvery > 0, onChange: e => setRebuildEvery(e.target.checked ? 20 : 0) }), t('rebuildEveryLabel'),
                    h('input', { className: 'sk-input', type: 'number', min: 0, value: rebuildEvery, onChange: e => setRebuildEvery(Math.max(0, Math.floor(Number(e.target.value) || 0))), style: { width: 56 } }))),
                h('div', { className: 'sk-dir', style: { marginTop: 4 } }, t('selfHealHint')),
                h('div', { className: 'sk-dir', style: { marginTop: 2 } }, t('rebuildAutoHint')),
                h('div', { className: 'sk-dir', style: { marginTop: 2 } }, t('rebuildEveryHint'))),
              h('div', { className: 'sk-toolbar' },
                h(ButtonLite, { onClick: doSave }, t('save')),
                h(ButtonLite, { disabled: !status.repoUrl || !status.hasToken, title: !status.repoUrl || !status.hasToken ? t('notConfigured') : undefined, onClick: () => setBrowseOpen(true) }, t('browseRemote')),
                h('span', { className: 'sk-spacer' }),
                h(ButtonLite, { disabled: busy || status.syncing || !status.repoUrl || !status.hasToken, title: !status.repoUrl || !status.hasToken ? t('notConfigured') : t('uploadHint'), onClick: doUpload }, t('uploadBtn')),
                h(ButtonLite, { primary: true, disabled: busy || status.syncing || !status.repoUrl || !status.hasToken, title: !status.repoUrl || !status.hasToken ? t('notConfigured') : t('downloadHint'), onClick: doDownload }, t('downloadBtn')),
                h(ButtonLite, { disabled: !busy, title: t('stopHint'), onClick: doStop }, t('stopBtn'))))
      } catch (renderErr) {
        ;(globalThis.__skErrors = globalThis.__skErrors || []).push('body: ' + (renderErr && renderErr.message))
        body = h('div', { className: 'sk-card', style: { color: 'var(--dsw-alias-state-error-primary)' } },
          '\u26A0\uFE0F ' + String((renderErr && renderErr.message) || renderErr))
      }

      return h('div', { className: 'sk-page' },
        h('div', { className: 'sk-body' }, body,
          // [2026-11-10 仓库维护] 挂在 sk-body 包装层（纯参数位，不碰 body 三元的巨型括号结构——
          // 9999.9.32 曾把本块插进 body 三元 children，实际落在语句级被创建后丢弃、页面不渲染）
          status !== null && h('div', null,
            h('div', { className: 'sk-dir', style: { margin: '4px 0' } }, t('repoMaintTitle')),
            h('div', { className: 'sk-toolbar' },
              h(ButtonLite, { disabled: repoCheckBusy, onClick: doRepoCheck }, t('repoCheckBtn')),
              h(ButtonLite, { disabled: rebuildBusy || !status.repoUrl || !status.hasToken || (repoInfo && repoInfo.rebuildSupported === false), title: !status.repoUrl || !status.hasToken ? t('notConfigured') : (repoInfo && repoInfo.rebuildSupported === false ? t('repoNotGitCode') : t('rebuildHint')), onClick: doRepoRebuild }, t('rebuildBtn'))),
            repoInfo && h('div', { className: 'sk-dir', style: { whiteSpace: 'pre-wrap', margin: '4px 0 0' } }, repoInfoText(repoInfo)))),
        conflictOpen && status && status.pendingConflict && h(AgentRunDialog, {
          t, mode: 'conflict', pending: status.pendingConflict, onClose: () => setConflictOpen(false), onToast,
        }),
        alignOpen && h(AgentRunDialog, {
          t, mode: 'align', initial: alignInitial, onClose: () => setAlignOpen(false), onToast,
        }),
        browseOpen && h(BrowseRemoteDialog, {
          t, onClose: () => setBrowseOpen(false), onToast,
        }),
        toastText && h(InToast, { text: toastText }),
      )
    }

    function SettingsSlotComponent(props) {
      useEffect(ensureStyles, [])
      return h(SettingsSection, { t: props.__t })
    }

    // ── Plugin plane contract ────────────────────────────────────────────────

    const CLIENT_NAME = '@weibaohui/dsh-sync'

    module.exports = {
      name: CLIENT_NAME,
      inject: ['slots', 'locale'],
      __internals: { NS, ZH, EN, substituteParams, formatTime, SettingsSection },
      __boot(container, opts = {}) {
        ensureStyles()
        let t = opts.t || ((key, vars) => {
          let out = EN[key] ?? key
          if (vars) for (const [k, v] of Object.entries(vars)) out = out.split('{' + k + '}').join(String(v))
          return out
        })
        const root = require('react-dom/client').createRoot(container)
        root.render(h(SettingsSection, { t }))
        return root
      },
      apply(ctx) {
        try {
          if (typeof ctx.inject === 'function') {
            ctx.inject(['sessions'], (scope) => {
              const svc = scope && scope.sessions
              if (svc && typeof svc.open === 'function') sessionsApi = svc
            })
          }
        } catch {}
        let t = (key, vars) => {
          let out = EN[key] ?? key
          if (vars) for (const [k, v] of Object.entries(vars)) out = out.split('{' + k + '}').join(String(v))
          return out
        }
        try {
          if (ctx.locale && typeof ctx.locale.register === 'function') {
            ctx.locale.register(NS, 'zh', ZH)
            ctx.locale.register(NS, 'en', EN)
            const bound = typeof ctx.locale.bind === 'function' ? ctx.locale.bind(NS) : null
            if (bound) {
              t = (key, vars) => {
                let out = bound(key) || key
                if (vars) for (const [k, v] of Object.entries(vars)) out = out.split('{' + k + '}').join(String(v))
                return out
              }
              globalThis.__dshSyncLocaleLive = true
            }
          }
        } catch (e) { try { console.error('[dsh-sync] locale init:', e) } catch {} }
        ctx.effect(() => {
          try {
            ctx.slots.inject('settings.section', () => ctx.slots.register({
              name: 'settings.section',
              id: CLIENT_NAME,
              order: 95,
              locale: NS,
              // resolveSlotLabel 调用 label() 不传参；官方模式是自带绑定翻译的闭包
              label: () => t('title'),
              inject: () => ({}),
            }, function SettingsSectionSlot() {
              return h(SettingsSlotComponent, { __t: t })
            }))
          } catch (e) { (globalThis.__skErrors = globalThis.__skErrors || []).push('settings:' + (e && e.message)); throw e }
        }, 'dsh-sync: settings section')
      },
    }

    return module.exports
  }
})
