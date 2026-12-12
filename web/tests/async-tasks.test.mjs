/**
 * 异步任务实时流、Toast 通知分类与实例终端尺寸持久化测试。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  advanceTaskRetention,
  classifyTaskNotification,
  filterRetainedTasks,
  isActiveTaskStatus,
  isRetainedTask,
  mergeConcurrentTaskUpdates,
  mergeTaskPage,
  parseTaskStreamEvent,
  retainedTaskDetail,
  taskProgressView,
  tasksStreamUrl,
  taskTypeLabel,
  upsertTaskList,
} from '../src/lib/tasks.ts';
import {
  clampTerminalHeight,
  clampTerminalWidth,
  DEFAULT_TERMINAL_HEIGHT,
  MAX_TERMINAL_HEIGHT,
  MAX_TERMINAL_WIDTH,
  MIN_TERMINAL_HEIGHT,
  MIN_TERMINAL_WIDTH,
  readSavedTerminalHeight,
  readSavedTerminalWidth,
  resolveDraggedTerminalWidth,
  saveTerminalHeight,
  saveTerminalWidth,
  TERMINAL_HEIGHT_STORAGE_KEY,
  TERMINAL_WIDTH_STORAGE_KEY,
} from '../src/pages/instances/detail/terminal/terminalSize.ts';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_ROOT = path.join(WEB_ROOT, 'src');

function sampleTask(overrides = {}) {
  return {
    id: 10,
    ownerId: 1,
    username: 'admin',
    type: 'instance.start',
    title: '启动实例：MC Java',
    status: 'queued',
    progress: 10,
    message: '等待派发',
    error: '',
    createdAt: '2026-12-09T12:00:00Z',
    updatedAt: '2026-12-09T12:00:01Z',
    ...overrides,
  };
}

test('异步任务实时流地址：HTTP 用 ws，HTTPS 用 wss，并保留 scope', () => {
  assert.equal(
    tasksStreamUrl('mine', 'http://127.0.0.1:8080/#/instances'),
    'ws://127.0.0.1:8080/api/v1/tasks/stream?scope=mine',
  );
  assert.equal(
    tasksStreamUrl('all', 'https://panel.example.com:8443/#/dashboard'),
    'wss://panel.example.com:8443/api/v1/tasks/stream?scope=all',
  );
});

test('异步任务实时帧解析：snapshot / task / error 与非法输入防御', () => {
  const t = sampleTask();
  const snap = parseTaskStreamEvent(JSON.stringify({ type: 'snapshot', items: [t], nextBefore: 9 }));
  assert.equal(snap?.type, 'snapshot');
  assert.equal(snap?.items.length, 1);
  assert.equal(snap?.nextBefore, 9);

  const single = parseTaskStreamEvent(JSON.stringify({ type: 'task', task: t }));
  assert.equal(single?.type, 'task');
  assert.equal(single?.task.id, 10);

  const errFrame = parseTaskStreamEvent(
    JSON.stringify({ type: 'error', code: 'sessionExpired', message: '会话过期' }),
  );
  assert.deepEqual(errFrame, { type: 'error', code: 'sessionExpired', message: '会话过期' });

  assert.equal(parseTaskStreamEvent('not json'), null);
  assert.equal(parseTaskStreamEvent(JSON.stringify({ type: 'task', task: { id: 'bad' } })), null);
  assert.equal(parseTaskStreamEvent(JSON.stringify({ type: 'unknown' })), null);
});

test('异步任务列表更新与分页合并保持降序无重复', () => {
  const t1 = sampleTask({ id: 1, status: 'succeeded', progress: 100 });
  const t2 = sampleTask({ id: 2, status: 'running', progress: 40 });
  const t3 = sampleTask({ id: 3, status: 'queued', progress: 10 });

  let list = upsertTaskList([t1], t3);
  list = upsertTaskList(list, t2);
  assert.deepEqual(list.map((item) => item.id), [3, 2, 1]);

  // 更新已有任务
  const t2Done = sampleTask({ id: 2, status: 'succeeded', progress: 100 });
  list = upsertTaskList(list, t2Done);
  assert.equal(list.find((item) => item.id === 2)?.status, 'succeeded');

  // 翻页合并旧数据时不覆盖最新实时状态
  const merged = mergeTaskPage(list, [sampleTask({ id: 2, status: 'queued' }), sampleTask({ id: 0 })]);
  assert.deepEqual(merged.map((item) => item.id), [3, 2, 1, 0]);
  assert.equal(merged.find((item) => item.id === 2)?.status, 'succeeded');
});

test('列表请求延迟时保留期间收到的实时状态和新任务', async () => {
  let finishRequest;
  const response = new Promise((resolve) => { finishRequest = resolve; });
  const updates = new Map();
  const result = response.then((items) => mergeConcurrentTaskUpdates(items, updates));
  const completed = sampleTask({ id: 29, status: 'succeeded', progress: 100 });
  const failed = sampleTask({ id: 30, status: 'failed', error: '节点返回失败' });
  updates.set(completed.id, completed);
  updates.set(failed.id, failed);
  finishRequest([sampleTask({ id: 29, status: 'running', progress: 50 }), sampleTask({ id: 28 })]);
  assert.deepEqual((await result).map(({ id, status }) => [id, status]), [
    [30, 'failed'], [29, 'succeeded'], [28, 'queued'],
  ]);
  assert.equal(mergeConcurrentTaskUpdates([completed], new Map())[0], completed);
});

test('保留边界只接受正安全整数，旧服务和非法可选字段仍处理任务', () => {
  const task = sampleTask();
  const parsedTask = { ...task, startedAt: undefined, finishedAt: undefined };
  assert.deepEqual(parseTaskStreamEvent(JSON.stringify({ type: 'task', task, retainedFromId: 9 })), {
    type: 'task', task: parsedTask, retainedFromId: 9,
  });
  for (const retainedFromId of [undefined, null, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '9']) {
    assert.deepEqual(parseTaskStreamEvent(JSON.stringify({ type: 'task', task, retainedFromId })), {
      type: 'task', task: parsedTask,
    });
  }
});

test('各账号边界单调推进，过滤迟到事件、刷新、快照和翻页响应及详情回退', () => {
  const boundaries = new Map();
  const aOld = sampleTask({ id: 10, ownerId: 1 });
  const aEdge = sampleTask({ id: 20, ownerId: 1 });
  const aNew = sampleTask({ id: 30, ownerId: 1, status: 'succeeded' });
  const bOld = sampleTask({ id: 11, ownerId: 2 });
  let current = [aNew, aEdge, bOld, aOld];
  const updates = new Map([[aOld.id, aOld], [aNew.id, aNew]]);

  advanceTaskRetention(boundaries, 1, 20);
  current = filterRetainedTasks(current, boundaries);
  assert.deepEqual(current.map(({ id }) => id), [30, 20, 11]);
  assert.equal(isRetainedTask(aOld, boundaries), false);
  assert.equal(isRetainedTask(aEdge, boundaries), true);
  assert.equal(isRetainedTask(bOld, boundaries), true);
  assert.equal(retainedTaskDetail(aOld.id, aOld, current, boundaries), null);
  assert.equal(retainedTaskDetail(bOld.id, bOld, current, boundaries), bOld);
  assert.equal(retainedTaskDetail(aEdge.id, aEdge, [], boundaries), aEdge);

  advanceTaskRetention(boundaries, 1, 12);
  advanceTaskRetention(boundaries, 1, undefined);
  advanceTaskRetention(boundaries, 2, 11);
  assert.equal(boundaries.get(1), 20);
  assert.equal(boundaries.get(2), 11);
  const staleResponse = [sampleTask({ id: 30, ownerId: 1, status: 'running' }), bOld, aOld];
  const refreshed = filterRetainedTasks(mergeConcurrentTaskUpdates(staleResponse, updates), boundaries);
  assert.deepEqual(refreshed.map(({ id }) => id), [30, 11]);
  assert.equal(refreshed[0].status, 'succeeded');
  const paged = filterRetainedTasks(mergeTaskPage(current, staleResponse), boundaries);
  assert.deepEqual(paged.map(({ id }) => id), [30, 20, 11]);
  assert.deepEqual(filterRetainedTasks(staleResponse, boundaries).map(({ id }) => id), [30, 11]);
  advanceTaskRetention(boundaries, 2, 12);
  assert.equal(retainedTaskDetail(bOld.id, bOld, [], boundaries), null);
  assert.equal(isRetainedTask(aEdge, boundaries), true);
});

test('Toast 全局通知判定：入队、成功、失败、待核查触发，进度刷新不重复打扰', () => {
  const queued = sampleTask({ type: 'node-plugin.install', status: 'queued' });
  const running = sampleTask({ type: 'node-plugin.install', status: 'running', progress: 50 });
  const succeeded = sampleTask({ type: 'node-plugin.install', status: 'succeeded', progress: 100, message: '实例已启动' });
  const failed = sampleTask({ type: 'node-plugin.install', status: 'failed', error: '端口占用' });
  const interrupted = sampleTask({ type: 'node-plugin.install', status: 'interrupted', error: '回执未确认' });

  // 新任务入队 -> info
  const nJoin = classifyTaskNotification(undefined, queued);
  assert.equal(nJoin?.level, 'info');
  assert.equal(nJoin?.title, '已加入异步任务');

  // queued -> running 不重复弹窗
  assert.equal(classifyTaskNotification('queued', running), null);
  // running -> running（仅进度推进）不弹窗
  assert.equal(classifyTaskNotification('running', { ...running, progress: 80 }), null);

  // 终态：成功 / 失败 / 待核查
  assert.equal(classifyTaskNotification('running', succeeded)?.level, 'success');
  assert.equal(classifyTaskNotification('running', failed)?.level, 'error');
  assert.match(classifyTaskNotification('running', failed)?.detail ?? '', /端口占用/);
  assert.equal(classifyTaskNotification('running', interrupted)?.level, 'warning');

  // 秒级完成的任务首次即到达终态时直接弹出结果通知
  assert.equal(classifyTaskNotification(undefined, succeeded)?.level, 'success');
  assert.equal(classifyTaskNotification(undefined, failed)?.level, 'error');

  // 单台实例开启/停止执行很快：入队与成功由实例页给唯一一条提示，全局不重复弹；失败仍提醒
  for (const type of ['instance.start', 'instance.stop', 'instance.restart', 'instance.force-stop']) {
    assert.equal(classifyTaskNotification(undefined, { ...queued, type }), null);
    assert.equal(classifyTaskNotification('queued', { ...succeeded, type }), null);
    assert.equal(classifyTaskNotification(undefined, { ...succeeded, type }), null);
    assert.equal(classifyTaskNotification('running', { ...failed, type })?.level, 'error');
  }
  assert.equal(classifyTaskNotification(undefined, { ...queued, type: 'instance.start.batch' })?.level, 'info');

  assert.equal(isActiveTaskStatus('queued'), true);
  assert.equal(isActiveTaskStatus('running'), true);
  assert.equal(isActiveTaskStatus('succeeded'), false);
  assert.equal(taskTypeLabel('instance.start'), '启动实例');
  assert.equal(taskTypeLabel('instance-file.archive'), '压缩文件');
});

test('终端高度调整与浏览器存储持久化：默认更高、边界夹紧、损坏值安全回退', () => {
  assert.ok(DEFAULT_TERMINAL_HEIGHT >= 500, '默认终端高度应比旧版更高');
  assert.equal(clampTerminalHeight(100), MIN_TERMINAL_HEIGHT);
  assert.equal(clampTerminalHeight(2000), MAX_TERMINAL_HEIGHT);
  assert.equal(clampTerminalHeight(Number.NaN), DEFAULT_TERMINAL_HEIGHT);

  const mem = new Map();
  const storage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => {
      mem.set(k, v);
    },
  };

  assert.equal(readSavedTerminalHeight(storage), DEFAULT_TERMINAL_HEIGHT);
  const saved = saveTerminalHeight(640, storage);
  assert.equal(saved, 640);
  assert.equal(mem.get(TERMINAL_HEIGHT_STORAGE_KEY), '640');
  assert.equal(readSavedTerminalHeight(storage), 640);

  // 损坏存储值回退默认
  mem.set(TERMINAL_HEIGHT_STORAGE_KEY, 'not-a-number');
  assert.equal(readSavedTerminalHeight(storage), DEFAULT_TERMINAL_HEIGHT);

  // 存储抛错时不崩页面
  const broken = {
    getItem() {
      throw new Error('blocked');
    },
    setItem() {
      throw new Error('quota');
    },
  };
  assert.equal(readSavedTerminalHeight(broken), DEFAULT_TERMINAL_HEIGHT);
  assert.equal(saveTerminalHeight(700, broken), 700);
});

test('终端宽度调整与浏览器存储持久化：默认满宽、边界夹紧、贴边吸附与损坏值回退', () => {
  assert.equal(clampTerminalWidth(200), MIN_TERMINAL_WIDTH);
  assert.equal(clampTerminalWidth(9999), MAX_TERMINAL_WIDTH);
  assert.equal(clampTerminalWidth(Number.NaN), null);
  assert.equal(clampTerminalWidth(0), null);
  // 窄容器下不超过容器上限
  assert.equal(clampTerminalWidth(500, 360), 360);

  // 拖到贴近容器右边界自动吸附回满宽（null）
  assert.equal(resolveDraggedTerminalWidth(995, 1000), null);
  assert.equal(resolveDraggedTerminalWidth(760, 1000), 760);
  assert.equal(resolveDraggedTerminalWidth(200, 1000), MIN_TERMINAL_WIDTH);

  const mem = new Map();
  const storage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => {
      mem.set(k, v);
    },
    removeItem: (k) => {
      mem.delete(k);
    },
  };

  assert.equal(readSavedTerminalWidth(storage), null);
  assert.equal(saveTerminalWidth(820, storage), 820);
  assert.equal(mem.get(TERMINAL_WIDTH_STORAGE_KEY), '820');
  assert.equal(readSavedTerminalWidth(storage), 820);

  // 恢复满宽时清理存储记录
  assert.equal(saveTerminalWidth(null, storage), null);
  assert.equal(mem.has(TERMINAL_WIDTH_STORAGE_KEY), false);
  assert.equal(readSavedTerminalWidth(storage), null);

  // 损坏存储值回退满宽
  mem.set(TERMINAL_WIDTH_STORAGE_KEY, 'not-a-number');
  assert.equal(readSavedTerminalWidth(storage), null);

  // 存储抛错时不崩页面
  const broken = {
    getItem() {
      throw new Error('blocked');
    },
    setItem() {
      throw new Error('quota');
    },
    removeItem() {
      throw new Error('blocked');
    },
  };
  assert.equal(readSavedTerminalWidth(broken), null);
  assert.equal(saveTerminalWidth(720, broken), 720);
  assert.equal(saveTerminalWidth(null, broken), null);
});

test('界面结构核验：左上角异步任务抽屉、Toast 通知与实例页极简图标化', () => {
  const appShell = fs.readFileSync(path.join(SRC_ROOT, 'layout', 'AppShell.tsx'), 'utf8');
  const topNav = fs.readFileSync(path.join(SRC_ROOT, 'layout', 'TopNav.tsx'), 'utf8');
  const drawer = fs.readFileSync(path.join(SRC_ROOT, 'tasks', 'AsyncTasksDrawer.tsx'), 'utf8');
  const provider = fs.readFileSync(path.join(SRC_ROOT, 'tasks', 'AsyncTasksProvider.tsx'), 'utf8');
  const detail = fs.readFileSync(
    path.join(SRC_ROOT, 'pages', 'instances', 'detail', 'InstanceDetailPage.tsx'),
    'utf8',
  );
  const terminal = fs.readFileSync(
    path.join(SRC_ROOT, 'pages', 'instances', 'detail', 'terminal', 'TerminalPanel.tsx'),
    'utf8',
  );
  const resources = fs.readFileSync(
    path.join(SRC_ROOT, 'pages', 'instances', 'detail', 'resources', 'ResourcePanel.tsx'),
    'utf8',
  );

  // 左上角异步任务入口 + 从设置下拉中移除旧任务中心
  assert.match(appShell, /异步任务/);
  assert.doesNotMatch(topNav, /任务中心/);

  // 右侧抽屉使用 Semi SideSheet，全局通知使用 Semi Toast
  assert.match(drawer, /<SideSheet[\s\S]*placement="right"/);
  assert.match(provider, /showToastNotice\(/);
  assert.match(provider, /theme: 'light'/);
  assert.doesNotMatch(provider, /\bNotification\b/);
  assert.doesNotMatch(detail, /pendingStack/);

  // 实例详情侧边栏已删除「前台资源」「已保存配置」目录，摘要卡位于终端上方，终端支持宽度与右下角调节
  // 当前保留的只是控制台 / 游戏配置的视图切换导航（aria-label="实例视图"），不是旧的资源目录
  assert.match(detail, /aria-label="实例视图"/);
  assert.doesNotMatch(detail, /factStack/);
  // 控制台只是视图切换按钮，不是旧的侧栏目录；旧的「前台资源」「已保存配置」目录不再存在
  assert.doesNotMatch(detail, /id="instance-resources"/);
  assert.doesNotMatch(detail, /id="instance-config"/);
  assert.doesNotMatch(detail, />\s*已保存配置\s*</);
  const stripIndex = detail.indexOf('styles.factStrip');
  const terminalIndex = detail.indexOf('<TerminalPanel');
  assert.ok(stripIndex !== -1 && terminalIndex !== -1 && stripIndex < terminalIndex, '实例摘要卡应位于终端顶端');
  assert.match(terminal, /terminalResizerX/);
  assert.match(terminal, /terminalResizerCorner/);
  assert.match(terminal, /saveTerminalWidth/);
  assert.doesNotMatch(resources, /<h2[^>]*>前台资源<\/h2>/);
  assert.match(resources, /IconArrowDown/);
  assert.match(resources, /IconArrowUp/);
  assert.match(resources, /IconDownload/);
  assert.match(resources, /IconUpload/);
});

test('Steam 任务的实时快照按实际字节更新，不使用旧百分比字段', async () => {
  // Node 直跑测试时仅补齐本模块依赖链上的三个无扩展名导入，不改正式构建解析。
  // 链：format.ts → ../api/http → ../lib/requestProgress、./requestAbort
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const extensionless =
        specifier === '../api/http' ||
        specifier === '../lib/requestProgress' ||
        specifier === './requestAbort';
      return nextResolve(extensionless ? `${specifier}.ts` : specifier, context);
    },
  });
  const { formatBytes } = await import('../src/lib/format.ts').finally(() => hook.deregister());
  const id = '637e7777-5ac1-49f6-8c0f-9d515e78af3f';
  const tail = ` 操作编号：${id}`;
  const phase = '正在下载游戏';
  const base = sampleTask({ type: 'steam.install', status: 'running', progress: 2 });
  const view = (message) => {
    const event = parseTaskStreamEvent(JSON.stringify({ type: 'task', task: { ...base, message } }));
    assert.equal(event?.type, 'task');
    return taskProgressView(event.task, formatBytes);
  };
  assert.deepEqual(view(`${phase}（1037150145/7180013985 字节）${tail}`), {
    percent: 14.4,
    message: `${phase}（989 MiB / 6.7 GiB）${tail}`,
  });
  assert.equal(view(`${phase}（2074300290/7180013985 字节）${tail}`).percent, 28.8);
  assert.equal(view(`${phase}（0/7180013985 字节）${tail}`).percent, 0);
  assert.equal(view(`正在校验游戏文件（7180013985/7180013985 字节）${tail}`).percent, 99.9);
  assert.deepEqual(view(`正在校验游戏文件（9007199254740993/9007199254740993 字节）${tail}`), {
    percent: 99.9,
    message: `正在校验游戏文件（9007199254740993 字节 / 9007199254740993 字节）${tail}`,
  });
  assert.equal(view(`${phase}${tail}`).percent, undefined);
  assert.deepEqual(view(`${phase}（7180013986/7180013985 字节）${tail}`), { message: `${phase}${tail}` });
  assert.equal(view(`正在下载 SteamCMD 更新（1037150145/7180013985 字节）${tail}`).percent, undefined);
});

test('Steam 缺少可信字节时忽略旧百分比，明确成功及其他任务不受影响', () => {
  const base = sampleTask({ type: 'steam.install', status: 'running', progress: 2, message: '' });
  for (const status of ['queued', 'running', 'failed', 'interrupted']) {
    assert.equal(taskProgressView({ ...base, status }, String).percent, undefined);
  }
  assert.equal(taskProgressView({ ...base, status: 'succeeded', progress: 100 }, String).percent, 100);
  assert.equal(taskProgressView({ ...base, type: 'instance.start' }, String).percent, 2);
});

test('Steam 任务类型显示中文名，未知子类型有通用名', () => {
  assert.equal(taskTypeLabel('steam.install'), 'Steam 首次部署');
  assert.equal(taskTypeLabel('steam.update'), 'Steam 更新');
  assert.equal(taskTypeLabel('steam.validate'), 'Steam 校验完整性');
  assert.equal(taskTypeLabel('steam.reinstall'), 'Steam 重装');
  assert.equal(taskTypeLabel('steam.auth'), 'Steam 账号认证');
  assert.equal(taskTypeLabel('steam.deleteaccount'), 'Steam 删除账号缓存');
  assert.equal(taskTypeLabel('steam.probe'), 'Steam 环境探测');
  assert.equal(taskTypeLabel('steam.somethingElse'), 'Steam 游戏部署');
  assert.equal(taskTypeLabel('instance.start'), '启动实例');
  assert.equal(taskTypeLabel(''), '异步任务');
});
