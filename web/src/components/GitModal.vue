<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { ArrowRight, Check, Refresh, Search } from '@element-plus/icons-vue'
import type { Repo } from '@shared/repo'
import type { GitBranchRef, GitCommit, GitCommitFile, GitStatusData } from '@shared/git'
import {
  checkoutGitBranch,
  checkoutGitRemoteBranch,
  deleteGitBranches,
  deleteGitBranchesSync,
  deleteGitRemoteBranches,
  fetchGitRemote,
  getGitBranches,
  getGitCommitFiles,
  getGitCommits,
  getGitStatus,
  pullGitBranch,
  pushGitBranch,
  pushGitBranchToRemote,
  restoreGitFiles,
} from '../api'
import { formatDateTime, relativeTime } from '../utils/format'
import { copyText } from '../utils/clipboard'
import OpenWithActions from './OpenWithActions.vue'

/**
 * Git 分支弹窗：把 workspace-dash 的 git-modal 能力整体搬过来，交互与功能保持等价，
 * 外观按本项目规范（Element Plus + dsh 令牌）重做。
 *
 * 用法：父组件用 `v-if` 控制挂载，每次打开都是全新实例（原版靠 open() 手写 20 个字段复位）。
 */
const props = defineProps<{ repo: Repo }>()
const emit = defineEmits<{ close: []; changed: [] }>()

const COMMIT_PAGE_SIZE = 30

// ---- 分支列表 ----
const loading = ref(true)
const error = ref('')
/** fetch 降级说明（无 remote / 网络不通时仍展示本地引用） */
const warning = ref('')
const current = ref('')
const remoteUrl = ref('')
/** 家目录缩写的仓库路径，由服务端算好（前端不碰 homedir 规则） */
const relPath = ref('')
const local = ref<GitBranchRef[]>([])
const remote = ref<GitBranchRef[]>([])
const localSearch = ref('')
const remoteSearch = ref('')
const refreshingLocal = ref(false)
const refreshingRemote = ref(false)
const branchLoading = ref('')
const branchError = ref('')

// ---- 提交记录（展开分支时按需分页加载）----
interface CommitState {
  list: GitCommit[]
  hasMore: boolean
  loading: boolean
  error: string
  loaded: boolean
}
const expanded = ref<Record<string, boolean>>({})
const commitsMap = ref<Record<string, CommitState>>({})

/**
 * 提交级展开：单条提交 → 变更文件列表。
 * 提交历史不可变，同 hash 在任何分支下结果都一样，故按 hash 缓存、跨分支共用。
 */
interface CommitFilesState {
  list: GitCommitFile[]
  loading: boolean
  error: string
}
/** key = `${分支key}:${hash}`，只表达「这一行展开了没有」 */
const expandedCommits = ref<Record<string, boolean>>({})
/** key = hash，只表达「这个提交的文件拉到了没有」 */
const commitFilesMap = ref<Record<string, CommitFilesState>>({})

// ---- 工作区状态 ----
const status = ref<GitStatusData | null>(null)
const syncLoading = ref(false)
const syncError = ref('')
const switchingBranch = ref('')
const checkoutError = ref('')
const selectedMap = ref<Record<string, boolean>>({})

// ---- 撤销文件改动 ----
const restoreVisible = ref(false)
const restoreSelected = ref<Record<string, boolean>>({})
const restoreAllChecked = ref(true)
const restoring = ref(false)
const restoreError = ref('')

// ---- 复制回显 ----
// 值 = 刚复制的那个字符串，1.5s 后清空用于按钮文字回显。
// 分支名与提交号各用一个，避免「复制分支名」把同名的提交按钮也点亮。
const copiedBranch = ref('')
const copiedHash = ref('')
const copiedPath = ref(false)
let copiedBranchTimer: ReturnType<typeof setTimeout> | undefined
let copiedHashTimer: ReturnType<typeof setTimeout> | undefined
let copiedPathTimer: ReturnType<typeof setTimeout> | undefined

/**
 * 复制 → 1.5s 回显。失败时提示手动复制（非安全上下文且 execCommand 回退也失效的极端情况）。
 * 回显定时器统一 clear 后重设：连续点两次同一个按钮时不会提前熄灭。
 */
async function copyThenFlash(text: string, flash: () => void, reset: () => void): Promise<void> {
  if (!(await copyText(text))) {
    ElMessage.error('复制失败，请手动复制')
    return
  }
  flash()
  reset()
}

function copyBranch(name: string): void {
  void copyThenFlash(
    name,
    () => {
      copiedBranch.value = name
    },
    () => {
      clearTimeout(copiedBranchTimer)
      copiedBranchTimer = setTimeout(() => {
        copiedBranch.value = ''
      }, 1500)
    },
  )
}

function copyHash(hash: string): void {
  if (hash === '') return
  void copyThenFlash(
    hash,
    () => {
      copiedHash.value = hash
    },
    () => {
      clearTimeout(copiedHashTimer)
      copiedHashTimer = setTimeout(() => {
        copiedHash.value = ''
      }, 1500)
    },
  )
}

function copyRelPath(): void {
  if (relPath.value === '') return
  void copyThenFlash(
    relPath.value,
    () => {
      copiedPath.value = true
    },
    () => {
      clearTimeout(copiedPathTimer)
      copiedPathTimer = setTimeout(() => {
        copiedPath.value = false
      }, 1500)
    },
  )
}

// ---- 派生 ----

const localNameSet = computed<Set<string>>(() => new Set(local.value.map((b) => b.name)))

const filteredLocal = computed(() => filterBranches(local.value, localSearch.value))
const filteredRemote = computed(() => filterBranches(remote.value, remoteSearch.value))

/** 当前分支不能被删除，也不参与勾选 */
const selectableLocal = computed(() => filteredLocal.value.filter((b) => b.name !== current.value))

// 只统计「检索后可见」的勾选，避免误删看不见的分支
const selectedLocal = computed(() => selectableLocal.value.filter((b) => selectedMap.value[`l:${b.name}`]))
const selectedRemote = computed(() => filteredRemote.value.filter((b) => selectedMap.value[`r:${b.name}`]))

const allLocalChecked = computed(
  () => selectableLocal.value.length > 0 && selectedLocal.value.length === selectableLocal.value.length,
)
const allRemoteChecked = computed(
  () => filteredRemote.value.length > 0 && selectedRemote.value.length === filteredRemote.value.length,
)

