/**
 * 异步任务实时流、Notification 通知分类与实例终端尺寸持久化测试。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  advanceTaskRetention,
  compareTaskUpdatedAt,
  canConfirmForceCancel,
  classifyReleaseFailure,
  classifyTaskNotification,
  classifyForceCancelFailure,
  filterRemovedTasks,
  filterRetainedTasks,
  forceCancelProbeQuery,
  interpretForceCancelProbe,
  isActiveTaskStatus,
  isRetainedTask,
  isTaskNodeUnresponsive,
  isTaskUpdatedEarlier,
  mergeConcurrentTaskUpdates,
  mergeSnapshotTasks,
  mergeTaskPage,
  NODE_UNRESPONSIVE_TEXT,
  parseTaskStreamEvent,
  releaseOccupancyAllowed,
  releaseReceiptMatches,
  retainedTaskDetail,
  TASKS_RELEASED_EVENT,
  taskErrorMeta,
  taskProgressIndeterminate,
  taskProgressView,
  taskStatusMeta,
  taskStreamErrorStopsReconnect,
  tasksStreamUrl,
  taskTypeLabel,
  upsertTaskList,
} from '../src/lib/tasks.ts';
import { formatChinaTime } from '../src/lib/format.ts';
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

test('异步任务时间按中国标准时间（UTC+8）展示，跨日跨年正确且非法输入不伪造时刻', () => {
  assert.equal(formatChinaTime('2026-12-09T12:00:00Z'), '2026-12-09 20:00:00');
  assert.equal(formatChinaTime('2026-12-09T16:00:00Z'), '2026-12-10 00:00:00');
  assert.equal(formatChinaTime('2026-12-31T23:30:00Z'), '2027-01-01 07:30:00');
  assert.equal(formatChinaTime('2026-12-09T12:00:00+08:00'), '2026-12-09 12:00:00');
  assert.equal(formatChinaTime(''), '—');
  assert.equal(formatChinaTime(undefined), '—');
  assert.equal(formatChinaTime('not-a-time'), 'not-a-time');
});

test('任务抽屉、任务列表与详情统一使用北京时间，不再显示 UTC 时刻', () => {
  const read = (...parts) => fs.readFileSync(path.join(SRC_ROOT, ...parts), 'utf8');
  const drawer = read('tasks', 'AsyncTasksDrawer.tsx');
  const page = read('pages', 'TasksPage.tsx');
  const detail = read('components', 'TaskDetailModal.tsx');

  assert.match(drawer, /formatChinaTime\(task\.updatedAt\)/);
  assert.match(drawer, /北京时间 \{updatedText\}/);
  assert.doesNotMatch(drawer, /formatUtc\(/);
  assert.match(page, /更新时间（北京时间）/);
  assert.match(page, /formatChinaTime\(record\.updatedAt\)/);
  assert.doesNotMatch(page, /更新时间（UTC）|formatUtc\(/);
  for (const field of ['创建时间', '开始时间', '结束时间', '更新时间']) {
    assert.match(detail, new RegExp(`${field}（北京时间）`));
  }
  assert.doesNotMatch(detail, /（UTC）|formatUtc\(/);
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

test('Notification 全局通知判定：入队、成功、失败、已中断触发，进度刷新不重复打扰', () => {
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

  // 终态：成功 / 失败 / 已中断（任务卡统一用通用口径，不按类型推断为待核查）
  const successNote = classifyTaskNotification('running', succeeded);
  assert.equal(successNote?.level, 'success');
  assert.equal(successNote?.title, '启动实例：MC Java - 成功');
  assert.equal(successNote?.detail, '');
  assert.equal(successNote?.actionLabel, undefined);

  const failedNote = classifyTaskNotification('running', failed);
  assert.equal(failedNote?.level, 'error');
  assert.equal(failedNote?.title, '启动实例：MC Java - 失败');
  assert.equal(failedNote?.detail, '');
  assert.equal(failedNote?.actionLabel, '查看任务详情');
  assert.doesNotMatch(JSON.stringify(failedNote), /端口占用/);

  const interruptedNote = classifyTaskNotification('running', interrupted);
  assert.equal(interruptedNote?.level, 'warning');
  assert.equal(interruptedNote?.title, '启动实例：MC Java - 已中断');
  assert.equal(interruptedNote?.detail, '');
  assert.equal(interruptedNote?.actionLabel, '查看任务详情');
  assert.equal(classifyTaskNotification(undefined, interrupted)?.title, '启动实例：MC Java - 已中断');
  assert.equal(taskStatusMeta('interrupted').label, '已中断');
  assert.equal(taskStatusMeta('needsReview').label, 'needsReview');
  assert.equal(taskErrorMeta('interrupted').title, '中断说明');
  assert.equal(taskErrorMeta('failed').title, '失败原因');

  // 秒级完成的任务首次即到达终态时直接弹出结果通知
  assert.equal(classifyTaskNotification(undefined, succeeded)?.level, 'success');
  assert.equal(classifyTaskNotification(undefined, succeeded)?.title, '启动实例：MC Java - 成功');
  assert.equal(classifyTaskNotification(undefined, failed)?.level, 'error');
  assert.equal(classifyTaskNotification(undefined, failed)?.title, '启动实例：MC Java - 失败');
  assert.equal(classifyTaskNotification(undefined, { ...succeeded, title: '  ' })?.title, '任务 #10 - 成功');

  // 实例创建、编辑与单台电源操作的结果由实例页提示，全局不重复弹入队与成功；失败、中断仍提醒
  for (const type of [
    'instance.create',
    'instance.edit',
    'instance.start',
    'instance.stop',
    'instance.restart',
    'instance.force-stop',
  ]) {
    assert.equal(classifyTaskNotification(undefined, { ...queued, type }), null);
    assert.equal(classifyTaskNotification('queued', { ...succeeded, type }), null);
    assert.equal(classifyTaskNotification(undefined, { ...succeeded, type }), null);
    assert.equal(classifyTaskNotification('running', { ...failed, type })?.level, 'error');
    assert.equal(classifyTaskNotification('running', { ...interrupted, type })?.level, 'warning');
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

test('界面结构核验：左上角异步任务抽屉、Notification 通知与实例页极简图标化', () => {
  const appShell = fs.readFileSync(path.join(SRC_ROOT, 'layout', 'AppShell.tsx'), 'utf8');
  const topNav = fs.readFileSync(path.join(SRC_ROOT, 'layout', 'TopNav.tsx'), 'utf8');
  const drawer = fs.readFileSync(path.join(SRC_ROOT, 'tasks', 'AsyncTasksDrawer.tsx'), 'utf8');
  const provider = fs.readFileSync(path.join(SRC_ROOT, 'tasks', 'AsyncTasksProvider.tsx'), 'utf8');
  const main = fs.readFileSync(path.join(SRC_ROOT, 'main.tsx'), 'utf8');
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

  // 右侧抽屉使用 Semi SideSheet，全局异步任务通知使用 Semi Notification
  assert.match(drawer, /<SideSheet[\s\S]*placement="right"/);
  assert.match(provider, /Notification\[spec\.level\]\(/);
  assert.match(provider, /Notification\.close\(notificationId\)/);
  assert.match(provider, /Notification\.success\(/);
  assert.match(provider, /Notification\.info\(/);
  assert.match(provider, /spec\.detail === '' && spec\.actionLabel === undefined/);
  assert.match(provider, /\{spec\.actionLabel\}/);
  assert.doesNotMatch(provider, /查看异步任务/);
  assert.match(provider, /theme: 'light'/);
  assert.doesNotMatch(provider, /showToastNotice|Toast\.close/);
  assert.match(main, /Notification\.config\(\{ zIndex: 2050 \}\)/);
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
  // 模板任务使用 instance.template.<小写动作码>；任务中心统一归为「实例模板」类别，具体动作与对象看标题和消息里带出的原操作编号。
  for (const type of [
    'instance.template.createemptyinstancetemplate',
    'instance.template.cloneinstancetemplate',
    'instance.template.createinstancefromtemplate',
    'instance.template.previewinstancetemplatemaintenance',
    'instance.template.updateinstancefromtemplate',
    'instance.template.reinstallinstancefromtemplate',
    'instance.template.deleteinstancetemplate',
  ]) {
    assert.equal(taskTypeLabel(type), '实例模板');
  }
  assert.equal(taskTypeLabel('instance.template.unexpected'), '实例模板');
  assert.equal(taskTypeLabel('instance.start'), '启动实例');
  assert.equal(taskTypeLabel(''), '异步任务');
});

test('异步任务实时帧解析：removed 帧仅接受正安全整数 taskId', () => {
  assert.deepEqual(parseTaskStreamEvent(JSON.stringify({ type: 'removed', taskId: 123 })), {
    type: 'removed',
    taskId: 123,
  });
  for (const taskId of [undefined, null, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '123']) {
    assert.equal(parseTaskStreamEvent(JSON.stringify({ type: 'removed', taskId })), null);
  }
  assert.equal(parseTaskStreamEvent(JSON.stringify({ type: 'removed' })), null);
});

test('解除占用：后端声明支持且超级管理才可用；回执必须保留原编号与类型', () => {
  const task = sampleTask({ id: 21, type: 'instance.edit', releaseSupported: true });
  assert.equal(releaseOccupancyAllowed(task, true), true);
  // 普通用户、字段缺失、false 或非布尔值一律不显示入口
  assert.equal(releaseOccupancyAllowed(task, false), false);
  assert.equal(releaseOccupancyAllowed({ releaseSupported: undefined }, true), false);
  assert.equal(releaseOccupancyAllowed({ releaseSupported: false }, true), false);
  assert.equal(releaseOccupancyAllowed({ releaseSupported: 'true' }, true), false);
  assert.equal(releaseOccupancyAllowed(null, true), false);
  // 回执保留原 id/type，状态可为 interrupted 或已自然结束的原状态
  for (const status of ['interrupted', 'succeeded', 'failed']) {
    assert.equal(
      releaseReceiptMatches(task, { id: 21, type: 'instance.edit', status }),
      true,
    );
  }
  assert.equal(
    releaseReceiptMatches(task, { id: 21, type: 'instance.edit', status: '' }),
    false,
  );
  assert.equal(
    releaseReceiptMatches(task, { id: 22, type: 'instance.edit', status: 'interrupted' }),
    false,
  );
  assert.equal(
    releaseReceiptMatches(task, { id: 21, type: 'instance.delete', status: 'interrupted' }),
    false,
  );
  // 明确 4xx 是未执行；网络/超时/限流/5xx 结果不确定，不能自动重发
  assert.equal(classifyReleaseFailure(400), 'rejected');
  assert.equal(classifyReleaseFailure(403), 'rejected');
  assert.equal(classifyReleaseFailure(404), 'rejected');
  assert.equal(classifyReleaseFailure(409), 'rejected');
  assert.equal(classifyReleaseFailure(0), 'uncertain');
  assert.equal(classifyReleaseFailure(408), 'uncertain');
  assert.equal(classifyReleaseFailure(429), 'uncertain');
  assert.equal(classifyReleaseFailure(500), 'uncertain');
  assert.equal(classifyReleaseFailure(503), 'uncertain');
  assert.equal(TASKS_RELEASED_EVENT, 'gsm:tasks-released');
});

test('任务流解析保留 releaseSupported，并且只读字段缺失时不臆测', () => {
  const task = sampleTask({ id: 31, releaseSupported: true });
  const withField = parseTaskStreamEvent(JSON.stringify({ type: 'task', task }));
  assert.equal(withField?.type, 'task');
  assert.equal(withField.task.releaseSupported, true);
  const withoutField = parseTaskStreamEvent(
    JSON.stringify({ type: 'task', task: { ...task, releaseSupported: undefined } }),
  );
  assert.equal(withoutField?.type, 'task');
  assert.equal('releaseSupported' in withoutField.task, false);
  const falseField = parseTaskStreamEvent(
    JSON.stringify({ type: 'task', task: { ...task, releaseSupported: false } }),
  );
  assert.equal(falseField?.type, 'task');
  assert.equal(falseField.task.releaseSupported, false);
  const snapshot = parseTaskStreamEvent(
    JSON.stringify({ type: 'snapshot', items: [task] }),
  );
  assert.equal(snapshot?.type, 'snapshot');
  assert.equal(snapshot.items[0].releaseSupported, true);
});

test('解除占用入口接线：详情按 releaseSupported===true 且超级管理才显示，角色变化清理确认状态', () => {
  const modal = fs.readFileSync(path.join(SRC_ROOT, 'components/TaskDetailModal.tsx'), 'utf8');
  assert.match(modal, /task\.releaseSupported === true && onReleaseOccupancy !== undefined/);
  const provider = fs.readFileSync(path.join(SRC_ROOT, 'tasks/AsyncTasksProvider.tsx'), 'utf8');
  assert.match(provider, /isAdmin && selectedTask\?\.releaseSupported === true \? requestReleaseOccupancy : undefined/);
  assert.match(provider, /releasingTaskIdRef\.current = null;\s*setReleaseTarget\(null\);/);
  assert.match(provider, /taskApi\.releaseTask\(taskId\)/);
  assert.match(provider, /TASKS_RELEASED_EVENT/);
  const api = fs.readFileSync(path.join(SRC_ROOT, 'api/tasks.ts'), 'utf8');
  assert.match(api, /requestJson<TaskSummary>\(`\/api\/v1\/tasks\/\$\{taskId\}\/release`, \{\s*method: 'POST',\s*\}\)/);
  assert.doesNotMatch(api, /releaseTask[\s\S]{0,300}body:/);
  const release = fs.readFileSync(path.join(SRC_ROOT, 'tasks/ReleaseTaskModal.tsx'), 'utf8');
  assert.match(release, /不会取消节点上的原操作/);
  assert.match(release, /停止跟踪这项任务并释放/);
  assert.match(release, /节点上的原操作可能仍在执行/);
  assert.match(release, /确认解除占用/);
  assert.match(release, /classifyReleaseFailure/);
  assert.doesNotMatch(release, /<Checkbox/);
});

test('空任务快照以 items:[] 正常解析，缺失 items 的旧/非法帧仍忽略', () => {
  assert.deepEqual(parseTaskStreamEvent(JSON.stringify({ type: 'snapshot', items: [] })), {
    type: 'snapshot',
    items: [],
    nextBefore: undefined,
  });
  assert.equal(parseTaskStreamEvent(JSON.stringify({ type: 'snapshot' })), null);
});

test('已移除任务不会被迟到的刷新、快照、实时帧或翻页结果重新加回', () => {
  const removed = new Set([2]);
  const t1 = sampleTask({ id: 1, ownerId: 1 });
  const t2 = sampleTask({ id: 2, ownerId: 1, status: 'running' });
  const t3 = sampleTask({ id: 3, ownerId: 1, status: 'succeeded' });

  // 刷新请求的迟到响应与请求期间实时更新合并后仍过滤掉已移除编号
  const refreshed = filterRemovedTasks(
    mergeConcurrentTaskUpdates([t3, t2, t1], new Map([[2, t2]])),
    removed,
  );
  assert.deepEqual(refreshed.map(({ id }) => id), [3, 1]);

  // 重连快照或全量快照里若还带着旧编号，也不会重现
  assert.deepEqual(filterRemovedTasks([t3, t2], removed).map(({ id }) => id), [3]);

  // 晚到的实时 task 帧被 upsert 后再过滤，不会把已移除任务加回
  assert.deepEqual(filterRemovedTasks(upsertTaskList([t3, t1], t2), removed).map(({ id }) => id), [3, 1]);

  // 翻页（加载更多）结果包含已移除编号时仍保持移除
  assert.deepEqual(filterRemovedTasks(mergeTaskPage([t3], [t2, t1]), removed).map(({ id }) => id), [3, 1]);

  // 与保留边界组合使用
  const boundaries = new Map([[1, 2]]);
  assert.deepEqual(
    filterRemovedTasks(filterRetainedTasks([t3, t2, t1], boundaries), removed).map(({ id }) => id),
    [3],
  );

  // 没有移除记录时保持原数组
  const original = [t3, t1];
  assert.equal(filterRemovedTasks(original, new Set()), original);
});

test('强制取消失败分类与最终确认门禁：明确拒绝可重试，结果未知必须先核对', () => {
  for (const status of [400, 401, 403, 422]) {
    assert.equal(classifyForceCancelFailure(status), 'rejected');
  }
  for (const status of [404, 408, 429, 500, 502, 0, -1, Number.NaN]) {
    assert.equal(classifyForceCancelFailure(status), 'uncertain');
  }

  assert.equal(canConfirmForceCancel({ confirmedBug: false, submitting: false, failureKind: null }), false);
  assert.equal(canConfirmForceCancel({ confirmedBug: true, submitting: true, failureKind: null }), false);
  assert.equal(canConfirmForceCancel({ confirmedBug: true, submitting: false, failureKind: 'uncertain' }), false);
  assert.equal(canConfirmForceCancel({ confirmedBug: true, submitting: false, failureKind: 'rejected' }), true);
  assert.equal(canConfirmForceCancel({ confirmedBug: true, submitting: false, failureKind: null }), true);
});

test('按原编号只读核对：同编号仍存在，编号更小或为空仅说明已不在当前任务中心', () => {
  assert.deepEqual(forceCancelProbeQuery(123, 'mine'), { scope: 'mine', before: 124, limit: 1 });
  assert.deepEqual(forceCancelProbeQuery(123, 'all'), { scope: 'all', before: 124, limit: 1 });
  for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER]) {
    assert.equal(forceCancelProbeQuery(bad, 'mine'), null);
  }

  const t122 = sampleTask({ id: 122 });
  const t123 = sampleTask({ id: 123 });
  const t124 = sampleTask({ id: 124 });
  assert.equal(interpretForceCancelProbe(123, [t123]), 'present');
  assert.equal(interpretForceCancelProbe(123, [t122]), 'removed');
  assert.equal(interpretForceCancelProbe(123, []), 'removed');
  // 异常返回更大编号时保留未知，不误删
  assert.equal(interpretForceCancelProbe(123, [t124]), 'unknown');
  assert.equal(interpretForceCancelProbe(0, [t123]), 'unknown');
});

test('强制取消入口收敛到任务详情：全页与抽屉只开详情、确认只读核对与跨身份隔离', () => {
  const read = (...parts) => fs.readFileSync(path.join(SRC_ROOT, ...parts), 'utf8');
  const tasksPage = read('pages', 'TasksPage.tsx');
  const drawer = read('tasks', 'AsyncTasksDrawer.tsx');
  const drawerCss = read('tasks', 'AsyncTasksDrawer.module.css');
  const pageCss = read('pages', 'page.module.css');
  const modal = read('tasks', 'ForceCancelTaskModal.tsx');
  const provider = read('tasks', 'AsyncTasksProvider.tsx');
  const api = read('api', 'tasks.ts');
  const detail = read('components', 'TaskDetailModal.tsx');

  // 全页列表与抽屉卡片仅保留打开详情入口，不再放外部强制取消动作
  assert.doesNotMatch(tasksPage, /强制取消|requestForceCancel/);
  assert.match(tasksPage, /查看任务 #\$\{record\.id\} 的详情/);
  assert.match(tasksPage, /tableMin980/);
  assert.match(tasksPage, /tableMin880/);
  assert.doesNotMatch(pageCss, /tableMin1000|tableMin1120/);
  assert.doesNotMatch(drawer, /强制取消|requestForceCancel|cardMain|cardActions/);
  assert.match(drawer, /onClick=\{\(\) => openTaskDetail\(task\)\}/);
  assert.doesNotMatch(drawerCss, /cardMain|cardActions/);
  assert.match(drawerCss, /\.taskCard:focus-visible/);

  // 共用详情弹窗内提供强制取消，复用 Provider 确认流程
  assert.match(detail, /onForceCancel/);
  assert.match(detail, /aria-label=\{`强制取消任务 #\$\{task\.id\}`\}/);
  assert.match(detail, /type="danger"/);
  assert.match(detail, /onClick=\{\(\) => onForceCancel\(task\)\}/);
  assert.match(detail, /进度与状态由后台任务系统更新。/);
  assert.doesNotMatch(detail, /这里只读|请在任务中心使用「强制取消」/);
  // Provider：确认窗叠在详情之上，取消确认只关闭确认窗并保留原详情
  assert.match(provider, /onForceCancel=\{requestForceCancel\}/);
  assert.match(provider, /const requestForceCancel = useCallback/);
  const contextBlock = provider.slice(
    provider.indexOf('export interface AsyncTasksContextValue'),
    provider.indexOf('const AsyncTasksContext ='),
  );
  assert.doesNotMatch(contextBlock, /requestForceCancel/, '上下文接口不应暴露未使用的强制取消回调');
  const valueBlock = provider.slice(
    provider.indexOf('const value = useMemo<AsyncTasksContextValue>'),
    provider.indexOf('<AsyncTasksContext.Provider value={value}>'),
  );
  assert.doesNotMatch(valueBlock, /requestForceCancel/, '上下文值及依赖不应暴露未使用的强制取消回调');
  assert.ok(
    provider.indexOf('<TaskDetailModal') < provider.indexOf('<ForceCancelTaskModal'),
    '确认窗应晚于详情弹窗渲染并叠在其上',
  );
  const closeForceCancel = provider.slice(
    provider.indexOf('const closeForceCancel'),
    provider.indexOf('const emitNotification'),
  );
  assert.match(closeForceCancel, /setForceCancelTarget\(null\)/);
  assert.doesNotMatch(closeForceCancel, /setSelectedDetail/);
  // 确认窗显式高层级，详情保持 Semi 默认层级；两者均复用 Semi Modal 的 Esc 栈与焦点回归
  assert.match(modal, /zIndex=\{1200\}/);
  assert.doesNotMatch(detail, /zIndex=/);

  // 风险确认：Bug 专用提示、单段风险正文，不再堆叠重复后果与额外说明
  assert.match(modal, /title="仅用于已确认由 Bug 引起的问题"/);
  assert.match(modal, /原业务或 Agent 作业可能继续执行/);
  assert.match(modal, /原业务或 Agent 作业可能继续执行/);
  assert.match(modal, /请到对应业务页面核对/);
  assert.match(modal, /我确认这是由 Bug 引起的问题/);
  assert.doesNotMatch(modal, /正常排队/);
  assert.doesNotMatch(modal, /\bextra=/);

  // 最终危险按钮、确认门禁、提交中禁止关闭、失败与不确定反馈
  assert.match(modal, /theme="solid"[\s\S]*type="danger"/);
  assert.match(modal, /disabled=\{!confirmEnabled\}/);
  assert.match(modal, /maskClosable=\{false\}/);
  assert.match(modal, /closable=\{!submitting\}/);
  assert.match(modal, /closeOnEsc=\{!submitting\}/);
  assert.match(modal, /submittingRef\.current/);
  assert.match(modal, /generationRef\.current/);
  assert.match(modal, /移除失败，任务仍保留/);
  assert.match(modal, /请求结果未确认/);
  assert.match(modal, /按原编号核对/);
  assert.match(modal, /onRecheck/);
  // 只有最终提交处理里调用 onSubmit，确认前不会发送请求
  assert.equal((modal.match(/\bawait onSubmit\(/g) ?? []).length, 1);

  // 接口契约：POST /api/v1/tasks/{taskId}/force-cancel，JSON { confirmedBug: true }
  assert.match(api, /method: 'POST'/);
  assert.match(api, /\/api\/v1\/tasks\/\$\{taskId\}\/force-cancel/);
  assert.match(api, /JSON\.stringify\(\{ confirmedBug: true \}\)/);
  assert.match(api, /requestJson<void>/);

  // Provider：处理 removed 帧、204 成功、按原编号核对、迟到响应不回填
  assert.match(provider, /frame\.type === 'removed'/);
  assert.match(provider, /applyRemovedTask\(frame\.taskId, 'stream'\)/);
  assert.equal((provider.match(/taskApi\.forceCancelTask/g) ?? []).length, 1);
  assert.match(provider, /forceCancelProbeQuery/);
  assert.match(provider, /interpretForceCancelProbe/);
  assert.match(provider, /任务 #\$\{taskId\} 已不在任务中心/);
  assert.match(provider, /原业务是否继续请到业务页面核对/);
  assert.match(provider, /filterRemovedTasks/);
  assert.match(provider, /setForceCancelTarget/);
  assert.match(provider, /setSelectedDetail/);
  // 登录身份、角色或任务范围变化时递增视图代次，迟到响应不得修改新会话状态
  assert.match(provider, /viewEpochRef\.current \+= 1/);
  assert.match(provider, /viewEpochRef\.current !== epoch/);
  assert.match(modal, /generationRef\.current !== generation/);
  // 快照缺席（可能来自分页或保留线）不直接清理已打开的详情或确认目标
  assert.doesNotMatch(provider, /items\.some\(\(item\) => item\.id ===/);
  // 确认窗由 Provider 统一渲染，全页/抽屉/详情共享同一份任务数据
  assert.match(provider, /<ForceCancelTaskModal/);
  assert.match(provider, /task=\{forceCancelTarget\}/);
});

test('节点无响应仅在途展示：字段严格为 true、终态残留不覆盖，且不按文案推断', () => {
  assert.equal(NODE_UNRESPONSIVE_TEXT, '节点无响应 · 恢复后自动核对原任务');
  const running = sampleTask({
    id: 41,
    type: 'steam.install',
    status: 'running',
    progress: 37,
    message: '正在下载游戏（37/100 字节）',
  });

  assert.equal(isTaskNodeUnresponsive(running), false);
  // 文案即使写着节点无响应也不能代替结构化字段
  assert.equal(
    isTaskNodeUnresponsive({ ...running, message: NODE_UNRESPONSIVE_TEXT }),
    false,
  );
  for (const value of ['true', 1, {}, null, undefined]) {
    assert.equal(isTaskNodeUnresponsive({ ...running, nodeUnresponsive: value }), false);
  }
  assert.equal(isTaskNodeUnresponsive({ ...running, nodeUnresponsive: true }), true);
  for (const status of ['succeeded', 'failed', 'interrupted', 'needsReview']) {
    assert.equal(
      isTaskNodeUnresponsive({ ...running, status, nodeUnresponsive: true }),
      false,
      `${status} 即使残留旧标记也不能显示节点无响应`,
    );
  }

  // 在途任务有最后已知百分比时，不把该百分比继续当作当前进度；恢复后立即回到普通进度判断
  assert.equal(taskProgressIndeterminate(running, 37), false);
  assert.equal(taskProgressIndeterminate({ ...running, nodeUnresponsive: true }, 37), true);
  assert.equal(taskProgressIndeterminate(running, undefined), true);
  assert.equal(
    taskProgressIndeterminate({ ...running, status: 'succeeded', nodeUnresponsive: true }, 100),
    false,
  );
  assert.equal(
    taskProgressIndeterminate({ ...running, status: 'failed', nodeUnresponsive: true }, undefined),
    false,
  );
});

test('任务流解析保留可选 nodeUnresponsive，旧服务与非法值仍按普通任务处理', () => {
  const hinted = sampleTask({ id: 42, nodeUnresponsive: true });
  const frame = parseTaskStreamEvent(JSON.stringify({ type: 'task', task: hinted }));
  assert.equal(frame?.type, 'task');
  assert.equal(frame.task.nodeUnresponsive, true);

  const snapshot = parseTaskStreamEvent(
    JSON.stringify({ type: 'snapshot', items: [hinted, sampleTask({ id: 43 })] }),
  );
  assert.equal(snapshot?.type, 'snapshot');
  assert.equal(snapshot.items[0].nodeUnresponsive, true);
  assert.equal('nodeUnresponsive' in snapshot.items[1], false);

  const falseField = parseTaskStreamEvent(
    JSON.stringify({ type: 'task', task: { ...hinted, nodeUnresponsive: false } }),
  );
  assert.equal(falseField?.type, 'task');
  assert.equal(falseField.task.nodeUnresponsive, false);

  for (const value of ['true', 1, null, undefined]) {
    const parsed = parseTaskStreamEvent(
      JSON.stringify({ type: 'task', task: { ...hinted, nodeUnresponsive: value } }),
    );
    assert.equal(parsed?.type, 'task');
    assert.equal('nodeUnresponsive' in parsed.task, false);
  }
});

test('同编号新结果覆盖节点无响应提示：并发刷新、翻页与通知不被旧状态拖回', () => {
  const base = sampleTask({
    id: 44,
    type: 'steam.install',
    status: 'running',
    progress: 20,
    message: '正在下载游戏',
  });
  const unresponsive = { ...base, nodeUnresponsive: true };
  const { nodeUnresponsive: _hint, ...withoutHint } = unresponsive;
  const restored = {
    ...withoutHint,
    progress: 35,
    message: '正在下载游戏（35/100 字节）',
  };
  assert.equal('nodeUnresponsive' in restored, false);

  // 请求期间到达的较新 WS 结果覆盖迟到的 REST 响应
  const refreshed = mergeConcurrentTaskUpdates(
    [unresponsive],
    new Map([[44, restored]]),
  );
  assert.equal('nodeUnresponsive' in refreshed[0], false);
  assert.equal(refreshed[0].progress, 35);

  // 同编号更新替换旧标记；翻页的旧条目不能倒灌覆盖新结果
  const updated = upsertTaskList([unresponsive], restored);
  assert.equal('nodeUnresponsive' in updated[0], false);
  const paged = mergeTaskPage([restored], [unresponsive]);
  assert.equal('nodeUnresponsive' in paged[0], false);
  assert.equal(paged[0].progress, 35);

  // 仅提示变化不重复通知；真实进入终态时仍只按状态迁移触发原通知
  assert.equal(classifyTaskNotification('running', unresponsive), null);
  assert.equal(classifyTaskNotification('running', restored), null);
  assert.equal(
    classifyTaskNotification('running', { ...restored, status: 'succeeded', progress: 100 })?.level,
    'success',
  );
});

test('任务流区分暂时读会话失败与真实会话失效，并拒绝旧连接帧', () => {
  assert.equal(taskStreamErrorStopsReconnect('sessionExpired'), true);
  for (const code of ['sessionUnavailable', 'accessDenied', '']) {
    assert.equal(taskStreamErrorStopsReconnect(code), false);
  }
  const unavailable = parseTaskStreamEvent(
    JSON.stringify({
      type: 'error',
      code: 'sessionUnavailable',
      message: '面板暂时无法读取会话',
    }),
  );
  assert.deepEqual(unavailable, {
    type: 'error',
    code: 'sessionUnavailable',
    message: '面板暂时无法读取会话',
  });

  const provider = fs.readFileSync(
    path.join(SRC_ROOT, 'tasks', 'AsyncTasksProvider.tsx'),
    'utf8',
  );
  assert.match(provider, /let connectionSeq = 0;/);
  assert.match(provider, /const connection = \+\+connectionSeq;/);
  assert.ok(
    (provider.match(/connection !== connectionSeq/g) ?? []).length >= 3,
    'onmessage/onerror/onclose 都应拒绝旧连接事件',
  );
  assert.match(provider, /taskStreamErrorStopsReconnect\(frame\.code\)/);
  assert.match(provider, /面板暂时无法读取会话，正在重新连接/);
  assert.doesNotMatch(provider, /frame\.code === 'sessionExpired'/);

  // 暂时不可用只报同步状态并等待重连；不清空列表、不写节点提示、不发任务通知
  const errorBranch = provider.slice(
    provider.indexOf("frame.type === 'error'"),
    provider.indexOf('ws.onerror'),
  );
  assert.match(errorBranch, /setStreamState\('reconnecting'\)/);
  assert.doesNotMatch(errorBranch, /setTasks\(|nodeUnresponsive|Notification/);
});

test('任务流打开不等于恢复：只有当前代次收到并应用有效快照才清零退避并标已连接', () => {
  const provider = fs.readFileSync(
    path.join(SRC_ROOT, 'tasks', 'AsyncTasksProvider.tsx'),
    'utf8',
  );
  // 半开或短命连接不会在 open/close 时清零退避；非法帧在解析处返回，同样不会触发恢复
  assert.doesNotMatch(provider, /ws\.onopen\s*=/);
  assert.equal((provider.match(/setStreamState\('live'\)/g) ?? []).length, 1);
  assert.equal((provider.match(/setStreamError\(null\)/g) ?? []).length, 1);
  assert.equal((provider.match(/reconnectAttemptRef\.current = 0;/g) ?? []).length, 2);

  const snapshotStart = provider.indexOf("if (frame.type === 'snapshot')");
  const snapshotEnd = provider.indexOf("} else if (frame.type === 'task')");
  assert.ok(snapshotStart > 0 && snapshotEnd > snapshotStart);
  const snapshotBranch = provider.slice(snapshotStart, snapshotEnd);
  const applyIndex = snapshotBranch.indexOf('applySnapshot(frame.items, frame.nextBefore);');
  const resetIndex = snapshotBranch.indexOf('reconnectAttemptRef.current = 0;');
  const liveIndex = snapshotBranch.indexOf("setStreamState('live');");
  const clearIndex = snapshotBranch.indexOf('setStreamError(null);');
  assert.ok(applyIndex >= 0, '有效快照必须先应用任务列表');
  assert.ok(resetIndex > applyIndex, '应用有效快照后才清零重连退避');
  assert.ok(liveIndex > applyIndex, '应用有效快照后才标记已连接');
  assert.ok(clearIndex > applyIndex, '应用有效快照后才清除流错误');
  assert.match(snapshotBranch, /setRequestError\(null\);/);

  // 连接关闭安排下一次退避，尝试计数在未取得有效快照前递增
  assert.match(
    provider,
    /ws\.onclose = \(\) => \{[\s\S]*?scheduleReconnect\(\);/,
  );
  assert.match(
    provider,
    /reconnectAttemptRef\.current \+= 1;[\s\S]*?window\.setTimeout\(connect, delay\);/,
  );

  // 普通 REST 刷新成功只清请求错误，不能顺手清掉流错误或把流标成已连接
  const refreshStart = provider.indexOf('const refresh = useCallback');
  const refreshEnd = provider.indexOf('const submitReleaseOccupancy', refreshStart);
  const refreshSource = provider.slice(refreshStart, refreshEnd);
  assert.match(refreshSource, /setRequestError\(null\);/);
  assert.doesNotMatch(refreshSource, /setStreamError\(null\)|setStreamState\('live'\)/);

  const applyStart = provider.indexOf('const applySnapshot = useCallback');
  const applyEnd = provider.indexOf('const applyReleasedTask', applyStart);
  assert.doesNotMatch(provider.slice(applyStart, applyEnd), /set(?:Request|Stream)?Error\(null\)/);
  assert.match(provider, /const error = streamError \?\? requestError;/);
});

test('任务抽屉、完整列表与详情接线节点提示，不把最后已知百分比显示为当前', () => {
  const read = (...parts) => fs.readFileSync(path.join(SRC_ROOT, ...parts), 'utf8');
  const drawer = read('tasks', 'AsyncTasksDrawer.tsx');
  const page = read('pages', 'TasksPage.tsx');
  const detail = read('components', 'TaskDetailModal.tsx');

  for (const source of [drawer, page, detail]) {
    assert.match(source, /NODE_UNRESPONSIVE_TEXT/);
    assert.match(source, /isTaskNodeUnresponsive\(/);
    assert.match(source, /taskProgressIndeterminate\(/);
    assert.match(source, /indeterminate/);
    assert.match(source, /aria-label=\{[\s\S]*?节点无响应/);
  }
  assert.match(
    drawer,
    /const progressUnknown = taskProgressIndeterminate\(task, percent\);/,
  );
  assert.doesNotMatch(drawer, /const progressUnknown = percent === undefined && active;/);
  assert.match(
    drawer,
    /nodeUnresponsive \? \(\s*<p className=\{`\$\{styles\.cardDetail\} \$\{styles\.cardDetailWarning\}`\}>\s*\{NODE_UNRESPONSIVE_TEXT\}/,
  );
  assert.match(page, /const indeterminate = taskProgressIndeterminate\(record, percent\);/);
  assert.match(
    page,
    /if \(nodeUnresponsive\) \{[\s\S]*?<Progress\s+indeterminate[\s\S]*?\{NODE_UNRESPONSIVE_TEXT\}/
  );
  assert.match(
    detail,
    /const progressUnknown = taskProgressIndeterminate\(task, percent\);/,
  );
  assert.match(
    detail,
    /nodeUnresponsive \? \(\s*<Typography\.Text type="warning" size="small">\s*\{NODE_UNRESPONSIVE_TEXT\}/,
  );
  assert.match(drawer, /\{nodeUnresponsive \? `最后已知：\$\{detailText\}` : detailText\}/);
  assert.match(page, /\{nodeUnresponsive \? `最后已知：\$\{msg\}` : msg\}/);
  assert.match(detail, /\{nodeUnresponsive \? '最后已知进度说明' : '进度说明'\}/);
});

test('任务更新时间按 UTC RFC3339Nano 纳秒时刻比较，不按字符串长度或毫秒截断', () => {
  const whole = '2026-12-25T10:00:00Z';
  assert.equal(compareTaskUpdatedAt(whole, '2026-12-25T10:00:00.000000000Z'), 0);
  assert.equal(compareTaskUpdatedAt('2026-12-25T10:00:00.1Z', '2026-12-25T10:00:00.100000000Z'), 0);
  assert.equal(compareTaskUpdatedAt('2026-12-25T10:00:00.123000Z', '2026-12-25T10:00:00.123Z'), 0);
  assert.equal(compareTaskUpdatedAt('2026-12-25T10:00:00.000000001Z', whole), 1);
  assert.equal(compareTaskUpdatedAt(whole, '2026-12-25T10:00:00.000000001Z'), -1);
  // 同一毫秒内纳秒不同也必须区分
  assert.equal(
    compareTaskUpdatedAt('2026-12-25T10:00:00.123456789Z', '2026-12-25T10:00:00.123456788Z'),
    1,
  );
  assert.equal(
    compareTaskUpdatedAt('2026-12-25T10:00:00.123456788Z', '2026-12-25T10:00:00.123456789Z'),
    -1,
  );
  assert.equal(compareTaskUpdatedAt('2026-12-25T10:00:00.999999999Z', '2026-12-25T10:00:01Z'), -1);
  for (const invalid of [
    'not-a-time',
    '2026-12-25T24:00:00Z',
    '2026-02-30T10:00:00Z',
    '2026-12-25T10:00:00.1234567890Z',
  ]) {
    assert.equal(compareTaskUpdatedAt(invalid, whole), null);
  }
  assert.equal(
    isTaskUpdatedEarlier(
      { updatedAt: '2026-12-25T10:00:00.000000001Z' },
      { updatedAt: '2026-12-25T10:00:00.000000002Z' },
    ),
    true,
  );
  assert.equal(
    isTaskUpdatedEarlier({ updatedAt: whole }, { updatedAt: '2026-12-25T10:00:00.000Z' }),
    false,
  );
  assert.equal(isTaskUpdatedEarlier({ updatedAt: 'bad' }, { updatedAt: whole }), false);
});

test('同号旧任务不覆盖新进度或恢复字段，新快照与更新帧两个方向都按 updatedAt 保留新记录', () => {
  const older = sampleTask({
    id: 61,
    type: 'steam.install',
    status: 'running',
    progress: 10,
    message: '正在下载游戏',
    nodeUnresponsive: true,
    updatedAt: '2026-12-25T10:00:10.099999999Z',
  });
  const recovered = sampleTask({
    id: 61,
    type: 'steam.install',
    status: 'running',
    progress: 25,
    message: '正在下载游戏（25/100 字节）',
    updatedAt: '2026-12-25T10:00:10.100Z',
  });
  const latest = sampleTask({
    ...recovered,
    progress: 40,
    message: '正在下载游戏（40/100 字节）',
    updatedAt: '2026-12-25T10:00:10.100000001Z',
  });
  const equalAlt = sampleTask({
    ...recovered,
    progress: 28,
    message: '正在下载游戏（28/100 字节）',
    updatedAt: '2026-12-25T10:00:10.100000000Z',
  });

  // 新快照应用后到达的旧缓冲帧不得覆盖，也不得把同状态恢复字段改回无响应
  const snapshot = upsertTaskList([], recovered);
  assert.equal('nodeUnresponsive' in snapshot[0], false);
  const afterOldFrame = upsertTaskList(snapshot, older);
  assert.equal(afterOldFrame, snapshot);
  assert.equal(afterOldFrame[0], recovered);
  assert.equal('nodeUnresponsive' in afterOldFrame[0], false);
  assert.equal(afterOldFrame[0].progress, 25);

  // REST 响应与请求期间 WS 更新合并：旧帧不能覆盖新结果；反向的新状态可纠正旧帧
  assert.equal(mergeConcurrentTaskUpdates(snapshot, new Map([[61, older]]))[0], recovered);
  assert.equal(upsertTaskList([older], recovered)[0], recovered);
  assert.equal('nodeUnresponsive' in upsertTaskList([older], recovered)[0], false);
  assert.equal(upsertTaskList([recovered], latest)[0], latest);

  // 旧翻页不得覆盖；更新的翻页记录可替换；同一时刻替代表达不视为更旧，翻页则保留已有
  assert.equal(mergeTaskPage(snapshot, [older])[0], recovered);
  assert.equal(mergeTaskPage(snapshot, [latest])[0], latest);
  assert.equal(upsertTaskList([recovered], equalAlt)[0], equalAlt);
  assert.equal(mergeTaskPage([recovered], [equalAlt])[0], recovered);

  // 同状态恢复/迟到的旧错误字段均不产生重复失败、中断或入队通知
  assert.equal(classifyTaskNotification('running', older), null);
  assert.equal(classifyTaskNotification('running', recovered), null);
  assert.equal(classifyTaskNotification('running', equalAlt), null);
});

test('迟到较旧快照不回退同号新记录，但快照成员、删除与游标仍以快照为准', () => {
  const recovered = sampleTask({
    id: 71,
    status: 'running',
    progress: 60,
    message: '恢复后的进度',
    updatedAt: '2026-12-25T10:00:20.2Z',
  });
  const notInSnapshot = sampleTask({
    id: 72,
    status: 'running',
    updatedAt: '2026-12-25T10:00:20.2Z',
  });
  const staleSnapshotItem = sampleTask({
    id: 71,
    status: 'running',
    progress: 20,
    message: '正在下载游戏',
    nodeUnresponsive: true,
    updatedAt: '2026-12-25T10:00:20.1Z',
  });
  const snapshotOnly = sampleTask({
    id: 70,
    status: 'queued',
    updatedAt: '2026-12-25T10:00:20.15Z',
  });

  const merged = mergeSnapshotTasks([staleSnapshotItem, snapshotOnly], [recovered, notInSnapshot]);
  // 重叠同号保留新记录和已恢复状态；不因时间比较丢掉快照独有成员或加回快照缺席成员
  assert.deepEqual(merged.map((item) => item.id), [71, 70]);
  assert.equal(merged[0], recovered);
  assert.equal('nodeUnresponsive' in merged[0], false);
  assert.equal(merged[0].progress, 60);
  assert.equal(merged[1], snapshotOnly);
  assert.equal(merged.some((item) => item.id === 72), false);
  assert.equal(classifyTaskNotification('running', merged[0]), null);

  const provider = fs.readFileSync(
    path.join(SRC_ROOT, 'tasks', 'AsyncTasksProvider.tsx'),
    'utf8',
  );
  const incoming = provider.slice(
    provider.indexOf('const applyIncomingTask = useCallback'),
    provider.indexOf('const applySnapshot = useCallback'),
  );
  const earlierIndex = incoming.indexOf('isTaskUpdatedEarlier(incoming, currentTask)');
  const knownIndex = incoming.indexOf('knownStatusRef.current.set(incoming.id, incoming.status)');
  const refreshIndex = incoming.indexOf('refreshUpdatesRef.current?.set(incoming.id, incoming)');
  const notifyIndex = incoming.indexOf('emitNotification(incoming, prev)');
  assert.ok(earlierIndex >= 0 && earlierIndex < refreshIndex);
  assert.ok(earlierIndex < knownIndex && knownIndex < notifyIndex, '过滤必须发生在改 known 状态和通知之前');

  const snapshot = provider.slice(
    provider.indexOf('const applySnapshot = useCallback'),
    provider.indexOf('const applyReleasedTask = useCallback'),
  );
  assert.match(snapshot, /items = mergeSnapshotTasks\(items, tasksRef\.current\);/);
  assert.ok(snapshot.indexOf('mergeSnapshotTasks') < snapshot.indexOf('knownStatusRef.current = nextMap'));
  assert.match(snapshot, /commitTasks\(items\);\s*setNextBefore\(cursor\);/);
  assert.doesNotMatch(snapshot, /return;|continue;/);
});
