#!/usr/bin/env node
/**
 * 生成界面截图用的演示环境。
 *
 * 存在的理由：CONTRIBUTING 要求「改 UI 请附截图，且只能用演示数据」。但那套演示数据
 * 以前是**手搭**的 —— 临时目录里手工造几个仓库、造状态，截完就删，没有留下脚本。
 * 复现不了的实际后果是：下次改 UI 时最省事的做法变成截自己的真实仓库，而截图里一旦
 * 出现真实路径、真实仓库名或公司 remote 地址，等于把目录结构公开了。
 * 这里把那份环境固化成一条可重复执行的命令。
 *
 * 用法：
 *   npm run demo           生成到 <仓库根>/gitventory-demo（本地体验用，路径含你的用户名）
 *   npm run demo -- --tmp  生成到系统临时目录（**截图必须用这份**）
 *
 * 为什么截图不能用仓库根那份：画面上会印出扫描范围的绝对路径，而它在仓库根时形如
 * `/Users/<你的用户名>/Documents/...` —— 真实用户名和目录结构当场公开。
 * `--tmp` 那份走 `/tmp/gitventory-demo`，不含用户名。
 *
 * 该目录（仓库根那份）已在 .gitignore 里忽略 —— 每个假仓库都有自己的 .git，
 * 提交进去会变成嵌套仓库。
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const useTmp = process.argv.includes('--tmp');
/**
 * 截图用的那份固定放 `/tmp`（短、中性，也正是旧截图里的路径）。
 *
 * 不用 `os.tmpdir()`：macOS 上它返回 `/var/folders/<随机串>/T`，又长又难念，
 * 而且那串随机值每次生成都不同，截图之间对不上。
 * Windows 没有 `/tmp`，退回 `%TEMP%` —— 它在 `C:\Users\<用户名>\AppData\` 下**仍含用户名**，
 * 所以 Windows 上截图请改用中性盘符路径（如 `C:\gitventory-demo`）。
 */
const tmpDemoRoot = process.platform === 'win32' ? join(tmpdir(), 'gitventory-demo') : '/tmp/gitventory-demo';
const demoRoot = useTmp ? tmpDemoRoot : join(projectRoot, 'gitventory-demo');

/** 用假身份提交：演示数据不该把本机 git 配置里的真实姓名 / 邮箱带进来 */
const IDENTITY = ['-c', 'user.name=Demo', '-c', 'user.email=demo@example.com'];

/**
 * 要让「久未动」稳定成立，就不能写死一个日期 —— 那会随日历翻页失效。
 * 取「当前时间往前 120 天」，恒大于默认阈值（GITVENTORY_STALE_DAYS，默认 90 天）。
 */
const STALE_COMMIT_DATE = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000).toISOString();

/**
 * 演示仓库清单。每条的字段都对应一个界面标签，改这里就能改截图里出现的状态组合。
 *
 * - `remote`   省略 = 没有任何 remote → 「未接入」N1
 * - `ahead`    本地领先的提交数 → 「未推送 N」+ N2（有 remote 但从未 push）
 * - `dirty`    改几个已跟踪文件不提交 → 「脏 N」（按已跟踪文件数计，未跟踪是另一个口径）
 * - `branches` 额外分支，各带一次提交 → 给「分支管理」弹窗的截图提供内容
 * - `commitDate` 固定提交时间 → 用来制造「久未动」
 */
const REPOS = [
  {
    name: 'acme-api',
    remote: 'https://github.com/acme/acme-api.git',
    ahead: 2,
    dirty: 2,
    branches: ['feat/rate-limit', 'fix/timeout'],
  },
  { name: 'design-tokens', remote: 'https://gitlab.com/acme/design-tokens.git' },
  { name: 'mobile-app', remote: 'https://gitee.com/acme/mobile-app.git', dirty: 1 },
  { name: 'acme-web', remote: 'https://github.com/acme/acme-web.git' },
  {
    name: 'legacy-tools',
    remote: 'https://github.com/acme/legacy-tools.git',
    ahead: 2,
    commitDate: STALE_COMMIT_DATE,
  },
  { name: 'docs-site' },
];