/** SSH / 本地路径远程地址不能当网页打开，只有 http(s) 才给链接 */
const remoteHref = computed(() => (/^https?:\/\//i.test(remoteUrl.value) ? remoteUrl.value : ''))

const changedFiles = computed(() => status.value?.changes ?? [])
const selectedRestoreCount = computed(() => changedFiles.value.filter((c) => restoreSelected.value[c.file]).length)

const aheadBehindLabel = computed(() => {
  const s = status.value
  if (!s) return ''
  const parts: string[] = []
  if (s.behind > 0) parts.push(`落后 ${s.behind}`)
  if (s.ahead > 0) parts.push(`领先 ${s.ahead}`)
  return parts.join(' · ')
})

// ---- 读取 ----

async function loadBranches(initial = false): Promise<void> {
  if (initial) loading.value = true
  error.value = ''
  try {
    const data = await getGitBranches(props.repo.localId)
    applyBranches(data)
  } catch (e) {
    error.value = errorText(e, '获取分支失败')
  } finally {
    loading.value = false
    refreshingLocal.value = false
  }
}

async function loadStatus(): Promise<void> {
  try {
    status.value = await getGitStatus(props.repo.localId)
  } catch {
    // 状态卡是辅助信息，失败不打断分支列表
    status.value = null
  }
}

/** fetch --prune：拉取远程引用后刷新列表（失败时带 warning 降级） */
async function refreshRemote(): Promise<void> {
  if (refreshingRemote.value) return
  refreshingRemote.value = true
  error.value = ''
  warning.value = ''
  try {
    applyBranches(await fetchGitRemote(props.repo.localId))
  } catch (e) {
    error.value = errorText(e, '拉取远程分支失败')
  } finally {
    refreshingRemote.value = false
    refreshingLocal.value = false
  }
}

/** 仅重读本地分支（不起网络请求） */
async function refreshLocal(): Promise<void> {
  if (refreshingLocal.value) return
  refreshingLocal.value = true
  error.value = ''
  warning.value = ''
  try {
    applyBranches(await getGitBranches(props.repo.localId))
  } catch (e) {
    error.value = errorText(e, '刷新本地分支失败')
  } finally {
    refreshingLocal.value = false
  }
}

function applyBranches(data: {
  current: string
  remoteUrl: string
  relPath: string
  local: GitBranchRef[]
  remote: GitBranchRef[]
  warning?: string
}): void {
  current.value = data.current
  remoteUrl.value = data.remoteUrl
  relPath.value = data.relPath
  local.value = data.local
  remote.value = data.remote
  warning.value = data.warning ?? ''
  // 勾选状态按新列表收敛，避免删掉的分支残留勾选
  const next: Record<string, boolean> = {}
  for (const b of data.local) if (selectedMap.value[`l:${b.name}`]) next[`l:${b.name}`] = true
  for (const b of data.remote) if (selectedMap.value[`r:${b.name}`]) next[`r:${b.name}`] = true
  selectedMap.value = next
  // 已展开的分支重载首屏提交，避免展示过期数据
  for (const key of Object.keys(expanded.value)) void loadCommits(key, key.slice(2), false)
}

// ---- 提交记录 ----

function isExpanded(key: string): boolean {
  return expanded.value[key] === true
}

function toggleExpand(key: string): void {
  if (isExpanded(key)) {
    expanded.value[key] = false
    return
  }
  expanded.value[key] = true
  const state = commitsMap.value[key]
  // 已加载过则用缓存；上次失败的允许重试
  if (!state || !state.loaded || state.error !== '') void loadCommits(key, key.slice(2), false)
}

function commitsOf(key: string): GitCommit[] {
  return commitsMap.value[key]?.list ?? []
}
function commitsLoading(key: string): boolean {
  return commitsMap.value[key]?.loading === true
}
function commitsHasMore(key: string): boolean {
  return commitsMap.value[key]?.hasMore === true
}
function commitsLoaded(key: string): boolean {
  return commitsMap.value[key]?.loaded === true
}
function commitsError(key: string): string {
  return commitsMap.value[key]?.error ?? ''
}

async function loadCommits(key: string, ref: string, more: boolean): Promise<void> {
  // ⚠️ 必须先写入 map、再从 map 里取回：直接持有刚 new 出来的原始对象，
  // 后续在 await 之后修改它不会经过响应式代理，视图会一直停在「加载中」。
  if (commitsMap.value[key] === undefined) {
    commitsMap.value[key] = { list: [], hasMore: true, loading: false, error: '', loaded: false }
  }
  const state: CommitState = commitsMap.value[key]
  if (state.loading) return
  if (more && !state.hasMore) return
  const skip = more ? state.list.length : 0
  state.loading = true
  state.error = ''
  try {
    const data = await getGitCommits(props.repo.localId, ref, skip, COMMIT_PAGE_SIZE)
    state.list = more ? state.list.concat(data.commits) : data.commits
    state.hasMore = data.hasMore
    state.loaded = true
  } catch (e) {
    state.error = errorText(e, '加载提交失败')
    state.loaded = true
  } finally {
    state.loading = false
  }
}

// ---- 提交级展开：单条提交的文件变更 ----

function isCommitExpanded(branchKey: string, hash: string): boolean {
  return expandedCommits.value[`${branchKey}:${hash}`] === true
}

/** 展开/收起单条提交；首次展开（或上次失败）时按需拉文件列表 */
function toggleCommitExpand(branchKey: string, hash: string): void {
  if (hash === '') return
  const key = `${branchKey}:${hash}`
  if (expandedCommits.value[key] === true) {
    expandedCommits.value[key] = false
    return
  }
  expandedCommits.value[key] = true
  const state = commitFilesMap.value[hash]
  // 已加载过直接用缓存（跨分支共用）；上次失败的允许重试
  if (state === undefined || state.error !== '') void loadCommitFiles(hash)
}

function commitFilesOf(hash: string): GitCommitFile[] {
  return commitFilesMap.value[hash]?.list ?? []
}
function commitFilesLoading(hash: string): boolean {
  return commitFilesMap.value[hash]?.loading === true
}
function commitFilesError(hash: string): string {
  return commitFilesMap.value[hash]?.error ?? ''
}

async function loadCommitFiles(hash: string): Promise<void> {
  // 同 loadCommits：必须先写入 map 再从 map 取回，await 后改原始对象不会触发视图更新
  if (commitFilesMap.value[hash] === undefined) {
    commitFilesMap.value[hash] = { list: [], loading: false, error: '' }
  }
  const state: CommitFilesState = commitFilesMap.value[hash]
  if (state.loading) return
  state.loading = true
  state.error = ''
  try {
    const data = await getGitCommitFiles(props.repo.localId, hash)
    state.list = data.files
  } catch (e) {
    state.error = errorText(e, '加载文件列表失败')
  } finally {
    state.loading = false
  }
}

// ---- 分支操作 ----

/** 切换/签出/推送等操作成功后统一刷新分支与状态 */
async function afterWrite(): Promise<void> {
  emit('changed')
  await Promise.all([loadBranches(), loadStatus()])
}

async function checkout(branch: string): Promise<void> {
  if (branch === current.value || switchingBranch.value !== '') return
  switchingBranch.value = branch
  checkoutError.value = ''
  try {
    await checkoutGitBranch(props.repo.localId, branch)
    ElMessage.success(`已切换到 ${branch}`)
    await afterWrite()
  } catch (e) {
    checkoutError.value = errorText(e, '切换失败')
  } finally {
    switchingBranch.value = ''
  }
}

async function checkoutRemote(branch: string): Promise<void> {
  if (branchLoading.value !== '') return
  branchLoading.value = `${branch}:checkoutRemote`
  branchError.value = ''
  try {
    const data = await checkoutGitRemoteBranch(props.repo.localId, branch)
    ElMessage.success(`已签出到 ${data.branch ?? branch}`)
    await afterWrite()
  } catch (e) {
    branchError.value = errorText(e, '签出失败')
  } finally {
    branchLoading.value = ''
  }
}

async function pushBranchToRemote(branch: string): Promise<void> {
  if (branchLoading.value !== '') return
  branchLoading.value = `${branch}:pushRemote`
  branchError.value = ''
  try {
    await pushGitBranchToRemote(props.repo.localId, branch)
    ElMessage.success(`已推送 ${branch} 到远端`)
    await afterWrite()
  } catch (e) {
    branchError.value = errorText(e, '推送失败')
  } finally {
    branchLoading.value = ''
  }
}

async function pullBranch(): Promise<void> {
  if (syncLoading.value) return
  syncLoading.value = true
  syncError.value = ''
  try {
    await pullGitBranch(props.repo.localId)
    ElMessage.success('拉取完成')
    await afterWrite()
  } catch (e) {
    syncError.value = errorText(e, '拉取失败')
  } finally {
    syncLoading.value = false
  }
}

async function pushBranch(): Promise<void> {
  if (syncLoading.value) return
  syncLoading.value = true
  syncError.value = ''
  try {
    await pushGitBranch(props.repo.localId)
    ElMessage.success('推送完成')
    await afterWrite()
  } catch (e) {
    syncError.value = errorText(e, '推送失败')
  } finally {
    syncLoading.value = false
  }
}

// ---- 选择与删除 ----

function toggleSelect(key: string, value: boolean): void {
  selectedMap.value[key] = value
}

function toggleSelectAllLocal(value: boolean): void {
  for (const b of selectableLocal.value) selectedMap.value[`l:${b.name}`] = value
}

function toggleSelectAllRemote(value: boolean): void {
  for (const b of filteredRemote.value) selectedMap.value[`r:${b.name}`] = value
}

function clearSelected(scope: 'local' | 'remote'): void {
  const prefix = `${scope === 'local' ? 'l' : 'r'}:`
  for (const key of Object.keys(selectedMap.value)) {
    if (key.startsWith(prefix)) selectedMap.value[key] = false
  }
}

/**
 * 删除确认弹窗的状态。
 *
 * 为什么不用 ElMessageBox：确认框在点下按钮的瞬间就销毁了，失败信息只能退化成页面顶部的
 * alert，想重试得重新勾选、重新点一次。改成一个受控的二级弹窗后，失败时**弹窗不关**，
 * 并且把失败项回填成待删列表 —— 用户原地再点一次即可。
 */
interface DeleteConfirm {
  scope: 'local' | 'remote'
  items: string[]
}
const deleteConfirm = ref<DeleteConfirm | null>(null)
/** 弹窗内的失败明细：每条带分支名，便于逐条辨认（比拼成一长串更好读） */
const deleteFailures = ref<{ name: string; error: string }[]>([])
const deleteError = ref('')
const deleting = ref(false)

/**
 * 选中项里「有远端同名分支」的个数 —— 为 0 时不该出现「同步删除」按钮。
 *
 * 判据是分支的 upstream：有追踪远端，才谈得上删远端。
 * 注意它只说明**有追踪配置**，不保证远端此刻还在（可能已被他人删除）——
 * 那种情况下服务端会判定为 missing 并跳过远端，不算失败。
 */
const syncDeleteCount = computed(() => {
  const confirm = deleteConfirm.value
  if (confirm === null || confirm.scope !== 'local') return 0
  const withUpstream = new Set(
    local.value.filter((b) => b.upstream !== '').map((b) => b.name),
  )
  return confirm.items.filter((name) => withUpstream.has(name)).length
})

const deleteTitle = computed(() => {
  const scope = deleteConfirm.value?.scope
  return scope === 'remote' ? '确认删除远程分支' : '确认删除本地分支'
})

const deleteNote = computed(() => {
  if (deleteConfirm.value?.scope === 'remote') {
    return '将执行 git push --delete，删除后团队成员都会同步消失，不可撤销。'
  }
  // 选中项里有带追踪远端的才会出现「同步删除」按钮，此时不能笼统说「不影响远程」——
  // 下面那条提示讲的是同一件事，两句放在一起会自相矛盾。故按情况分开措辞。
  if (syncDeleteCount.value > 0) {
    return '点击「删除」只移除本地分支，远端不受影响；点击「同步删除」则远端同名分支一并删除。两者都不做合并检查，未合并的提交会从分支引用上丢失，可用 reflog 找回。'
  }
  return '将执行 git branch -D 强制删除，不做合并检查；未合并的提交会从分支引用上丢失，可用 reflog 找回。不影响远程。'
})

/**
 * 打开删除确认：单条与批量共用。
 * 删除本地用 -D 强制删，所以文案必须点明「未合并的提交会从分支引用上丢失」以及「可用 reflog 找回」。
 */
function requestDelete(scope: 'local' | 'remote', items: string[]): void {
  if (branchLoading.value !== '' || items.length === 0) return
  deleteFailures.value = []
  deleteError.value = ''
  deleteConfirm.value = { scope, items: [...items] }
}

function cancelDelete(): void {
  if (deleting.value) return
  deleteConfirm.value = null
  deleteFailures.value = []
  deleteError.value = ''
}

/**
 * 执行删除。
 *
 * 三种结局分开处理，因为它们对用户意味着完全不同的事：
 * - 全部成功：关弹窗、清勾选；
 * - 部分成功：**弹窗保留**，只把成功项从列表里剔掉、失败项连同原因留下，用户可原地重试；
 * - 整批被拒（如入参非法）：一个都没删，列表原样保留，只显示错误。
 */
async function confirmDelete(sync = false): Promise<void> {
  const confirm = deleteConfirm.value
  if (confirm === null || deleting.value) return
  const { scope, items } = confirm
  // 同步删除只对本地分支有意义：远端分支没有「它的远端」这一层
  const doSync = sync && scope === 'local'
  deleting.value = true
  branchLoading.value = `delete:${scope}`
  deleteFailures.value = []
  deleteError.value = ''
  try {
    const data = doSync
      ? await deleteGitBranchesSync(props.repo.localId, items)
      : scope === 'local'
        ? await deleteGitBranches(props.repo.localId, items)
        : await deleteGitRemoteBranches(props.repo.localId, items)

    const failedNames = new Set(data.failed.map((f) => f.name))
    // 只保留「确实失败了」的项：成功删掉的从待删列表里消失
    deleteConfirm.value = { scope, items: items.filter((name) => failedNames.has(name)) }
    deleteFailures.value = data.failed.map((f) => ({
      name: f.name,
      // 去掉 git 的 error:/fatal: 前缀，弹窗里更干净
      error: f.error.replace(/^(error|fatal):\s*/i, ''),
    }))

    if (data.deleted.length > 0) {
      clearSelected(scope)
      // 同步删除时把「远端没动」的分支说清楚：用户点了同步却只删了本地，必须给出原因
      const skipped = Object.keys(data.remoteSkipped ?? {}).length
      if (doSync && skipped > 0) {
        ElMessage.success(
          `已删除 ${data.deleted.length} 个分支，其中 ${skipped} 个远端没有同名分支，只删了本地`,
        )
      } else {
        ElMessage.success(`已删除 ${data.deleted.length} 个分支`)
      }
    }
    if (data.failed.length === 0) {
      deleteConfirm.value = null
    } else if (data.deleted.length === 0) {
      ElMessage.error(`删除失败 ${data.failed.length} 个`)
    } else {
      ElMessage.error(`删除失败 ${data.failed.length} 个，成功 ${data.deleted.length} 个`)
    }
    await afterWrite()
  } catch (e) {
    // 整个请求被拒（入参校验不通过等）：一个都没删，列表不动
    deleteError.value = errorText(e, '删除失败')
  } finally {
    deleting.value = false
    branchLoading.value = ''
  }
}

// ---- 撤销文件改动 ----

function openRestore(): void {
  if (changedFiles.value.length === 0) return
  const selected: Record<string, boolean> = {}
  for (const c of changedFiles.value) selected[c.file] = true
  restoreSelected.value = selected
  restoreAllChecked.value = true
  restoreError.value = ''
  restoreVisible.value = true
}

function toggleRestoreAll(value: boolean): void {
  const selected: Record<string, boolean> = {}
  for (const c of changedFiles.value) selected[c.file] = value
  restoreSelected.value = selected
  restoreAllChecked.value = value
}

function toggleRestoreFile(file: string, value: boolean): void {
  restoreSelected.value[file] = value
  restoreAllChecked.value = changedFiles.value.every((c) => restoreSelected.value[c.file] === true)
}

async function confirmRestore(): Promise<void> {
  const files = changedFiles.value.filter((c) => restoreSelected.value[c.file]).map((c) => c.file)
  if (files.length === 0 || restoring.value) return
  restoring.value = true
  restoreError.value = ''
  try {
    await restoreGitFiles(props.repo.localId, files)
    ElMessage.success(`已撤销 ${files.length} 个文件的改动`)
    restoreVisible.value = false
    emit('changed')
    await loadStatus()
  } catch (e) {
    restoreError.value = errorText(e, '撤销失败')
  } finally {
    restoring.value = false
  }
}

// ---- 展示辅助 ----

function filterBranches(list: GitBranchRef[], keyword: string): GitBranchRef[] {
  const kw = keyword.trim().toLowerCase()
  if (kw === '') return list
  return list.filter((b) => b.name.toLowerCase().includes(kw))
}

function remoteLocalName(remoteRef: string): string {
  const idx = remoteRef.indexOf('/')
  return idx === -1 ? remoteRef : remoteRef.slice(idx + 1)
}

/** 远程分支已有同名本地分支时不再提供「签出」 */
function isLocalBranch(remoteRef: string): boolean {
  return localNameSet.value.has(remoteLocalName(remoteRef))
}

/** porcelain 状态码 → 中文短标签 */
function statusChar(code: string): string {
  if (code === '') return ''
  if (code.includes('A')) return '新增'
  if (code.includes('D')) return '删除'
  if (code.includes('R')) return '重命名'
  if (code.includes('M')) return '修改'
  return code
}

/**
 * diff-tree --name-status 的状态字母 → 色板类。
 * A 绿 / M 蓝 / D 红 / T 灰（类型变更），未知字母原样展示但不着色。
 */
function fileStatusClass(code: string): string {
  switch (code.toUpperCase()) {
    case 'A':
      return 'is-added'
    case 'M':
      return 'is-modified'
    case 'D':
      return 'is-deleted'
    default:
      return 'is-other'
  }
}

function errorText(e: unknown, fallback: string): string {
  return e instanceof Error && e.message !== '' ? e.message : fallback
}

/** 弹窗由父组件 v-if 挂载，关闭动作（✕ / ESC）统一通知父组件卸载，状态随之自然重置 */
function onVisibleChange(value: boolean): void {
  if (!value) emit('close')
}

onMounted(() => {
  void loadStatus()
  void loadBranches(true)
})

// 弹窗可能在一段回显倒计时内被关掉：清掉定时器，避免卸载后再去改已销毁的 ref
onUnmounted(() => {
  clearTimeout(copiedBranchTimer)
  clearTimeout(copiedHashTimer)
  clearTimeout(copiedPathTimer)
})
</script>

<template>
  <el-dialog
    :model-value="true"
    width="960px"
    top="6vh"
    :close-on-click-modal="false"
    class="git-dialog"
    @update:model-value="onVisibleChange"
  >
    <template #header>
      <div class="git-head">
        <div class="git-head-text">
          <div class="git-head-main">
            <span class="git-title">{{ repo.name }}</span>
            <span
              v-if="current"
              class="git-chip mono"
            >
              当前 {{ current }}
            </span>
          </div>
          <a
            v-if="remoteHref !== ''"
            class="git-remote mono"
            :href="remoteHref"
            target="_blank"
            rel="noopener noreferrer"
            :title="remoteUrl"
          >
            {{ remoteUrl }}
          </a>
          <span
            v-else-if="remoteUrl !== ''"
            class="git-remote mono is-plain"
            :title="remoteUrl"
          >
            {{ remoteUrl }}
          </span>
        </div>
        <!-- 打开目标与列表页共用同一组件（规划 11 §4）：对象是仓库而不是分支，故放 header -->
        <OpenWithActions
          :repo="repo"
          class="git-head-actions"
        />
      </div>
    </template>

    <div
      v-if="loading"
      class="git-loading"
    >
      <el-skeleton
        :rows="6"
        animated
      />
    </div>

    <el-alert
      v-else-if="error"
      type="error"
      :closable="false"
      show-icon
      :title="error"
    />

    <template v-else>
      <!-- 状态卡：左分支与改动概览，右常用同步动作 -->
      <div class="git-status">
        <div class="git-status-left">
          <span class="git-status-branch mono">{{ current || '(detached HEAD)' }}</span>
          <el-tag
            v-if="status === null"
            type="info"
            size="small"
          >
            状态读取中
          </el-tag>
          <template v-else-if="status">
            <el-tag
              v-if="status.hasChanges"
              type="warning"
              size="small"
              disable-transitions
            >
              有改动 {{ status.changedCount }}
            </el-tag>
            <el-tag
              v-else
              type="success"
              size="small"
              disable-transitions
            >
              无改动
            </el-tag>
            <el-tag
              v-if="status.untrackedCount > 0"
              type="info"
              size="small"
              disable-transitions
            >
              未跟踪 {{ status.untrackedCount }}
            </el-tag>
            <el-tag
              v-if="aheadBehindLabel !== ''"
              type="danger"
              size="small"
              disable-transitions
            >
              {{ aheadBehindLabel }}
            </el-tag>
            <el-tag
              v-else-if="status.upstream !== ''"
              type="info"
              size="small"
              disable-transitions
            >
              已同步
            </el-tag>
            <span
              v-if="status.upstream !== ''"
              class="git-upstream mono"
            >
              {{ status.upstream }}
            </span>
          </template>
        </div>
        <div class="git-status-right">
          <!-- 相对路径：粘进终端就能 cd 过去，比绝对路径少一截家目录前缀 -->
          <el-button
            v-if="relPath !== ''"
            size="small"
            :title="`复制 ${relPath}`"
            @click="copyRelPath"
          >
            {{ copiedPath ? '已复制' : '相对路径' }}
          </el-button>
          <el-button
            v-if="status?.hasChanges"
            size="small"
            @click="openRestore"
          >
            撤销改动
          </el-button>
          <el-button
            size="small"
            :loading="syncLoading"
            :disabled="syncLoading"
            @click="pullBranch"
          >
            拉取
          </el-button>
          <el-button
            size="small"
            type="primary"
            :loading="syncLoading"
            :disabled="syncLoading"
            @click="pushBranch"
          >
            推送
          </el-button>
        </div>
      </div>

      <el-alert
        v-if="warning !== ''"
        class="git-alert"
        type="warning"
        :closable="false"
        show-icon
        :title="warning"
      />
      <el-alert
        v-if="syncError !== ''"
        class="git-alert"
        type="error"
        show-icon
        :title="syncError"
        @close="syncError = ''"
      />
      <el-alert
        v-if="branchError !== ''"
        class="git-alert"
        type="error"
        show-icon
        :title="branchError"
        @close="branchError = ''"
      />
      <el-alert
        v-if="checkoutError !== ''"
        class="git-alert"
        type="error"
        show-icon
        :title="checkoutError"
        @close="checkoutError = ''"
      />

      <!-- 本地 / 远程两列 -->
      <div class="git-columns">
        <section class="git-col">
          <header class="git-col-head">
            <span class="git-col-title">本地分支</span>
            <span class="git-count tnum">{{ local.length }}</span>
            <el-button
              class="git-refresh"
              link
              :icon="Refresh"
              :loading="refreshingLocal"
              :disabled="refreshingLocal"
              title="刷新本地分支"
              @click="refreshLocal"
            />
            <span class="git-col-tools">
              <el-checkbox
                v-if="selectableLocal.length > 0"
                :model-value="allLocalChecked"
                @update:model-value="(v: boolean | string | number) => toggleSelectAllLocal(!!v)"
              >
                全选
              </el-checkbox>
              <el-button
                v-if="selectedLocal.length > 0"
                link
                class="git-batch-del"
                :disabled="branchLoading !== ''"
                @click="requestDelete('local', selectedLocal.map((b) => b.name))"
              >
                删除({{ selectedLocal.length }})
              </el-button>
            </span>
          </header>
          <el-input
            v-model="localSearch"
            :prefix-icon="Search"
            size="small"
            placeholder="检索本地分支"
            clearable
          />

          <div class="git-list">
            <el-empty
              v-if="filteredLocal.length === 0"
              :image-size="60"
              :description="local.length > 0 ? '无匹配分支' : '暂无本地分支'"
            />
            <div
              v-for="b in filteredLocal"
              :key="`l:${b.name}`"
              class="git-branch-block"
            >
              <div
                class="git-branch"
                :class="{ 'is-current': b.name === current, 'is-open': isExpanded(`l:${b.name}`) }"
                :title="b.name"
                @click="toggleExpand(`l:${b.name}`)"
              >
                <span
                  class="git-pick"
                  @click.stop
                >
                  <el-checkbox
                    v-if="b.name !== current"
                    :model-value="!!selectedMap[`l:${b.name}`]"
                    @update:model-value="(v: boolean | string | number) => toggleSelect(`l:${b.name}`, !!v)"
                  />
                </span>
                <el-icon
                  v-if="b.name === current"
                  class="git-check"
                >
                  <Check />
                </el-icon>
                <span
                  v-else
                  class="git-check"
                />
                <span class="git-name mono">{{ b.name }}</span>
                <span class="git-time tnum">{{ relativeTime(b.updatedAt) }}</span>
                <span
                  class="git-row-ops"
                  @click.stop
                >
                  <el-button
                    link
                    class="git-op"
                    :title="`复制分支名 ${b.name}`"
                    @click="copyBranch(b.name)"
                  >
                    {{ copiedBranch === b.name ? '已复制' : '复制' }}
                  </el-button>
                  <el-button
                    v-if="b.name !== current"
                    link
                    class="git-op"
                    :loading="switchingBranch === b.name"
                    :disabled="switchingBranch !== '' || branchLoading !== ''"
                    @click="checkout(b.name)"
                  >
                    切换
                  </el-button>
                  <el-button
                    link
                    class="git-op"
                    :loading="branchLoading === `${b.name}:pushRemote`"
                    :disabled="branchLoading !== ''"
                    @click="pushBranchToRemote(b.name)"
                  >
                    推送
                  </el-button>
                  <el-button
                    link
                    class="git-op is-danger"
                    :loading="branchLoading === `delete:local`"
                    :disabled="branchLoading !== '' || b.name === current"
                    :title="b.name === current ? '当前分支不能删除' : `删除本地分支 ${b.name}`"
                    @click="requestDelete('local', [b.name])"
                  >
                    删除
                  </el-button>
                </span>
                <el-icon
                  class="git-arrow"
                  :class="{ 'is-open': isExpanded(`l:${b.name}`) }"
                >
                  <ArrowRight />
                </el-icon>
              </div>

              <div
                v-if="isExpanded(`l:${b.name}`)"
                class="git-commits"
              >
                <template v-if="commitsOf(`l:${b.name}`).length > 0">
                  <div
                    v-for="c in commitsOf(`l:${b.name}`)"
                    :key="c.hash"
                    class="git-commit"
                  >
                    <div
                      class="git-commit-head"
                      :class="{ 'is-open': isCommitExpanded(`l:${b.name}`, c.hash) }"
                      :title="`展开查看 ${c.hash} 改动的文件`"
                      @click="toggleCommitExpand(`l:${b.name}`, c.hash)"
                    >
                      <el-icon class="git-commit-arrow">
                        <ArrowRight />
                      </el-icon>
                      <div class="git-commit-body">
                        <div class="git-commit-subject">
                          {{ c.subject }}
                        </div>
                        <div class="git-commit-meta">
                          <!-- hash 本身就是复制按钮：点击只复制，必须 stop，否则会连带切换展开态 -->
                          <button
                            type="button"
                            class="git-commit-hash mono"
                            :class="{ 'is-copied': copiedHash === c.hash }"
                            :title="`复制提交编号 ${c.hash}`"
                            @click.stop="copyHash(c.hash)"
                          >
                            {{ copiedHash === c.hash ? '已复制' : c.hash }}
                          </button>
                          <span>{{ c.author }} · {{ relativeTime(c.time) }}</span>
                          <span class="git-commit-time tnum">{{ formatDateTime(c.time) }}</span>
                        </div>
                      </div>
                    </div>

                    <!-- 文件变更：按 hash 缓存，加载/失败/空态都要能就地看到 -->
                    <div
                      v-if="isCommitExpanded(`l:${b.name}`, c.hash)"
                      class="git-commit-files"
                    >
                      <div
                        v-if="commitFilesLoading(c.hash)"
                        class="git-hint"
                      >
                        正在加载文件列表…
                      </div>
                      <div
                        v-else-if="commitFilesError(c.hash) !== ''"
                        class="git-hint is-error"
                      >
                        {{ commitFilesError(c.hash) }}
                        <el-button
                          link
                          class="git-more"
                          @click.stop="loadCommitFiles(c.hash)"
                        >
                          重试
                        </el-button>
                      </div>
                      <div
                        v-else-if="commitFilesOf(c.hash).length === 0"
                        class="git-hint"
                      >
                        无文件变更
                      </div>
                      <template v-else>
                        <div
                          v-for="f in commitFilesOf(c.hash)"
                          :key="`${f.status}:${f.file}`"
                          class="git-commit-file"
                        >
                          <span
                            class="git-commit-file-status mono"
                            :class="fileStatusClass(f.status)"
                          >{{ f.status }}</span>
                          <span
                            class="git-commit-file-path mono"
                            :title="f.file"
                          >{{ f.file }}</span>
                        </div>
                      </template>
                    </div>
                  </div>
                </template>
                <div
                  v-if="commitsLoading(`l:${b.name}`) && commitsOf(`l:${b.name}`).length === 0"
                  class="git-hint"
                >
                  正在加载提交…
                </div>
                <div
                  v-else-if="commitsError(`l:${b.name}`) !== ''"
                  class="git-hint is-error"
                >
                  {{ commitsError(`l:${b.name}`) }}
                </div>
                <div
                  v-else-if="commitsLoaded(`l:${b.name}`) && commitsOf(`l:${b.name}`).length === 0"
                  class="git-hint"
                >
                  暂无提交
                </div>
                <el-button
                  v-if="commitsHasMore(`l:${b.name}`)"
                  link
                  class="git-more"
                  :loading="commitsLoading(`l:${b.name}`)"
                  @click.stop="loadCommits(`l:${b.name}`, b.name, true)"
                >
                  {{ commitsLoading(`l:${b.name}`) ? '加载中…' : '加载更多提交' }}
                </el-button>
                <div
                  v-else-if="commitsOf(`l:${b.name}`).length > 0"
                  class="git-hint"
                >
                  已全部加载（共 {{ commitsOf(`l:${b.name}`).length }} 条）
                </div>
              </div>
            </div>
          </div>
        </section>

        <section class="git-col">
          <header class="git-col-head">
            <span class="git-col-title">远程分支</span>
            <span class="git-count tnum">{{ remote.length }}</span>
            <el-button
              class="git-refresh"
              link
              :icon="Refresh"
              :loading="refreshingRemote"
              :disabled="refreshingRemote"
              title="拉取远程分支（git fetch --prune）"
              @click="refreshRemote"
            />
            <span class="git-col-tools">
              <el-checkbox
                v-if="filteredRemote.length > 0"
                :model-value="allRemoteChecked"
                @update:model-value="(v: boolean | string | number) => toggleSelectAllRemote(!!v)"
              >
                全选
              </el-checkbox>
              <el-button
                v-if="selectedRemote.length > 0"
                link
                class="git-batch-del"
                :disabled="branchLoading !== ''"
                @click="requestDelete('remote', selectedRemote.map((b) => b.name))"
              >
                删除({{ selectedRemote.length }})
              </el-button>
            </span>
          </header>
          <el-input
            v-model="remoteSearch"
            :prefix-icon="Search"
            size="small"
            placeholder="检索远程分支"
            clearable
          />

          <div class="git-list">
            <el-empty
              v-if="filteredRemote.length === 0"
              :image-size="60"
              :description="remote.length > 0 ? '无匹配分支' : '暂无远程分支'"
            />
            <div
              v-for="b in filteredRemote"
              :key="`r:${b.name}`"
              class="git-branch-block"
            >
              <div
                class="git-branch"
                :class="{ 'is-open': isExpanded(`r:${b.name}`) }"
                :title="b.name"
                @click="toggleExpand(`r:${b.name}`)"
              >
                <span
                  class="git-pick"
                  @click.stop
                >
                  <el-checkbox
                    :model-value="!!selectedMap[`r:${b.name}`]"
                    @update:model-value="(v: boolean | string | number) => toggleSelect(`r:${b.name}`, !!v)"
                  />
                </span>
                <span class="git-check" />
                <span class="git-name mono">{{ b.name }}</span>
                <span class="git-time tnum">{{ relativeTime(b.updatedAt) }}</span>
                <span
                  class="git-row-ops"
                  @click.stop
                >
                  <el-button
                    link
                    class="git-op"
                    :title="`复制分支名 ${b.name}`"
                    @click="copyBranch(b.name)"
                  >
                    {{ copiedBranch === b.name ? '已复制' : '复制' }}
                  </el-button>
                  <el-button
                    v-if="!isLocalBranch(b.name)"
                    link
                    class="git-op"
                    :loading="branchLoading === `${b.name}:checkoutRemote`"
                    :disabled="branchLoading !== ''"
                    @click="checkoutRemote(b.name)"
                  >
                    签出
                  </el-button>
                  <el-button
                    link
                    class="git-op is-danger"
                    :loading="branchLoading === `delete:remote`"
                    :disabled="branchLoading !== ''"
                    @click="requestDelete('remote', [b.name])"
                  >
                    删除
                  </el-button>
                </span>
                <el-icon
                  class="git-arrow"
                  :class="{ 'is-open': isExpanded(`r:${b.name}`) }"
                >
                  <ArrowRight />
                </el-icon>
              </div>

              <div
                v-if="isExpanded(`r:${b.name}`)"
                class="git-commits"
              >
                <template v-if="commitsOf(`r:${b.name}`).length > 0">
                  <div
                    v-for="c in commitsOf(`r:${b.name}`)"
                    :key="c.hash"
                    class="git-commit"
                  >
                    <div
                      class="git-commit-head"
                      :class="{ 'is-open': isCommitExpanded(`r:${b.name}`, c.hash) }"
                      :title="`展开查看 ${c.hash} 改动的文件`"
                      @click="toggleCommitExpand(`r:${b.name}`, c.hash)"
                    >
                      <el-icon class="git-commit-arrow">
                        <ArrowRight />
                      </el-icon>
                      <div class="git-commit-body">
                        <div class="git-commit-subject">
                          {{ c.subject }}
                        </div>
                        <div class="git-commit-meta">
                          <!-- hash 本身就是复制按钮：点击只复制，必须 stop，否则会连带切换展开态 -->
                          <button
                            type="button"
                            class="git-commit-hash mono"
                            :class="{ 'is-copied': copiedHash === c.hash }"
                            :title="`复制提交编号 ${c.hash}`"
                            @click.stop="copyHash(c.hash)"
                          >
                            {{ copiedHash === c.hash ? '已复制' : c.hash }}
                          </button>
                          <span>{{ c.author }} · {{ relativeTime(c.time) }}</span>
                          <span class="git-commit-time tnum">{{ formatDateTime(c.time) }}</span>
                        </div>
                      </div>
                    </div>

                    <div
                      v-if="isCommitExpanded(`r:${b.name}`, c.hash)"
                      class="git-commit-files"
                    >
                      <div
                        v-if="commitFilesLoading(c.hash)"
                        class="git-hint"
                      >
                        正在加载文件列表…
                      </div>
                      <div
                        v-else-if="commitFilesError(c.hash) !== ''"
                        class="git-hint is-error"
                      >
                        {{ commitFilesError(c.hash) }}
                        <el-button
                          link
                          class="git-more"
                          @click.stop="loadCommitFiles(c.hash)"
                        >
                          重试
                        </el-button>
                      </div>
                      <div
                        v-else-if="commitFilesOf(c.hash).length === 0"
                        class="git-hint"
                      >
                        无文件变更
                      </div>
                      <template v-else>
                        <div
                          v-for="f in commitFilesOf(c.hash)"
                          :key="`${f.status}:${f.file}`"
                          class="git-commit-file"
                        >
                          <span
                            class="git-commit-file-status mono"
                            :class="fileStatusClass(f.status)"
                          >{{ f.status }}</span>
                          <span
                            class="git-commit-file-path mono"
                            :title="f.file"
                          >{{ f.file }}</span>
                        </div>
                      </template>
                    </div>
                  </div>
                </template>
                <div
                  v-if="commitsLoading(`r:${b.name}`) && commitsOf(`r:${b.name}`).length === 0"
                  class="git-hint"
                >
                  正在加载提交…
                </div>
                <div
                  v-else-if="commitsError(`r:${b.name}`) !== ''"
                  class="git-hint is-error"
                >
                  {{ commitsError(`r:${b.name}`) }}
                </div>
                <div
                  v-else-if="commitsLoaded(`r:${b.name}`) && commitsOf(`r:${b.name}`).length === 0"
                  class="git-hint"
                >
                  暂无提交
                </div>
                <el-button
                  v-if="commitsHasMore(`r:${b.name}`)"
                  link
                  class="git-more"
                  :loading="commitsLoading(`r:${b.name}`)"
                  @click.stop="loadCommits(`r:${b.name}`, b.name, true)"
                >
                  {{ commitsLoading(`r:${b.name}`) ? '加载中…' : '加载更多提交' }}
                </el-button>
                <div
                  v-else-if="commitsOf(`r:${b.name}`).length > 0"
                  class="git-hint"
                >
                  已全部加载（共 {{ commitsOf(`r:${b.name}`).length }} 条）
                </div>
              </div>
            </div>
          </div>
        </section>
      </div>
    </template>

    <template #footer>
      <el-button @click="emit('close')">
        关闭
      </el-button>
    </template>

    <!--
      删除确认：受控二级弹窗（不是 ElMessageBox）。
      失败时保持打开、只留下失败项，用户可以原地重试 —— 这是与确认框方案的关键差别。
    -->
    <el-dialog
      :model-value="deleteConfirm !== null"
      :title="deleteTitle"
      width="520px"
      append-to-body
      :close-on-click-modal="false"
      @update:model-value="cancelDelete"
    >
      <template v-if="deleteConfirm">
        <p class="git-delete-target">
          <!-- 失败重试阶段：不能再问「确定要删除吗」—— 用户已经确认过了，那会读成自相矛盾 -->
          <template v-if="deleteFailures.length > 0">
            <template v-if="deleteConfirm.items.length === 1">
              <strong class="mono">{{ deleteConfirm.items[0] }}</strong> 删除失败。
            </template>
            <template v-else>
              以下 <strong>{{ deleteConfirm.items.length }}</strong> 个分支删除失败。
            </template>
          </template>
          <template v-else-if="deleteConfirm.items.length === 1">
            确定要删除 <strong class="mono">{{ deleteConfirm.items[0] }}</strong> 吗？
          </template>
          <template v-else>
            确定要删除以下 <strong>{{ deleteConfirm.items.length }}</strong> 个分支吗？
          </template>
        </p>

        <div
          v-if="deleteConfirm.items.length > 1"
          class="git-delete-list"
        >
          <div
            v-for="name in deleteConfirm.items"
            :key="name"
            class="git-delete-item mono"
            :title="name"
          >
            {{ name }}
          </div>
        </div>

        <p class="git-delete-note">
          {{ deleteNote }}
        </p>

        <p
          v-if="deleteConfirm.scope === 'local' && syncDeleteCount > 0"
          class="git-delete-note is-warn"
        >
          其中 {{ syncDeleteCount }} 个分支有远端同名分支，可点「同步删除」一并删掉远端 ——
          远端删除不可撤销，团队成员都会同步消失；远端删除失败时不会删本地，避免「本地没了、远端还在」。
        </p>

        <el-alert
          v-if="deleteError !== ''"
          class="git-alert"
          type="error"
          show-icon
          :title="deleteError"
        />

        <!-- 失败明细：带原因的逐条列表 -->
        <div
          v-if="deleteFailures.length > 0"
          class="git-delete-failures"
        >
          <div class="git-delete-failures-title">
            以下 {{ deleteFailures.length }} 个删除失败，可修正后重试：
          </div>
          <div
            v-for="f in deleteFailures"
            :key="f.name"
            class="git-delete-failure"
          >
            <span class="git-delete-failure-name mono">{{ f.name }}</span>
            <span class="git-delete-failure-reason">{{ f.error }}</span>
          </div>
        </div>
      </template>

      <template #footer>
        <el-button
          :disabled="deleting"
          @click="cancelDelete"
        >
          {{ deleteFailures.length > 0 ? '关闭' : '取消' }}
        </el-button>
        <!--
          同步删除：只在删除本地、且选中项里有分支带追踪远端时出现。
          单独一个按钮而不是复选框 —— 它的后果比「只删本地」重得多，必须是一次明确的选择。
        -->
        <el-button
          v-if="deleteConfirm?.scope === 'local' && syncDeleteCount > 0"
          type="danger"
          plain
          :loading="deleting"
          :disabled="deleting"
          :title="'先删远端同名分支，再强制删本地；远端删除不可撤销'"
          @click="confirmDelete(true)"
        >
          同步删除({{ syncDeleteCount }})
        </el-button>
        <el-button
          type="danger"
          :loading="deleting"
          :disabled="deleting || deleteConfirm === null || deleteConfirm.items.length === 0"
          @click="confirmDelete(false)"
        >
          {{ deleteFailures.length > 0 ? '重试' : '删除' }}({{ deleteConfirm?.items.length ?? 0 }})
        </el-button>
      </template>
    </el-dialog>

    <!-- 撤销文件改动：勾选式二级弹窗 -->
    <el-dialog
      v-model="restoreVisible"
      title="撤销文件改动"
      width="620px"
      append-to-body
      :close-on-click-modal="false"
    >
      <p class="git-restore-hint">
        勾选要撤销的文件，将恢复到最近一次提交；未跟踪文件不受影响。
      </p>
      <el-alert
        v-if="restoreError !== ''"
        class="git-alert"
        type="error"
        show-icon
        :title="restoreError"
      />
      <div class="git-restore-list">
        <div class="git-restore-all">
          <el-checkbox
            :model-value="restoreAllChecked"
            @update:model-value="(v: boolean | string | number) => toggleRestoreAll(!!v)"
          >
            全选
          </el-checkbox>
        </div>
        <!-- 整行可点，但勾选框自身要 stop，避免与外层点击叠加成两次切换 -->
        <div
          v-for="c in changedFiles"
          :key="c.file"
          class="git-restore-item"
          @click="toggleRestoreFile(c.file, !restoreSelected[c.file])"
        >
          <el-checkbox
            :model-value="!!restoreSelected[c.file]"
            @click.stop
            @update:model-value="(v: boolean | string | number) => toggleRestoreFile(c.file, !!v)"
          />
          <span class="git-restore-status">{{ statusChar(c.status) }}</span>
          <span
            class="git-restore-file mono"
            :title="c.file"
          >
            {{ c.file }}
          </span>
          <span class="git-restore-time tnum">{{ c.mtime ? relativeTime(c.mtime) : '—' }}</span>
        </div>
      </div>
      <template #footer>
        <el-button
          :disabled="restoring"
          @click="restoreVisible = false"
        >
          取消
        </el-button>
        <el-button
          type="primary"
          :loading="restoring"
          :disabled="restoring || selectedRestoreCount === 0"
          @click="confirmRestore"
        >
          撤销({{ selectedRestoreCount }})
        </el-button>
      </template>
    </el-dialog>
  </el-dialog>
</template>

<style scoped>
/* ── 头部 ─────────────────────────────────────── */
/* 左右两段：左 = 仓库名 / 当前分支 / remote；右 = 「用外部应用打开」按钮组（位置 A，规划 11 §6） */
.git-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  min-width: 0;
  /* el-dialog 的关闭按钮绝对定位在右上角，动作组要避让 */
  padding-right: 28px;
}

.git-head-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.git-head-actions {
  flex: none;
}

.git-head-main {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.git-title {
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.git-chip {
  padding: 1px 8px;
  border: 0.5px solid var(--dsw-border-l4);
  border-radius: var(--dsw-radius-pill);
  color: var(--dsw-label-tertiary);
  font-size: 11px;
}

.git-remote {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-accent);
  text-decoration: none;
}

.git-remote.is-plain {
  color: var(--dsw-label-caption);
}

.git-remote:hover {
  text-decoration: underline;
}

/* ── 状态卡 ───────────────────────────────────── */
.git-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border: 0.5px solid var(--dsw-border-l2);
  border-radius: var(--dsw-radius-lg);
}

.git-status-left,
.git-status-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}

