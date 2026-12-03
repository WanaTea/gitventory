#!/usr/bin/env node
/**
 * 冒烟自检：真的拉起一次服务 → 断言关键不变量 → 收工。
 *
 * 存在的理由：`lint` / `typecheck` / `build` 都是**静态**检查，证明不了「装完能跑起来」。
 * 而本项目的跨平台声明（Windows 的命令探测走 PATHEXT、explorer 的退出码、临时目录路径）
 * 只有真跑一次才碰得到。
 *
 * 做法：在临时目录里用 git 造一个真仓库当扫描根，因此这条自检覆盖
 * 「启动 → 配置解析 → 扫目录 → 采集 git 状态 → 返回 JSON」整条链路。
 * 本地跑：`npm run smoke`（可用 SMOKE_PORT 换端口）。
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.SMOKE_PORT ?? 8790);
const BASE = `http://127.0.0.1:${PORT}`;
const serverPath = fileURLToPath(new URL('../server/src/index.ts', import.meta.url));
const scanRoot = mkdtempSync(join(tmpdir(), 'gitventory-smoke-'));
const expectedRootName = basename(scanRoot);

/** 造一个真仓库：git 采集链路必须被真正走一遍，否则这条自检只是「HTTP 能通」 */
function seedRepo(dir) {
  // mkdtempSync 只建了扫描根，仓库目录要自己建 —— 缺目录时 execFileSync 也报 ENOENT，
  // 看起来像「找不到 git」，很容易把人带偏
  mkdirSync(dir, { recursive: true });
  let run;
  try {
    run = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe', encoding: 'utf-8' });
    run('init', '-q', '-b', 'main');
  } catch (err) {
    throw new Error(
      `准备临时仓库失败（需要本机可用的 git）：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  writeFileSync(join(dir, 'README.md'), '# smoke\n');
  run('add', '-A');
  run('-c', 'user.name=smoke', '-c', 'user.email=smoke@example.com', 'commit', '-qm', 'init');
}

const failures = [];
let logs = '';
let server;

function check(name, ok, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail === '' ? '' : ` — ${detail}`}`);
  if (!ok) failures.push(name);
}

async function getJson(path) {
  const res = await fetch(`${BASE}${path}`);
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function postJson(path, payload) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function waitForHealth() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return (await res.json()).data;
    } catch {
      // 还没起来，继续等
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`服务在 30s 内未就绪，日志：\n${logs}`);
}

