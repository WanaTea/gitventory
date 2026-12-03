import { config } from '../config/index.ts';
import { execGit, execGitResult, type GitRunResult } from '../utils/exec-git.ts';

/**
 * git 命令层：只做「拼参数 + 执行」，不做解析、不做校验、不做聚合。
 * 解析 → git/git-parse.ts 的纯函数；编排与入参校验 → services/git-ops.service.ts。
 *
 * 字段分隔符统一用 ASCII Unit Separator（0x1F）而不是 `|`：
 * ref 名与 commit subject 都允许出现 `|`，用 `|` 分隔会被内容污染。
 *
 * ⚠️ 两个转义口径不能混：
 * - `git log --format` 属于 pretty-format，认识 `%x1f` 转义；
 * - `git for-each-ref --format` 不认识 `%xNN`，必须直接把 0x1F 字节写进参数
 *   （参数走 execFile 数组，无 shell，控制字符不会被再解释）。
 */
const FS_PRETTY = '%x1f';
const FS_CHAR = '\u001f';

// ---- 只读命令（进扫描流水线，失败即抛错）----

/** git status --porcelain=v2 --branch（分支/dirty/ahead/behind 的唯一来源） */
export function gitStatus(cwd: string): Promise<string> {
  return execGit(['status', '--porcelain=v2', '--branch'], { cwd, timeoutMs: config.gitTimeoutMs });
}

/** git for-each-ref：本地分支 + 最后提交时间 + upstream 跟踪状态 */
export function gitBranchRefs(cwd: string): Promise<string> {
  return execGit(
    ['for-each-ref', '--format=%(refname:short)|%(committerdate:iso8601-strict)|%(upstream:track)', 'refs/heads'],
    { cwd, timeoutMs: config.gitTimeoutMs },
  );
}

/** git rev-list：本地独有提交数（N2「从未 push」判定依据） */
export function gitLocalOnlyCommits(cwd: string): Promise<string> {
  return execGit(['rev-list', '--count', '--branches', '--not', '--remotes'], {
    cwd,
    timeoutMs: config.gitTimeoutMs,
  });
}

/** git remote -v */
export function gitRemotes(cwd: string): Promise<string> {
  return execGit(['remote', '-v'], { cwd, timeoutMs: config.gitTimeoutMs });
}

// ---- 分支弹窗：只读命令 ----

/** git branch --show-current；detached HEAD 时输出为空 */
export function gitCurrentBranch(cwd: string): Promise<GitRunResult> {
  return execGitResult(['branch', '--show-current'], { cwd, timeoutMs: config.gitTimeoutMs });
}

/**
 * 本地分支 + 最后提交时间 + 追踪远端，按提交时间倒序。
 *
 * 多取一列 `%(upstream:short)`：它读的是**分支的追踪配置**，而不是远端现存引用，
 * 所以远端分支已被别人删掉时仍能取到值 —— 「同步删除」正是靠这一点才知道该去删哪个远端分支。
 * （改用 `rev-parse @{upstream}` 会在远端 ref 消失后报 unknown revision，不可靠。）
 */
export function gitLocalBranches(cwd: string): Promise<GitRunResult> {
  return execGitResult(
    [
      'for-each-ref',
      '--sort=-committerdate',
      `--format=%(refname:short)${FS_CHAR}%(committerdate:iso8601-strict)${FS_CHAR}%(upstream:short)`,
      'refs/heads',
    ],
    { cwd, timeoutMs: config.gitTimeoutMs },
  );
}

/** 远程分支 + 最后提交时间，按提交时间倒序（远程分支没有 upstream 概念，固定给空串） */
export function gitRemoteBranches(cwd: string): Promise<GitRunResult> {
  return execGitResult(
    ['for-each-ref', '--sort=-committerdate', branchFormat(), 'refs/remotes'],
    { cwd, timeoutMs: config.gitTimeoutMs },
  );
}

/** branchFormat 名在前、时间在后；时间字段（ISO）不含分隔符，故取第一个分隔符切开即可 */
function branchFormat(): string {
  return `--format=%(refname:short)${FS_CHAR}%(committerdate:iso8601-strict)`;
}

/**
 * 远端是否真的存在某个分支（`git ls-remote --heads <remote> <name>`），输出为空即不存在。
 *
 * 为什么不用 `push --delete` 的报错来判定：那要等真正执行才知道，
 * 而且「远端本就没有」和「没权限 / 网络不通」会混成同一个失败，无法区分该跳过还是该报错。
 */
export function gitLsRemoteHeads(cwd: string, remote: string, name: string): Promise<GitRunResult> {
  return execGitResult(['ls-remote', '--heads', remote, name], {
    cwd,
    timeoutMs: config.gitTimeoutMs,
  });
}

/**
 * 分页读某 ref 的提交；多取 1 条用于判断 hasMore，
 * 避免为了「还有没有下一页」再跑一次 rev-list 计数。
 *
 * hash 放最前（%h 短 hash）：它是「展开提交看文件变更」与「复制提交编号」的唯一句柄。
 * 列序必须是 hash / 时间 / 作者 / subject —— subject 允许含分隔符，所以它必须排最后。
 */
export function gitBranchLog(cwd: string, ref: string, skip: number, limit: number): Promise<GitRunResult> {
  return execGitResult(
    [
      'log',
      `--skip=${skip}`,
      '-n',
      String(limit + 1),
      `--format=%h${FS_PRETTY}%cI${FS_PRETTY}%an${FS_PRETTY}%s`,
      ref,
    ],
    { cwd, timeoutMs: config.gitTimeoutMs },
  );
}

