import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  defaultDurationForToastMethod,
  mapNoticeToneToToastMethod,
} from '../src/lib/toastLevel.ts';
import { createRequestProgressStore } from '../src/lib/requestProgress.ts';
import { isInstanceDetailLocation, resolveLocation } from '../src/routes.ts';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_ROOT = path.join(WEB_ROOT, 'src');

function createFakeTimers() {
  let nextId = 1;
  const intervals = new Map();
  const timeouts = new Map();

  return {
    driver: {
      setInterval(callback, ms) {
        const id = nextId++;
        intervals.set(id, { callback, ms });
        return id;
      },
      clearInterval(id) {
        intervals.delete(id);
      },
      setTimeout(callback, ms) {
        const id = nextId++;
        timeouts.set(id, { callback, ms });
        return id;
      },
      clearTimeout(id) {
        timeouts.delete(id);
      },
    },
    tickIntervals(times = 1) {
      for (let i = 0; i < times; i += 1) {
        for (const item of [...intervals.values()]) {
          item.callback();
        }
      }
    },
    flushNextTimeout() {
      const first = timeouts.entries().next();
      if (first.done) {
        return false;
      }
      const [id, item] = first.value;
      timeouts.delete(id);
      item.callback();
      return true;
    },
    pendingCounts() {
      return { intervals: intervals.size, timeouts: timeouts.size };
    },
  };
}

function walkTsxFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsxFiles(full, out);
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

test('提示等级映射到对应的 Semi Toast 方法与停留时长', () => {
  assert.equal(mapNoticeToneToToastMethod('info'), 'info');
  assert.equal(mapNoticeToneToToastMethod('success'), 'success');
  assert.equal(mapNoticeToneToToastMethod('warning'), 'warning');
  assert.equal(mapNoticeToneToToastMethod('danger'), 'error');
  assert.equal(mapNoticeToneToToastMethod('error'), 'error');
  assert.equal(mapNoticeToneToToastMethod(undefined), 'info');

  assert.ok(defaultDurationForToastMethod('success') > 0);
  assert.ok(defaultDurationForToastMethod('info') > 0);
  assert.ok(defaultDurationForToastMethod('warning') > 0);
  assert.ok(defaultDurationForToastMethod('error') >= defaultDurationForToastMethod('warning'));
});

test('全局请求加载条：单次请求从启动、推进到完成收尾并归零', () => {
  const timers = createFakeTimers();
  const store = createRequestProgressStore(timers.driver);
  const snapshots = [];
  const unsubscribe = store.subscribe(() => snapshots.push(store.getSnapshot()));

  assert.deepEqual(store.getSnapshot(), {
    visible: false,
    progress: 0,
    activeCount: 0,
    completing: false,
  });

  const handle = store.begin();
  assert.equal(store.getSnapshot().visible, true);
  assert.equal(store.getSnapshot().activeCount, 1);
  assert.ok(store.getSnapshot().progress > 0 && store.getSnapshot().progress < 50);

  const beforeTick = store.getSnapshot().progress;
  timers.tickIntervals(4);
  assert.ok(store.getSnapshot().progress > beforeTick);
  assert.ok(store.getSnapshot().progress <= 88);

  handle.finish();
  assert.equal(store.getSnapshot().visible, true);
  assert.equal(store.getSnapshot().progress, 100);
  assert.equal(store.getSnapshot().completing, true);
  assert.equal(store.getSnapshot().activeCount, 0);

  // 第一段收尾定时：隐藏（保持 100% 便于淡出）
  assert.equal(timers.flushNextTimeout(), true);
  assert.equal(store.getSnapshot().visible, false);
  assert.equal(store.getSnapshot().progress, 100);

  // 第二段收尾定时：归零重置
  assert.equal(timers.flushNextTimeout(), true);
  assert.deepEqual(store.getSnapshot(), {
    visible: false,
    progress: 0,
    activeCount: 0,
    completing: false,
  });
  assert.deepEqual(timers.pendingCounts(), { intervals: 0, timeouts: 0 });
  assert.ok(snapshots.length >= 4);
  unsubscribe();
});

test('全局请求加载条：并发请求引用计数与幂等 finish', () => {
  const timers = createFakeTimers();
  const store = createRequestProgressStore(timers.driver);

  const first = store.begin();
  const second = store.begin();
  assert.equal(store.getSnapshot().activeCount, 2);

  first.finish();
  first.finish(); // 重复 finish 不应下溢或提前结束
  assert.equal(store.getSnapshot().activeCount, 1);
  assert.equal(store.getSnapshot().completing, false);
  assert.equal(store.getSnapshot().visible, true);

  second.finish();
  assert.equal(store.getSnapshot().activeCount, 0);
  assert.equal(store.getSnapshot().progress, 100);
  assert.equal(store.getSnapshot().completing, true);
});

test('全局请求加载条：显式上传进度单调递增且收尾期内新请求立即取消隐藏', () => {
  const timers = createFakeTimers();
  const store = createRequestProgressStore(timers.driver);

  const upload = store.begin();
  upload.setProgress(0.5);
  const mid = store.getSnapshot().progress;
  assert.ok(mid > 50 && mid < 95);

  upload.setProgress(0.2); // 乱序旧进度不能倒退
  assert.equal(store.getSnapshot().progress, mid);

  upload.setProgress(1); // 上传字节 100% 时等待服务端响应，不到 100
  assert.ok(store.getSnapshot().progress <= 95);

  upload.finish();
  assert.equal(store.getSnapshot().progress, 100);

  // 收尾定时尚未触发时发起新请求，应取消收尾并立即开启新一轮加载
  const next = store.begin();
  assert.equal(store.getSnapshot().visible, true);
  assert.equal(store.getSnapshot().completing, false);
  assert.equal(store.getSnapshot().activeCount, 1);
  assert.equal(store.getSnapshot().progress, 12);
  next.finish();
  store.reset();
});

