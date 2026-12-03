// Git 分支弹窗的接口契约（POST/GET /api/repos/:localId/*）
//
// 约定：
// - 路径一律由服务端按 localId 反查，前端不传任何目录字符串；
// - 时间统一 ISO 字符串（与 Repo.status.lastCommitAt 同口径），前端复用 utils/format 格式化；
// - 批量操作不因个别失败整体失败：data 里同时给 deleted / failed，由前端决定提示语气。

/**
 * 分支引用：name 为短名（本地）或 remote/短名（远程），updatedAt 为该分支最后提交时间。
 *
 * upstream 是本地分支的追踪远端（如 `origin/main`），无追踪时为空串；远程分支列表里恒为空串。
 * 前端据此判断某本地分支能否「同步删除」（远端存在同名分支才有意义），
 * 服务端同步删除时也用它定位要删的远端分支。
 */
export type GitBranchRef = {
  name: string;
  updatedAt: string;
  upstream: string;
};

/** GET /api/repos/:localId/branches、POST /api/repos/:localId/fetch */
export type GitBranchesData = {
  /** 当前分支；detached HEAD 时为空串 */
  current: string;
  /** origin 优先，取不到则第一条 remote */
  remoteUrl: string;
  /**
   * 仓库路径的家目录缩写形式（如 `~/code/gitventory`），供「复制相对路径」直接使用。
   *
   * 由**服务端**用 homedir() 算好再下发：家目录属于本机环境信息，没必要交给前端再拼一次，
   * 前端也因此不需要知道 `~` 展开规则。
   */
  relPath: string;
  local: GitBranchRef[];
  remote: GitBranchRef[];
  /** 降级说明：如 fetch 失败（无 remote / 网络不通）但本地引用仍可用 */
  warning?: string;
};

export type GitCommit = {
  /** 短 hash（git log %h）：提交详情下钻的唯一句柄，同时供前端「复制提交编号」 */
  hash: string;
  author: string;
  time: string;
  subject: string;
};

/** GET /api/repos/:localId/commits */
export type GitCommitsData = {
  ref: string;
  skip: number;
  commits: GitCommit[];
  hasMore: boolean;
};

/**
 * 单条提交里的一处文件变更。
 * status 为 `git diff-tree --name-status` 的首字母：A 新增 / M 修改 / D 删除 / T 类型变更。
 */
export type GitCommitFile = {
  status: string;
  file: string;
};

/** GET /api/repos/:localId/commits/:hash/files */
export type GitCommitFilesData = {
  hash: string;
  files: GitCommitFile[];
};

/** 工作区单条改动；status 为 porcelain 两位状态码去空格后的短码（M/A/D/R/?? 除外） */
export type GitChange = {
  file: string;
  status: string;
  /** 文件 mtime；stat 失败时为 null */
  mtime: string | null;
};

/** GET /api/repos/:localId/status */
export type GitStatusData = {
  current: string;
  hasChanges: boolean;
  changedCount: number;
  untrackedCount: number;
  changes: GitChange[];
  ahead: number;
  behind: number;
  /** 上游分支全名，如 origin/main；无上游为空串 */
  upstream: string;
};

/** 批量删除结果：deleted 与 failed 互补，total = 两者之和 */
export type GitBatchData = {
  deleted: string[];
  failed: { name: string; error: string }[];
  total: number;
  /**
   * 仅同步删除会带：这些分支成功删掉了本地，但远端**没有动**，
   * 值为原因 —— `missing`（远端本来就没有同名分支）/ `skipped`（本地分支没有追踪远端）。
   */
  remoteSkipped?: Record<string, 'missing' | 'skipped'>;
};

/**
 * 同步删除（POST /api/repos/:localId/branches/delete-sync）的单项结果。
 *
 * 与普通批量删除的区别：一个分支可能在「远端」和「本地」两侧各有状态，
 * 必须分别如实上报 —— 尤其是「远端删掉了、本地没删」这种不一致的中间态，
 * 只给一个布尔值会让人以为完全失败或完全成功。
 */
export type GitSyncDeleteResult = {
  /** 本地分支名 */
  name: string;
  ok: boolean;
  /** 远端分支是否被删除（无追踪 / 远端本就不存在时为 false） */
  remoteDeleted: boolean;
  /** 本地分支是否被删除 */
  localDeleted: boolean;
  /** 远端本就没有同名分支，跳过远端删除（不算失败） */
  remoteSkipped?: boolean;
  error?: string;
};

/** 单个写操作的执行结果（附带 git 的原始输出，供前端可选展示） */
export type GitOpData = {
  /** 供前端做「切到哪个分支了」这类回显 */
  branch?: string;
  remoteRef?: string;
  restored?: number;
  output?: string;
};

export const GIT_COMMIT_PAGE_SIZE = 30;
/** 单页上限兜底，避免一次拉爆 git log */
export const GIT_COMMIT_MAX_LIMIT = 200;
