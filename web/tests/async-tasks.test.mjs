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
  mergeConcurrentTaskUpdates,
  mergeTaskPage,
  parseTaskStreamEvent,
  releaseOccupancyAllowed,
  releaseReceiptMatches,
  retainedTaskDetail,
  TASKS_RELEASED_EVENT,
  taskErrorMeta,
  taskProgressView,
  taskStatusMeta,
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
  assert.equal(classifyTaskNotification('running', succeeded)?.level, 'success');
  assert.equal(classifyTaskNotification('running', failed)?.level, 'error');
  assert.match(classifyTaskNotification('running', failed)?.detail ?? '', /端口占用/);
  assert.equal(classifyTaskNotification('running', interrupted)?.level, 'warning');
  assert.equal(classifyTaskNotification('running', interrupted)?.title, '异步任务已中断');
  assert.equal(classifyTaskNotification(undefined, interrupted)?.title, '异步任务已中断');
  assert.equal(taskStatusMeta('interrupted').label, '已中断');
  assert.equal(taskStatusMeta('needsReview').label, 'needsReview');
  assert.equal(taskErrorMeta('interrupted').title, '中断说明');
  assert.equal(taskErrorMeta('failed').title, '失败原因');

  // 秒级完成的任务首次即到达终态时直接弹出结果通知
  assert.equal(classifyTaskNotification(undefined, succeeded)?.level, 'success');
  assert.equal(classifyTaskNotification(undefined, failed)?.level, 'error');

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