test('全局请求加载条：track 在 Promise 抛错时仍释放计数', async () => {
  const timers = createFakeTimers();
  const store = createRequestProgressStore(timers.driver);

  await assert.rejects(
    store.track(async () => {
      assert.equal(store.getSnapshot().activeCount, 1);
      throw new Error('boom');
    }),
    /boom/,
  );

  assert.equal(store.getSnapshot().activeCount, 0);
  assert.equal(store.getSnapshot().progress, 100);
  store.reset();
});

test('源码核验：Banner 只经 InlineNotice 封装使用，所有请求入口接入全局加载条', () => {
  const files = walkTsxFiles(SRC_ROOT);
  const bannerHits = [];
  const untrackedNetworkHits = [];

  for (const file of files) {
    const rel = path.relative(SRC_ROOT, file).replace(/\\/g, '/');
    const content = fs.readFileSync(file, 'utf8');
    if (rel !== 'components/InlineNotice.tsx' && (/<Banner\b/.test(content) || /\bimport\s*\{[^}]*\bBanner\b[^}]*\}\s*from\s*['"]@douyinfe\/semi-ui['"]/.test(content))) {
      bannerHits.push(rel);
    }
    if (/\bfetch\s*\(|new\s+XMLHttpRequest\s*\(/.test(content)) {
      if (!/beginRequestProgress|trackRequestProgress/.test(content)) {
        untrackedNetworkHits.push(rel);
      }
    }
  }

  assert.deepEqual(bannerHits, []);
  assert.deepEqual(untrackedNetworkHits, []);
});

test('源码核验：说明与持续状态使用 InlineNotice，声明式 ToastNotice 只留给一次性操作结果', () => {
  // 允许用声明式 Toast 反馈操作结果的文件；其余文件出现 <ToastNotice 即视为把说明做成了 Toast
  const toastAllowed = new Set([
    'pages/deployments/GameDeployPage.tsx',
    'pages/instances/InstancesPage.tsx',
    'pages/instances/NodeBasePathDialog.tsx',
    'pages/instances/detail/InstanceDetailPage.tsx',
    'pages/instances/detail/files/FilesDialog.tsx',
    'pages/nodes/NodeDetail.tsx',
    'pages/nodes/NodesPage.tsx',
    'pages/ProfilePage.tsx',
    'pages/users/UsersPage.tsx',
  ]);
  const offenders = [];
  for (const file of walkTsxFiles(SRC_ROOT)) {
    const rel = path.relative(SRC_ROOT, file).split(path.sep).join('/');
    if (rel === 'components/ToastNotice.tsx') continue;
    const content = fs.readFileSync(file, 'utf8');
    if (/<ToastNotice/.test(content) && !toastAllowed.has(rel)) {
      offenders.push(rel);
    }
  }
  assert.deepEqual(offenders, []);

  const settings = fs.readFileSync(path.join(SRC_ROOT, 'pages', 'SettingsPage.tsx'), 'utf8');
  // 下载限速已移到节点详情；面板设置只剩持续只读说明，必须继续用 InlineNotice。
  assert.match(settings, /<InlineNotice[^>]*title="系统运行参数仍只读"/s);
  assert.doesNotMatch(settings, /FileDownloadLimitCard/);

  const nodeDetail = fs.readFileSync(
    path.join(SRC_ROOT, 'pages', 'nodes', 'NodeDetail.tsx'),
    'utf8',
  );
  // 节点详情必须按当前节点 ID 挂载文件传输设置与限速卡片；两张卡片 key 唯一但都随节点重挂载，
  // 避免换节点时草稿与回执串节点，也避免同 fragment 内重复 key。
  assert.match(
    nodeDetail,
    /<FileTransferProxyCard\s+key=\{`file-transfer-\$\{node\.id\}`\}\s+nodeId=\{node\.id\}\s+nodeName=\{node\.name\}\s*\/>/,
  );
  assert.match(
    nodeDetail,
    /<FileDownloadLimitCard\s+key=\{`download-limit-\$\{node\.id\}`\}\s+nodeId=\{node\.id\}\s+nodeName=\{node\.name\}\s*\/>/,
  );
});

test('实例详情页隐藏全局顶部加载条，其它页面保持启用', () => {
  assert.equal(isInstanceDetailLocation({ route: 'instances', instanceId: 'inst-1' }), true);
  assert.equal(isInstanceDetailLocation(resolveLocation('#/instances/inst-1', 'admin')), true);
  assert.equal(isInstanceDetailLocation(resolveLocation('#/instances/inst-1', 'user')), true);

  assert.equal(isInstanceDetailLocation({ route: 'instances' }), false);
  assert.equal(isInstanceDetailLocation({ route: 'instances', instanceId: '' }), false);
  assert.equal(isInstanceDetailLocation(resolveLocation('#/instances', 'admin')), false);
  assert.equal(isInstanceDetailLocation(resolveLocation('#/instances/', 'admin')), false);
  assert.equal(isInstanceDetailLocation(resolveLocation('#/dashboard', 'admin')), false);

  const appSource = fs.readFileSync(path.join(SRC_ROOT, 'App.tsx'), 'utf8');
  assert.match(appSource, /isInstanceDetailLocation\(location\)/);
  assert.match(appSource, /<TopLoadingBar\s+hidden=\{inInstanceDetail\}\s*\/>/);

  const barSource = fs.readFileSync(path.join(SRC_ROOT, 'components', 'TopLoadingBar.tsx'), 'utf8');
  assert.match(barSource, /if\s*\(\s*hidden\s*\)\s*\{\s*return null;\s*\}/);
});