.git-status-right {
  margin-left: auto;
}

.git-status-branch {
  font-size: 13px;
  font-weight: 500;
  color: var(--dsw-label-primary);
}

.git-upstream {
  color: var(--dsw-label-caption);
}

.git-alert {
  margin-top: 8px;
}

/* ── 两列分支 ─────────────────────────────────── */
.git-columns {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  margin-top: 12px;
}

.git-col {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.git-col-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.git-col-title {
  font-size: 13px;
  font-weight: 600;
}

.git-count {
  padding: 1px 7px;
  border-radius: var(--dsw-radius-pill);
  background: var(--dsw-neutral-60);
  color: var(--dsw-label-secondary);
  font-size: 11px;
}

.git-refresh {
  width: 22px;
  height: 22px;
  padding: 0;
  color: var(--dsw-label-caption);
}

.git-col-tools {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}

.git-batch-del {
  color: var(--dsw-danger);
  font-size: 12px;
}

/* 分支列表：固定高度内滚动，避免长列表把弹窗撑到屏幕外 */
.git-list {
  display: flex;
  flex-direction: column;
  min-height: 260px;
  max-height: 380px;
  overflow-y: auto;
  padding: 4px;
  border: 0.5px solid var(--dsw-border-l2);
  border-radius: var(--dsw-radius-md);
}

.git-branch-block {
  display: flex;
  flex-direction: column;
}

/*
 * 分支行：网格两行布局，位置全部显式指定。
 *
 * 为什么用 grid 而不是 flex-wrap：flex 的换行顺序由元素顺序和宽度隐式决定，
 * 箭头排在 100% 宽的名字与按钮行之后，会被挤到第三行 — 实测把行高撑到 147px。
 * 网格把「哪一格放什么」写死，行高就只随名字的行数变化。
 *
 * 第一行：勾选 | ✓ | 名字 | 时间 | 箭头
 * 第二行：按钮组（缩进到与名字左边缘对齐）
 *
 * 为什么拆两行：名字与四个按钮同处一行时，长分支名只能分到 153px
 * （实测一个 490px 的名字被截成三分之一），而分支名恰恰是要辨认的核心信息。
 */
.git-branch {
  display: grid;
  grid-template-columns: 18px 14px minmax(0, 1fr) auto auto;
  align-items: center;
  /* 行间距 4px：名字折行后与下方按钮之间不至于贴太紧 */
  gap: 4px 6px;
  padding: 5px 6px;
  border-radius: var(--dsw-radius-sm);
  cursor: pointer;
}

/* 显式指定每格的列，避免 auto-placement 把元素放到意外位置 */
.git-branch > .git-pick { grid-column: 1; }
.git-branch > .git-check { grid-column: 2; }
.git-branch > .git-name { grid-column: 3; }
.git-branch > .git-time { grid-column: 4; }
.git-branch > .git-arrow { grid-column: 5; }
/* 按钮组横跨整行，落在第二行 */
.git-branch > .git-row-ops {
  grid-column: 1 / -1;
  grid-row: 2;
}

.git-branch:hover {
  background: var(--dsw-interactive-hover);
}

.git-branch.is-current .git-name {
  color: var(--dsw-accent-strong);
  font-weight: 500;
}

.git-branch.is-open {
  background: var(--dsw-interactive-hover);
}

.git-pick {
  display: inline-flex;
  flex: none;
  width: 18px;
  justify-content: center;
}

.git-check {
  flex: none;
  width: 14px;
  color: var(--dsw-success);
  font-size: 13px;
}

/**
 * 分支名：独占一行并完整折行，不再用省略号截断。
 *
 * - `flex-basis: 100%` 把它顶到单独一行（前面的勾选框与 ✓ 仍在上一行左侧）；
 * - `word-break: break-all` 是必需的：分支名常见 `feature/xxx-yyy` 这类无空格长串，
 *   默认换行规则找不到断点，会整段溢出。
 */
.git-name {
  min-width: 0;
  white-space: normal;
  word-break: break-all;
  line-height: 1.35;
  font-size: 12px;
}

/* 名字列吃掉剩余宽度（minmax(0,1fr)），时间与箭头各自成列，天然贴右 */
.git-time {
  color: var(--dsw-label-caption);
  font-size: 11px;
  white-space: nowrap;
}

/*
 * 操作按钮：位于第二行，缩进到与名字左边缘对齐。
 *
 * 缩进值 = 勾选框列 18 + gap 6 + ✓ 列 14 + gap 6 = 44px
 * （行 padding-left 6 由网格自身承担，故不再计入）。
 * 改上面前三列的宽度时必须同步这里，否则按钮会错位。
 */
.git-row-ops {
  display: flex;
  align-items: center;
  gap: 2px;
  margin-left: 44px;
}

.git-op {
  height: 22px;
  padding: 0 6px;
  color: var(--dsw-label-tertiary);
  font-size: 11px;
}

.git-op:hover:not(.is-disabled) {
  color: var(--dsw-label-primary);
  background: var(--dsw-interactive-active);
}

.git-op.is-danger:hover:not(.is-disabled) {
  color: var(--dsw-danger);
}

.git-arrow {
  flex: none;
  color: var(--dsw-label-caption);
  font-size: 12px;
  transition: transform 0.15s ease;
}

.git-arrow.is-open {
  transform: rotate(90deg);
}

/* ── 提交记录 ─────────────────────────────────── */
.git-commits {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 2px 0 6px 24px;
  padding-left: 10px;
  border-left: 0.5px solid var(--dsw-border-l3);
}

/* 提交行：整行可点（展开文件列表），箭头与分支行的旋转口径一致 */
.git-commit-head {
  display: flex;
  align-items: flex-start;
  gap: 4px;
  padding: 3px 4px;
  border-radius: var(--dsw-radius-sm);
  cursor: pointer;
}

.git-commit-head:hover {
  background: var(--dsw-interactive-hover);
}

.git-commit-head.is-open {
  background: var(--dsw-interactive-hover);
}

.git-commit-arrow {
  flex: none;
  margin-top: 2px;
  color: var(--dsw-label-caption);
  font-size: 10px;
  transition: transform 0.15s ease;
}

.git-commit-head.is-open .git-commit-arrow {
  transform: rotate(90deg);
}

.git-commit-body {
  flex: 1;
  min-width: 0;
}

.git-commit-subject {
  font-size: 12px;
  color: var(--dsw-label-secondary);
  word-break: break-word;
}

.git-commit-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 2px;
  color: var(--dsw-label-caption);
  font-size: 11px;
}

