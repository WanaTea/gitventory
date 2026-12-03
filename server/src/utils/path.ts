import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';

/**
 * 展开 `~` / `~/x` / `~\x` 为绝对路径。
 *
 * 扫描根有两个来源——环境变量与界面输入——两处都允许用户写 `~`，故收在这一份实现里。
 * `~\` 是 Windows 上同一个意图的写法：只认 `~/` 会让它原样透传成非法路径。
 */
export function expandHome(target: string): string {
  if (target === '~') return homedir();
  if (target.startsWith('~/') || target.startsWith('~\\')) return join(homedir(), target.slice(2));
  return target;
}

/**
 * `expandHome` 的逆操作：绝对路径 → 家目录缩写的 `~/...`。
 *
 * 不在家目录下（或看起来只是前缀相同的兄弟目录，如 `/Users/x` 与 `/Users/xx`）时原样返回，
 * 避免把 `/Users/xx/code` 缩成 `~/x/code` 这种既错又难察觉的结果。
 *
 * 用 `relative()` 而不是直接比字符串前缀，是为了兼容分隔符混写：
 * Windows 上 homedir() 给 `C:\Users\me`，而扫描出来的仓库路径可能是 `C:/Users/me/code/x`，
 * 纯字符串比较会因为 `\` 与 `/` 不同而静默失配，退化成绝对路径（功能「看起来能用」但没缩）。
 * `relative()` 会按平台规则归一化分隔符，两种写法都能正确判定。
 */
export function abbreviateHome(target: string): string {
  const home = homedir();
  if (home === '' || !isAbsolute(target)) return target;
  if (target === home) return '~';
  const rel = relative(home, target);
  // rel 以 `..` 开头 => 不在 home 之下；为空串 => 就是 home 本身（上面已处理）
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return target;
  }
  // 输出统一用 `~` + 平台分隔符：Windows 上是 `~\code\x`，与 expandHome 接受的两种写法都兼容
  return `~${sep}${rel}`;
}

/**
 * 是否是绝对路径（`~` 开头视为绝对）。
 * 用于挡掉界面输入的相对路径：相对路径会被解析成「服务进程的工作目录」，
 * 结果取决于服务从哪里启动 —— 这种不确定性不该让用户去猜。
 */
export function isAbsolutePath(target: string): boolean {
  return isAbsolute(expandHome(target));
}