/**
 * 单条提交改动了哪些文件（展开提交行时按需调用）。
 *
 * - `--name-status -z`：状态与路径以 NUL 分隔，中文与空格文件名不会被 git 加引号；
 * - `--root`：初始提交（没有父提交）也能给出文件列表，否则首条提交永远是空的；
 * - `-m --first-parent`：merge 提交只取主线一侧的变更，不展开被合并分支的文件。
 *
 * 注意 merge 提交会因此**多出若干重复分组**，解析层按文件去重。
 */
export function gitCommitFiles(cwd: string, hash: string): Promise<GitRunResult> {
  return execGitResult(
    ['diff-tree', '--no-commit-id', '--name-status', '-r', '--root', '-m', '--first-parent', '-z', hash],
    { cwd, timeoutMs: config.gitTimeoutMs },
  );
}

/** 工作区改动（-z 模式：文件名含空格/中文时 git 会加引号，-z 不会） */
export function gitStatusPorcelainZ(cwd: string): Promise<GitRunResult> {
  return execGitResult(['status', '--porcelain', '-z'], { cwd, timeoutMs: config.gitTimeoutMs });
}

/** 上游分支全名，如 origin/main；无上游时 git 报错（由调用方视为「无上游」） */
export function gitUpstreamRef(cwd: string): Promise<GitRunResult> {
  return execGitResult(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], {
    cwd,
    timeoutMs: config.gitTimeoutMs,
  });
}

/** ahead/behind：left=仅上游有(behind)，right=仅本地有(ahead) */
export function gitAheadBehind(cwd: string, upstream: string, current: string): Promise<GitRunResult> {
  return execGitResult(['rev-list', '--left-right', '--count', `${upstream}...${current}`], {
    cwd,
    timeoutMs: config.gitTimeoutMs,
  });
}

// ---- 写操作（一律走 execGitResult，保留 stderr 供错误提示）----

/** 切换本地分支（标准切换，不做强制） */
export function gitCheckout(cwd: string, branch: string): Promise<GitRunResult> {
  return execGitResult(['checkout', branch], { cwd, timeoutMs: config.gitWriteTimeoutMs });
}

/** 从远程分支签出到本地新分支 */
export function gitCheckoutNewFromRemote(
  cwd: string,
  localName: string,
  remoteRef: string,
): Promise<GitRunResult> {
  return execGitResult(['checkout', '-b', localName, remoteRef], {
    cwd,
    timeoutMs: config.gitWriteTimeoutMs,
  });
}

/** 拉取远程分支引用并清理已删除的远端分支（--prune） */
export function gitFetchPrune(cwd: string): Promise<GitRunResult> {
  return execGitResult(['fetch', '--prune'], { cwd, timeoutMs: config.gitWriteTimeoutMs });
}

/** 拉取当前分支（--rebase，冲突时不强制） */
export function gitPullRebase(cwd: string): Promise<GitRunResult> {
  return execGitResult(['pull', '--rebase'], { cwd, timeoutMs: config.gitWriteTimeoutMs });
}

/** 推送当前分支 */
export function gitPushCurrent(cwd: string): Promise<GitRunResult> {
  return execGitResult(['push'], { cwd, timeoutMs: config.gitWriteTimeoutMs });
}

/** 推送指定分支到 origin 并建立上游（无上游则创建远程分支） */
export function gitPushSetUpstream(cwd: string, branch: string): Promise<GitRunResult> {
  return execGitResult(['push', '-u', 'origin', branch], { cwd, timeoutMs: config.gitWriteTimeoutMs });
}

/**
 * 删除本地分支：用 -D 强制删除，不做「是否已合并」检查。
 *
 * 为什么不是 -d：用户的意图是「清掉这个分支」而不是「试试看能不能删」，
 * 而 -d 会把未合并的分支挡在门外（报 `not fully merged`），用户只能去终端手工删。
 * 代价是未合并的提交会从分支引用上丢失 —— 但 reflog 默认保留 30 天，
 * `git branch <name> <hash>` 可以找回，所以不是不可逆的。
 * 界面上必须在确认框里把这件事讲清楚，否则就是静默破坏。
 */
export function gitDeleteBranch(cwd: string, branch: string): Promise<GitRunResult> {
  return execGitResult(['branch', '-D', branch], { cwd, timeoutMs: config.gitWriteTimeoutMs });
}

/** 删除远程分支：git push <remote> --delete <name> */
export function gitDeleteRemoteBranch(cwd: string, remote: string, name: string): Promise<GitRunResult> {
  return execGitResult(['push', remote, '--delete', name], { cwd, timeoutMs: config.gitWriteTimeoutMs });
}

/** 清理已被远程删除的本地追踪引用（尽力而为，失败不影响主结果） */
export function gitDeleteRemoteTrackingRef(cwd: string, remoteRef: string): Promise<GitRunResult> {
  return execGitResult(['branch', '-dr', remoteRef], { cwd, timeoutMs: config.gitWriteTimeoutMs });
}

/** 撤销已跟踪文件的改动到最近一次提交（不动未跟踪文件） */
export function gitRestoreFiles(cwd: string, files: readonly string[]): Promise<GitRunResult> {
  return execGitResult(['restore', '--', ...files], { cwd, timeoutMs: config.gitWriteTimeoutMs });
}