try {
  seedRepo(join(scanRoot, 'demo-repo'));
  server = spawn(process.execPath, [serverPath], {
    env: { ...process.env, PORT: String(PORT), GITVENTORY_SCAN_ROOTS: scanRoot },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (chunk) => {
    logs += chunk;
  });
  server.stderr.on('data', (chunk) => {
    logs += chunk;
  });

  const health = await waitForHealth();
  check('服务启动并响应 /api/health', true, `platform=${health.platform}`);
  check('git 可用', health.git.available === true, health.git.version ?? '未检测到 git');
  check(
    '扫描根按配置生效',
    Array.isArray(health.roots) && health.roots.some((root) => basename(root) === expectedRootName),
    health.roots.join(', '),
  );
  check(
    '打开方式已解析出目标',
    Array.isArray(health.openTargets) && health.openTargets.length > 0,
    `${health.openTargets.length} 个`,
  );
  check(
    '每个目标都带可用性原因字段',
    health.openTargets.every((item) => typeof item.available === 'boolean' && typeof item.label === 'string'),
  );

  const repos = await getJson('/api/repos');
  const items = repos.body?.data?.items ?? [];
  check('扫描到临时目录里的仓库', items.length === 1, `items=${items.length}`);
  check('采集到当前分支', items[0]?.status?.currentBranch === 'main', items[0]?.status?.currentBranch ?? '');
  check('读取到该仓库的本地路径', typeof items[0]?.absPath === 'string' && items[0].absPath !== '');

  // ---- Git 弹窗：提交列表与提交文件下钻 ----
  const localId = items[0]?.localId;
  const commits = await getJson(`/api/repos/${encodeURIComponent(localId ?? '')}/commits?ref=main&skip=0&limit=30`);
  const commitList = commits.body?.data?.commits ?? [];
  check('读取到提交记录', commitList.length >= 1, `${commitList.length} 条`);
  const firstHash = commitList[0]?.hash;
  check(
    '提交带 hash（下钻与复制的句柄）',
    typeof firstHash === 'string' && /^[0-9a-f]{4,40}$/i.test(firstHash),
    firstHash ?? '缺少 hash',
  );

  if (typeof firstHash === 'string' && firstHash !== '') {
    const files = await getJson(`/api/repos/${encodeURIComponent(localId)}/commits/${firstHash}/files`);
    const fileList = files.body?.data?.files ?? [];
    check(
      '初始提交也能列出文件（--root 生效）',
      fileList.some((item) => item.file === 'README.md'),
      fileList.map((item) => `${item.status} ${item.file}`).join(', ') || '空列表',
    );
  }

  const badHash = await getJson(`/api/repos/${encodeURIComponent(localId)}/commits/-x/files`);
  check('非法提交编号被拒（挡住选项注入）', badHash.status === 400, `http ${badHash.status}`);

  // ---- 分支列表：relPath 由服务端算好 ----
  const branches = await getJson(`/api/repos/${encodeURIComponent(localId)}/branches`);
  const relPath = branches.body?.data?.relPath ?? '';
  check(
    'branches 带回 relPath',
    typeof relPath === 'string' && relPath !== '',
    relPath || '空值',
  );
  // 在家目录下应是 `~/...`，不在则是原样绝对路径。绝对路径的判定必须跨平台：
  // 写死 `startsWith('/')` 会把 Windows 的 `C:\Users\...` 误判为失败 —— 那正是 CI 上踩过的坑。
  check(
    'relPath 形如 ~/... 或原样绝对路径（不在家目录下时）',
    relPath.startsWith('~') || isAbsolute(relPath),
    relPath,
  );

  // ---- 本地分支删除：-D 强制删（未合并也要删得掉） ----
  const repoDir = items[0]?.absPath;
  if (typeof repoDir === 'string' && repoDir !== '') {
    const git = (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf-8', stdio: 'pipe' });
    git('checkout', '-q', '-b', 'smoke-unmerged');
    git('-c', 'user.name=smoke', '-c', 'user.email=smoke@example.com', 'commit', '-q', '--allow-empty', '-m', 'unmerged');
    git('checkout', '-q', 'main');

    const deleted = await postJson(`/api/repos/${encodeURIComponent(localId)}/branches/delete`, {
      branches: ['smoke-unmerged'],
    });
    check(
      '未合并分支也能删掉（-D 而非 -d）',
      deleted.status === 200 && (deleted.body?.data?.deleted ?? []).includes('smoke-unmerged'),
      JSON.stringify(deleted.body?.data ?? deleted.body),
    );
    const stillThere = git('branch', '--list', 'smoke-unmerged').trim();
    check('删除后分支确实不在本地了', stillThere === '', stillThere || '已删除');

    // ---- upstream 字段 + 同步删除 ----
    // 造一个 bare remote 并接上，才能真的走到 ls-remote / push --delete
    const remoteDir = join(scanRoot, 'smoke-remote.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remoteDir], { stdio: 'pipe' });
    git('remote', 'add', 'origin', remoteDir);
    git('push', '-q', 'origin', 'main');

    // 分支 A：有远端同名分支，同步删除应把两边都删掉
    git('checkout', '-q', '-b', 'sync-both');
    git('-c', 'user.name=smoke', '-c', 'user.email=smoke@example.com', 'commit', '-q', '--allow-empty', '-m', 'sync both');
    git('push', '-q', '-u', 'origin', 'sync-both');
    // 分支 B：远端不存在（只建本地，不设 upstream），同步删除应跳过远端、只删本地
    git('checkout', '-q', '-b', 'sync-local-only', 'main');
    git('-c', 'user.name=smoke', '-c', 'user.email=smoke@example.com', 'commit', '-q', '--allow-empty', '-m', 'local only');
    git('checkout', '-q', 'main');

    const withUpstream = await getJson(`/api/repos/${encodeURIComponent(localId)}/branches`);
    const localRefs = withUpstream.body?.data?.local ?? [];
    const syncBoth = localRefs.find((b) => b.name === 'sync-both');
    check(
      '本地分支带回 upstream',
      syncBoth?.upstream === 'origin/sync-both',
      syncBoth?.upstream ?? '缺少 upstream',
    );

    const synced = await postJson(`/api/repos/${encodeURIComponent(localId)}/branches/delete-sync`, {
      branches: ['sync-both', 'sync-local-only'],
    });
    const syncData = synced.body?.data ?? {};
    check(
      '同步删除：两个分支都删掉了',
      JSON.stringify(syncData.deleted ?? []) === JSON.stringify(['sync-both', 'sync-local-only']),
      JSON.stringify(syncData.deleted),
    );
    check(
      '同步删除：无远端的那个被标为 skipped',
      syncData.remoteSkipped?.['sync-local-only'] === 'skipped',
      JSON.stringify(syncData.remoteSkipped),
    );
    const remoteStillHas = execFileSync(
      'git',
      ['--git-dir', remoteDir, 'branch', '--list', 'sync-both'],
      { encoding: 'utf-8', stdio: 'pipe' },
    ).trim();
    check('同步删除：远端同名分支确实没了', remoteStillHas === '', remoteStillHas || '已删除');

    // 清理 remote 配置，避免影响后续断言
    git('remote', 'remove', 'origin');
  }

  const notFound = await getJson('/api/definitely-not-here');
  check('/api 未匹配路径返回 JSON 404', notFound.status === 404 && notFound.body?.code === 404);
  const root = await fetch(`${BASE}/`);
  check('根路径可达（有 web/dist 时即前端页面）', root.status < 500, `http ${root.status}`);
} catch (err) {
  check('冒烟自检执行完成', false, err instanceof Error ? err.message : String(err));
} finally {
  server?.kill();
  rmSync(scanRoot, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`\n冒烟自检失败：${failures.length} 项 → ${failures.join('，')}`);
  process.exitCode = 1;
} else {
  console.log('\n冒烟自检通过');
}