function git(cwd, args, env = {}) {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf-8',
  });
}

/** 提交一次；给了 date 就把它同时用作作者时间与提交时间（状态里的「最后提交」看的是后者） */
function commit(cwd, message, date) {
  const env = date === undefined ? {} : { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  git(cwd, [...IDENTITY, 'commit', '-q', '-m', message], env);
}

const DIRTY_FILES = ['README.md', 'package.json'];

function createRepo(spec) {
  const dir = join(demoRoot, spec.name);
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);

  writeFileSync(join(dir, 'README.md'), `# ${spec.name}\n\nGitventory 演示仓库（假数据，仅用于界面截图）。\n`);
  writeFileSync(
    join(dir, 'package.json'),
    `${JSON.stringify({ name: spec.name, version: '0.0.0', private: true }, null, 2)}\n`,
  );
  git(dir, ['add', '-A']);
  commit(dir, 'chore: 初始化演示仓库', spec.commitDate);

  if (spec.remote !== undefined) {
    git(dir, ['remote', 'add', 'origin', spec.remote]);
    // 清单页的「未推送 N」读的是 `git status --porcelain=v2` 里的 branch.ab，而那一行
    // **只在有 upstream 时才输出**。假 remote 又拉不到任何东西，所以手工把 remote-tracking
    // ref 指到「已经推上去」的那次提交、再把 main 的上游设成它 —— 这样 ahead 才是真的。
    const base = git(dir, ['rev-parse', 'HEAD']).trim();
    git(dir, ['update-ref', 'refs/remotes/origin/main', base]);
    git(dir, ['branch', '--set-upstream-to=origin/main', 'main']);
  }

  // 额外分支放在「未推送提交」之前：它们会切换工作区，带着未提交改动切分支会被 git 拦住
  for (const branch of spec.branches ?? []) {
    git(dir, ['switch', '-q', '-c', branch]);
    writeFileSync(join(dir, `${branch.replaceAll('/', '-')}.md`), `# ${branch}\n`);
    git(dir, ['add', '-A']);
    commit(dir, `feat: ${branch}`, spec.commitDate);
    git(dir, ['switch', '-q', 'main']);
  }

  for (let i = 1; i <= (spec.ahead ?? 0); i += 1) {
    appendFileSync(join(dir, 'README.md'), `\n## 待推送的改动 ${i}\n`);
    git(dir, ['add', '-A']);
    commit(dir, `feat: 第 ${i} 项改动`, spec.commitDate);
  }

  for (let i = 0; i < (spec.dirty ?? 0); i += 1) {
    appendFileSync(join(dir, DIRTY_FILES[i]), `\n<!-- 未提交的改动 ${i + 1} -->\n`);
  }
}

rmSync(demoRoot, { recursive: true, force: true });
mkdirSync(demoRoot, { recursive: true });
for (const spec of REPOS) createRepo(spec);

console.log(`\n✓ 演示环境已生成：${demoRoot}`);
console.log(`  ${REPOS.map((spec) => spec.name).join('、')}\n`);
console.log('  界面上应看到：');
console.log('    仓库总数 6 ｜ 已接入 3（design-tokens、mobile-app、acme-web）');
console.log('    未接入 3 ｜ acme-api（N2）、legacy-tools（N2）、docs-site（N1）');
console.log('    脏仓库 2 ｜ acme-api 2 处、mobile-app 1 处');
console.log('    未推送 2 ｜ acme-api、legacy-tools');
console.log('    久未动 1 ｜ legacy-tools（提交时间取当前时间往前 120 天，恒大于 90 天阈值）\n');
if (useTmp) {
  console.log(`  这是**截图用**的那份（路径不含用户名）。起服务时把扫描范围指到它：`);
  console.log(`    GITVENTORY_SCAN_ROOTS=${demoRoot} npm start\n`);
} else {
  console.log('  这份在仓库根，路径含你的用户名 —— **不要用它截图**。截图请跑：');
  console.log('    npm run demo -- --tmp\n');
  console.log(`  本地体验时把「扫描范围」填成 ${demoRoot}\n`);
}