/* hash 同时是复制按钮：平时是低调的等宽徽章，悬浮才显出可点的样子 */
.git-commit-hash {
  padding: 0 5px;
  border: 0.5px solid var(--dsw-border-l3);
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-label-tertiary);
  font-size: 10px;
  cursor: pointer;
  transition: color 0.15s ease, border-color 0.15s ease;
}

.git-commit-hash:hover {
  border-color: var(--dsw-accent);
  color: var(--dsw-accent);
}

.git-commit-hash.is-copied {
  border-color: var(--dsw-success);
  color: var(--dsw-success);
}

.git-commit-time {
  margin-left: 6px;
}

/* 文件变更列表：与提交行同一条缩进线，靠左侧竖线表达层级 */
.git-commit-files {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 2px 0 4px 18px;
  padding-left: 8px;
  border-left: 0.5px solid var(--dsw-border-l3);
}

.git-commit-file {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}

.git-commit-file-status {
  flex: none;
  width: 12px;
  text-align: center;
  font-size: 10px;
  font-weight: 600;
}

.git-commit-file-status.is-added {
  color: var(--dsw-success);
}

.git-commit-file-status.is-modified {
  color: var(--dsw-accent);
}

.git-commit-file-status.is-deleted {
  color: var(--dsw-danger);
}

