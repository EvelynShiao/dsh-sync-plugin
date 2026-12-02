const fs = require('node:fs/promises')
const { join } = require('node:path')
const payload = /^session\.v4\.jsonl(?:\.zstd(?:\.part\d{4})?)?$/
function addOwner(owners, id, workspace) {
  if (!owners.has(id)) owners.set(id, new Set())
  owners.get(id).add(workspace)
}
function cloudOwners(paths) {
  const owners = new Map()
  for (const path of paths) {
    const [root, kind, workspace, id, file, extra] = path.split('/')
    if (root === 'sessions' && kind === 'ws' && workspace && id?.startsWith('session-') && payload.test(file || '') && extra === undefined) addOwner(owners, id, workspace)
  }
  return owners
}
async function localOwners(root) {
  const owners = new Map()
  const read = async (path) => {
    try { return await fs.readdir(path, { withFileTypes: true }) }
    catch (e) { if (e.code === 'ENOENT') return []; throw e }
  }
  for (const ws of await read(root)) {
    if (!ws.isDirectory()) continue
    for (const session of await read(join(root, ws.name))) {
      if (!session.isDirectory() || !session.name.startsWith('session-')) continue
      const files = await read(join(root, ws.name, session.name))
      if (files.some(f => f.isFile() && payload.test(f.name))) addOwner(owners, session.name, ws.name)
    }
  }
  return owners
}
function downloadConflict(id, workspaceKey, local, cloud) {
  const cloudSet = cloud.get(id)
  if (cloudSet && cloudSet.size > 1) return '云端同一会话出现在多个工作区'
  const existing = local.get(id)
  if (existing && (existing.size > 1 || !existing.has(workspaceKey))) return '本机会话已在其他工作区，保留原件'
  return null
}
function assertUniqueCloudOwners(owners) {
  const duplicates = [...owners].filter(([, workspaces]) => workspaces.size > 1)
  if (duplicates.length) {
    const items = duplicates.slice(0, 10).map(([id, ws]) => `${id}: ${[...ws].join(' / ')}`)
    throw new Error(`拒绝上传：${duplicates.length} 个会话 ID 跨工作区重复 (${items.join('; ')})`)
  }
}
module.exports = { addOwner, cloudOwners, localOwners, downloadConflict, assertUniqueCloudOwners }