.git-commit-file-status.is-other {
  color: var(--dsw-label-caption);
}

.git-commit-file-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-label-tertiary);
  font-size: 11px;
}

.git-hint {
  color: var(--dsw-label-caption);
  font-size: 11px;
}

.git-hint.is-error {
  color: var(--dsw-danger);
}

.git-more {
  align-self: flex-start;
  font-size: 11px;
}

/* ── 删除确认对话框 ───────────────────────────── */
.git-delete-target {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
}

.git-delete-list {
  margin-top: 8px;
  max-height: 180px;
  overflow-y: auto;
  border: 0.5px solid var(--dsw-border-l2);
  border-radius: var(--dsw-radius-md);
}

.git-delete-item {
  padding: 4px 10px;
  font-size: 12px;
  color: var(--dsw-label-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.git-delete-item + .git-delete-item {
  border-top: 0.5px solid var(--dsw-border-l2);
}

.git-delete-note {
  margin: 8px 0 0;
  color: var(--dsw-label-tertiary);
  font-size: 12px;
  line-height: 1.6;
}

/* 同步删除的说明：后果比普通删除重，用警示色区分出来 */
.git-delete-note.is-warn {
  color: var(--dsw-danger);
}

/* 失败明细：名字与原因分两段，原因允许换行（git 的报错常常很长） */
.git-delete-failures {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 10px;
  padding: 8px 10px;
  border: 0.5px solid var(--dsw-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-neutral-50);
}

.git-delete-failures-title {
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-danger);
}

.git-delete-failure {
  display: flex;
  gap: 6px;
  font-size: 11px;
  line-height: 1.5;
}

.git-delete-failure-name {
  flex: none;
  color: var(--dsw-label-secondary);
}

.git-delete-failure-reason {
  min-width: 0;
  color: var(--dsw-label-tertiary);
  word-break: break-word;
}

/* ── 撤销对话框 ───────────────────────────────── */
.git-restore-hint {
  margin: 0 0 8px;
  color: var(--dsw-label-tertiary);
  font-size: 12px;
}

.git-restore-list {
  display: flex;
  flex-direction: column;
  max-height: 320px;
  overflow-y: auto;
  border: 0.5px solid var(--dsw-border-l2);
  border-radius: var(--dsw-radius-md);
}

.git-restore-all {
  padding: 6px 10px;
  border-bottom: 0.5px solid var(--dsw-border-l2);
  background: var(--dsw-neutral-50);
}

.git-restore-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 10px;
  cursor: pointer;
}

.git-restore-item:hover {
  background: var(--dsw-interactive-hover);
}

.git-restore-status {
  flex: none;
  width: 38px;
  color: var(--dsw-label-tertiary);
  font-size: 11px;
}

.git-restore-file {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
}

.git-restore-time {
  flex: none;
  color: var(--dsw-label-caption);
  font-size: 11px;
}

.git-loading {
  padding: 8px 4px;
}

@media (max-width: 900px) {
  .git-columns {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
