/**
 * 上传真实进度（P0）与批量受理后后台查证（P1）的局部回归：
 * 节点字节核对、按字节加权、零/跳过/矛盾边界、可控时钟下的并发 PUT、慢查询单飞、
 * PUT 结束即时核对与预算隔离、后台降频、查询失败重试、受理即返回、查证预算与写锁保留。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  assessTicketSample,
  describeItemProgress,
  formatByteQuantity,
  parseByteCount,
  uploadBatchPhaseMeta,
  uploadBatchProgress,
  uploadBatchProgressText,
  uploadBatchSummary,
  uploadItemMeta,
  uploadStateMeta,
} from '../src/pages/instances/detail/files/uploadProgress.ts';
import {
  UploadStepError,
  abandonUploadBatch,
  blockedUploadBatch,
  interruptUploadBatch,
  pendingUploadBatch,
  preflightFailureBatch,
  preflightUploadBatch,
  runUploadBatch,
  uploadBatchSummary as flowSummary,
} from '../src/pages/instances/detail/files/uploadFlow.ts';
import {
  buildUploadPlan,
  orderUploadEntries,
  resolveUpload,
  uploadPreviewItems,
} from '../src/pages/instances/detail/files/uploadModel.ts';
import { isTerminalStatus } from '../src/pages/instances/detail/files/batchModel.ts';
import {
  BatchNotSubmittedError,
  acceptBatch,
  createDirectoryRefreshGate,
  directoryMayHaveChanged,
  executionRequest,
  holdWriteLockAfterBudget,
  legacyReceiptForDisplay,
  previewFollowup,
  shouldRefreshAfterReceipt,
  submitBatch,
  trackBatch,
} from '../src/pages/instances/detail/files/batchFlow.ts';

const ID = '11111111-2222-4333-8444-555555555555';
const PREVIEW_ID = '22222222-2222-4222-8222-222222222222';
const EXEC_ID = '33333333-3333-4333-8333-333333333333';
const tick = () => new Promise((resolve) => setImmediate(resolve));

function manualClock() {
  let now = 0;
  let nextId = 1;
  let hidden = false;
  const timers = new Map();
  const listeners = new Set();
  const clock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    isHidden: () => hidden,
    onVisibilityChange: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  async function flush() {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    await tick();
  }
  async function advance(ms) {
    const target = now + ms;
    await flush();
    for (;;) {
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, timer] = due;
      timers.delete(id);
      now = Math.max(now, timer.at);
      timer.fn();
      await flush();
    }
    now = target;
    await flush();
  }
  function setHidden(value) {
    hidden = value;
    for (const listener of [...listeners]) listener();
  }
  return { clock, advance, setHidden, flush, pending: () => timers.size };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sizedFile(name, size) {
  const file = new File([new Uint8Array(Math.min(size, 16))], name);
  Object.defineProperty(file, 'size', { value: size });
  return file;
}

const fileEntry = (path, size = 1) => ({ kind: 'file', path, file: sizedFile(path.split('/').pop(), size) });
const completed = (extra = {}) => ({ id: 'op', status: 'completed', conflicts: [], results: [], ...extra });
const planOf = (entries, receipt) => buildUploadPlan(entries, [{ items: uploadPreviewItems(entries), receipt }]);
const resolutionOf = (entries) => resolveUpload(planOf(entries, completed()), new Map());

function makeTransport(sizes, overrides = {}) {
  const calls = { prepare: [], tickets: [], puts: [], status: [] };
  const ticketPath = new Map();
  const settled = new Map();
  let active = true;
  const transport = {
    calls,
    settled,
    setActive(value) {
      active = value;
    },
    active: () => active,
    prepareDirectories: async (items) => {
      calls.prepare.push(items.map((item) => item.path));
      return {
        id: 'dirs',
        receipt: { id: 'dirs', status: 'completed', conflicts: [], results: items.map((_, index) => ({ index, status: 'completed' })) },
      };
    },
    issueTicket: async (path) => {
      if (overrides.rejectTicket && overrides.rejectTicket(path)) {
        calls.tickets.push({ path, id: 'rejected' });
        throw new UploadStepError('目标已存在，未覆盖', true);
      }
      const id = `t-${calls.tickets.length + 1}`;
      calls.tickets.push({ path, id });
      ticketPath.set(id, path);
      settled.set(id, false);
      return { id, url: `https://node/${id}`, expiresAt: 'later', route: 'proxy' };
    },
    putFile: async (ticket, file) => {
      calls.puts.push(ticket.id);
      try {
        if (overrides.putFile) await overrides.putFile(ticket, file, transport);
      } finally {
        settled.set(ticket.id, true);
      }
    },
    ticketStatus: async (id) => {
      calls.status.push({ id, path: ticketPath.get(id), putSettled: settled.get(id) });
      if (overrides.ticketStatus) return overrides.ticketStatus(id, ticketPath.get(id), sizes[ticketPath.get(id)] ?? 1, transport);
      return { status: 'completed', bytesTransferred: String(sizes[ticketPath.get(id)] ?? 1) };
    },
  };
  return transport;
}

function item(overrides = {}) {
  return { path: 'a', kind: 'file', state: 'uploading', stage: 'sending', message: '', replace: false, size: '100', ...overrides };
}

/* ---------------- P0：进度核对与展示 ---------------- */

test('P0 字节核对：按原票 bytesTransferred 与本地 File.size，有 totalSize 时交叉核对', () => {
  assert.equal(parseByteCount('0'), 0n);
  assert.equal(parseByteCount('00'), 0n);
  assert.equal(parseByteCount('9007199254740993'), 9007199254740993n);
  for (const bad of ['', '-1', '1.5', '12x', ' 1', null, undefined, {}, 1.5, -1, Number.NaN]) {
    assert.equal(parseByteCount(bad), null, `${String(bad)} 不应被当作合法字节数`);
  }
  assert.equal(formatByteQuantity(1024n), '1.0 KiB');

  const ok = assessTicketSample({ status: 'running', bytesTransferred: '50', totalSize: '100' }, 100);
  assert.equal(ok.bytes, 50n);
  assert.equal(ok.total, 100n);
  assert.equal(ok.issue, null);
  assert.equal(ok.trustedCompleted, false);

  const complete = assessTicketSample({ status: 'completed', bytesTransferred: '100', totalSize: '100' }, '100');
  assert.equal(complete.terminal, true);
  assert.equal(complete.trustedCompleted, true);
  assert.equal(complete.issue, null);

  const zero = assessTicketSample({ status: 'completed', bytesTransferred: '0', totalSize: '0' }, 0);
  assert.equal(zero.zero, true);
  assert.equal(zero.trustedCompleted, true);

  // 节点说完成但字节不够：不能报成功
  const short = assessTicketSample({ status: 'completed', bytesTransferred: '90' }, 100);
  assert.equal(short.terminal, true);
  assert.equal(short.trustedCompleted, false);
  assert.match(short.issue, /已完成.*不一致/);

  // totalSize 与本地大小不一致、bytes 超过本地大小、坏值都只提示，不当作可信完成
  for (const [sample, size, pattern] of [
    [{ status: 'running', bytesTransferred: '50', totalSize: '200' }, 100, /总大小.*不一致/],
    [{ status: 'running', bytesTransferred: '120' }, 100, /超过本地文件大小/],
    [{ status: 'running', bytesTransferred: 'abc' }, 100, /已写入字节数无法识别/],
    [{ status: 'running', bytesTransferred: '50', totalSize: 'x' }, 100, /总大小无法识别/],
    [{ status: 'completed', bytesTransferred: '100', totalSize: '200' }, 100, /总大小.*不一致/],
  ]) {
    const assessed = assessTicketSample(sample, size);
    assert.ok(assessed.issue !== null && pattern.test(assessed.issue), `${JSON.stringify(sample)} 应命中 ${pattern}`);
    assert.equal(assessed.trustedCompleted, false);
  }
});

test('P0 整批按实际字节加权，不平均百分比；跳过/排除/目录/未发送不计字节', () => {
  const items = [
    item({ path: 'a', bytes: '50', size: '100' }),
    item({ path: 'b', state: 'pending', stage: 'pending', size: '300' }),
    item({ path: 'zero', bytes: '0', size: '0' }),
    item({ path: 'skip', state: 'skipped', stage: 'skipped', size: undefined }),
    item({ path: 'gone', state: 'excluded', stage: 'excluded', size: undefined }),
    item({ path: 'dir', kind: 'directory', state: 'pending', stage: 'pending', size: undefined }),
  ];
  const progress = uploadBatchProgress(items);
  assert.equal(progress.mode, 'determinate');
  assert.equal(progress.written, 50n);
  assert.equal(progress.total, 400n);
  assert.equal(progress.percent, 12); // 50/400=12.5%，不是 (50%+0+0)/3
  assert.equal(progress.totalFiles, 3);
  assert.equal(progress.zeroByteFiles, 1);
  assert.equal(progress.skipped, 1);
  assert.equal(progress.excluded, 1);
  assert.equal(progress.directories, 1);
  assert.equal(progress.confirmedFiles, 0);

  // 单文件进度
  const single = describeItemProgress(item({ path: 'a', bytes: '50', size: '100' }));
  assert.equal(single.mode, 'determinate');
  assert.equal(single.percent, 50);
  assert.equal(single.showBar, true);
  assert.match(single.text, /50 B \/ 100 B/);
  assert.match(uploadBatchProgressText({ id: 'b', directory: '', phase: 'transferring', items }), /50 B \/ 400 B（12%）/);
  assert.doesNotMatch(uploadBatchProgressText({ id: 'b', directory: '', phase: 'transferring', items }), /completed|running|needsReview|pending/);
});

test('P0 零字节、总量不明与计数矛盾不伪造百分比；部分失败单列', () => {
  // 仅零字节：不计算 0/0 百分比；节点确认后计入已确认文件数
  const zeroOnly = [item({ path: 'zero', state: 'completed', stage: 'completed', bytes: '0', size: '0' })];
  const zeroProgress = uploadBatchProgress(zeroOnly);
  assert.equal(zeroProgress.mode, 'indeterminate');
  assert.equal(zeroProgress.percent, null);
  assert.equal(zeroProgress.confirmedFiles, 1);
  assert.equal(zeroProgress.totalFiles, 1);
  assert.match(uploadBatchProgressText({ id: 'z', directory: '', phase: 'done', items: zeroOnly }), /零字节|暂无可计算字节/);
  const zeroItem = describeItemProgress(item({ path: 'zero', state: 'uploading', stage: 'confirming', bytes: '0', size: '0', putDone: true }));
  assert.equal(zeroItem.mode, 'indeterminate');
  assert.equal(zeroItem.percent, null);
  assert.match(zeroItem.text, /零字节文件，等待节点确认/);

  // 总量不明（本地大小无法识别）或矛盾：模式为待核查，不给百分比
  const badSize = describeItemProgress(item({ path: 'x', size: 'n/a', bytes: '10' }));
  assert.equal(badSize.mode, 'issue');
  assert.equal(badSize.percent, null);
  const mismatch = [item({ path: 'a', bytes: '50', size: '100', issue: '节点报告的总大小 200 B 与本地文件大小 100 B 不一致' })];
  const mismatchProgress = uploadBatchProgress(mismatch);
  assert.equal(mismatchProgress.mode, 'issue');
  assert.equal(mismatchProgress.percent, null);
  assert.equal(mismatchProgress.issue, true);
  assert.match(uploadBatchProgressText({ id: 'm', directory: '', phase: 'transferring', items: mismatch }), /计数待核查/);
  assert.match(describeItemProgress(mismatch[0]).text, /不一致/);

  // 字节超过本地大小由批级再次拦截
  const over = uploadBatchProgress([item({ path: 'a', bytes: '120', size: '100' })]);
  assert.equal(over.mode, 'issue');
  assert.equal(over.percent, null);

  // 部分失败：已尝试发送的文件仍计入分母，失败单列，不把整批写成成功
  const partial = [
    item({ path: 'ok', state: 'completed', stage: 'completed', bytes: '100', size: '100' }),
    item({ path: 'bad', state: 'failed', stage: 'failed', bytes: '40', size: '100' }),
    item({ path: 'rejected', state: 'failed', stage: 'failed', size: '500', notSent: true }),
    item({ path: 'blocked', state: 'blocked', stage: 'blocked', message: '未执行' }),
  ];
  const partialProgress = uploadBatchProgress(partial);
  assert.equal(partialProgress.mode, 'determinate');
  assert.equal(partialProgress.percent, 70); // 140/200，被拒未发送的 500 不计入分母
  assert.equal(partialProgress.failedFiles, 1);
  assert.equal(partialProgress.confirmedFiles, 1);
  const summary = uploadBatchSummary({ id: 'p', directory: '', phase: 'done', ended: 'finished', items: partial });
  assert.match(summary, /未完成 2 项/);
  assert.match(summary, /完成 1 项/);
  assert.match(summary, /未执行 1 项/);
  assert.match(summary, /节点确认写入 140 B \/ 200 B/);
});

test('P0 阶段与条目文案区分预检、冲突、准备目录、签票、发送、等待确认与结束', () => {
  const entries = orderUploadEntries([fileEntry('a.txt', 10)]);
  const preflight = preflightUploadBatch('b', '', entries);
  assert.equal(preflight.phase, 'preflight');
  assert.equal(uploadBatchPhaseMeta(preflight).label, '预检中');
  assert.equal(preflight.items[0].state, 'pending');

  const deciding = { ...preflight, phase: 'deciding' };
  assert.equal(uploadBatchPhaseMeta(deciding).label, '等待冲突决定');
  assert.equal(uploadBatchPhaseMeta(deciding).tone, 'amber');

  const resolution = resolutionOf(entries);
  const registering = pendingUploadBatch('b', '', resolution, 'registering');
  assert.equal(uploadBatchPhaseMeta(registering).label, '登记上传批次');
  assert.equal(registering.items[0].size, '10');
  assert.equal(pendingUploadBatch('b', '', resolution, 'preparing').phase, 'preparing');

  assert.equal(uploadItemMeta({ state: 'uploading', stage: 'issuing' }).label, '申请票据');
  assert.equal(uploadItemMeta({ state: 'uploading', stage: 'sending' }).label, '发送中');
  assert.equal(uploadItemMeta({ state: 'uploading', stage: 'confirming' }).label, '等待节点确认');
  assert.equal(uploadItemMeta({ state: 'completed', stage: 'completed' }).label, '已完成');
  assert.deepEqual(uploadStateMeta('needsReview'), { label: '待核查', tone: 'amber' });

  const proxyBuffering = describeItemProgress(item({ bytes: '0', size: '100', route: 'proxy' }));
  assert.match(proxyBuffering.text, /等待节点接收/);
  const bytesFull = describeItemProgress(item({ bytes: '100', size: '100', stage: 'sending' }));
  assert.equal(bytesFull.percent, 100);
  assert.match(bytesFull.text, /字节已齐.*等待节点确认/);
  const sentWaiting = describeItemProgress(item({ bytes: '40', size: '100', stage: 'confirming', putDone: true }));
  assert.match(sentWaiting.text, /等待节点确认/);

  // 本地阶段快照：预检失败/取消/中断都明确且不伪造成功
  const failedPlan = buildUploadPlan(entries, [{ items: uploadPreviewItems(entries), receipt: { id: 'p', status: 'failed', conflicts: [], results: [] } }]);
  const failedBatch = preflightFailureBatch('b', '', entries, failedPlan.excludedRoots);
  assert.equal(failedBatch.items[0].state, 'excluded');
  assert.equal(failedBatch.ended, 'blocked');
  const cancelled = abandonUploadBatch(registering, '已取消');
  assert.equal(cancelled.ended, 'cancelled');
  assert.equal(cancelled.items[0].state, 'blocked');
  const interrupted = interruptUploadBatch(
    { ...registering, phase: 'transferring', items: [item({ path: 'a.txt', ticketId: 't-1', bytes: '4', size: '10', attempted: true })] },
    '工作目录版本已变化',
  );
  assert.equal(interrupted.ended, 'interrupted');
  assert.equal(interrupted.items[0].state, 'needsReview');
  assert.equal(interrupted.items[0].bytes, '4');
  assert.match(interrupted.items[0].message, /原票据 t-1/);
  const blocked = blockedUploadBatch('b', '', resolution, '未登记');
  assert.equal(blocked.items[0].notSent, true);
  assert.equal(flowSummary(blocked), uploadBatchSummary(blocked));
});

/* ---------------- P0：真实交错与可控时钟 ---------------- */

test('P0 两个 PUT 同时在途：各自按原票采样，批次按字节加权，结束后各自收尾且不重复派发', async () => {
  const { clock, advance, flush } = manualClock();
  const entries = [fileEntry('a.bin', 100), fileEntry('b.bin', 300)];
  const sizes = { 'a.bin': 100, 'b.bin': 300 };
  const putA = deferred();
  const putB = deferred();
  const seen = { 'a.bin': 0, 'b.bin': 0 };
  const transport = makeTransport(sizes, {
    putFile: async (ticket) => {
      if (ticket.id === 't-1') await putA.promise;
      else await putB.promise;
    },
    ticketStatus: async (id, path, size, self) => {
      seen[path] += 1;
      if (self.settled.get(id)) return { status: 'completed', bytesTransferred: String(size), totalSize: String(size) };
      if (path === 'a.bin') return { status: 'running', bytesTransferred: seen[path] === 1 ? '20' : seen[path] === 2 ? '60' : '80', totalSize: '100' };
      return { status: 'running', bytesTransferred: seen[path] === 1 ? '0' : '150', totalSize: '300' };
    },
  });
  const snapshots = [];
  const run = runUploadBatch('two', '', resolutionOf(entries), transport, (snapshot) => snapshots.push(snapshot), { concurrency: 2, clock });
  await flush();
  assert.deepEqual(transport.calls.tickets.map((ticket) => ticket.path), ['a.bin', 'b.bin']);
  assert.deepEqual(transport.calls.puts, ['t-1', 't-2']);
  assert.equal(transport.calls.status.length, 0);

  await advance(499);
  assert.equal(transport.calls.status.length, 0);
  await advance(1);
  assert.equal(transport.calls.status.length, 2);
  assert.ok(transport.calls.status.every((call) => call.putSettled === false));
  let progress = uploadBatchProgress(snapshots[snapshots.length - 1].items);
  assert.equal(progress.written, 20n);
  assert.equal(progress.total, 400n);
  assert.equal(progress.percent, 5);
  assert.equal(progress.confirmedFiles, 0);

  await advance(1000);
  assert.equal(transport.calls.status.length, 4);
  progress = uploadBatchProgress(snapshots[snapshots.length - 1].items);
  assert.equal(progress.written, 210n);
  assert.equal(progress.percent, 52); // 210/400=52.5%，不是两项百分比平均

  // b 的 PUT 先结束：立即按原票核对到 completed；a 仍在途继续采样
  putB.resolve();
  await flush();
  assert.ok(transport.calls.status.some((call) => call.id === 't-2' && call.putSettled === true));
  let latest = snapshots[snapshots.length - 1];
  assert.equal(latest.items.find((entry) => entry.path === 'b.bin').state, 'completed');
  assert.equal(latest.items.find((entry) => entry.path === 'a.bin').state, 'uploading');
  progress = uploadBatchProgress(latest.items);
  assert.equal(progress.written, 360n);
  assert.equal(progress.percent, 90);
  assert.equal(progress.confirmedFiles, 1);

  await advance(1000);
  progress = uploadBatchProgress(snapshots[snapshots.length - 1].items);
  assert.equal(progress.written, 380n);
  assert.equal(progress.percent, 95);

  putA.resolve();
  const final = await run;
  assert.equal(final.phase, 'done');
  assert.deepEqual(final.items.map((entry) => [entry.path, entry.state, entry.bytes]), [
    ['a.bin', 'completed', '100'],
    ['b.bin', 'completed', '300'],
  ]);
  progress = uploadBatchProgress(final.items);
  assert.equal(progress.percent, 100);
  assert.equal(progress.confirmedFiles, 2);
  assert.equal(transport.calls.tickets.length, 2);
  assert.equal(transport.calls.puts.length, 2);
  assert.equal(transport.calls.puts.filter((id) => id === 't-1').length, 1);
  assert.equal(transport.calls.puts.filter((id) => id === 't-2').length, 1);
  // 每个票据任意时刻最多一个查询在途（此处由顺序调用与 putSettled 标记验证没有重复终态查询）
  assert.equal(transport.calls.status.filter((call) => call.id === 't-2' && call.putSettled).length, 1);
  assert.equal(transport.calls.status.filter((call) => call.id === 't-1' && call.putSettled).length, 1);
});

test('P0 慢查询不叠加；PUT 结束合并旧 running 采样后立刻新查，不等下个间隔', async () => {
  const { clock, advance, flush } = manualClock();
  const entries = [fileEntry('slow.bin', 100)];
  const put = deferred();
  const slowFirst = deferred();
  let calls = 0;
  const transport = makeTransport({ 'slow.bin': 100 }, {
    putFile: async () => {
      await put.promise;
    },
    ticketStatus: async () => {
      calls += 1;
      if (calls === 1) return slowFirst.promise;
      return { status: 'completed', bytesTransferred: '100', totalSize: '100' };
    },
  });
  const snapshots = [];
  const run = runUploadBatch('slow', '', resolutionOf(entries), transport, (snapshot) => snapshots.push(snapshot), {
    clock,
    finalIntervalMs: 60_000,
  });
  await flush();
  await advance(500);
  assert.equal(transport.calls.status.length, 1);
  assert.equal(transport.calls.status[0].putSettled, false);

  // 查询很慢：继续等待 5 秒也不能叠加第二次查询
  await advance(5000);
  assert.equal(transport.calls.status.length, 1);

  // PUT 在慢查询仍在途时结束：不并发发第二个查询，先合并等待在途结果
  put.resolve();
  await flush();
  assert.equal(transport.calls.status.length, 1);

  // 合并到的是 PUT 结束前发出的 running 采样：未终态必须立刻新查一次（finalIntervalMs 设为 60s 验证不等待）
  slowFirst.resolve({ status: 'running', bytesTransferred: '30', totalSize: '100' });
  await flush();
  assert.equal(transport.calls.status.length, 2);
  assert.equal(transport.calls.status[1].putSettled, true);
  const final = await run;
  assert.equal(final.items[0].state, 'completed');
  assert.equal(final.items[0].bytes, '100');
  // 旧采样只显示过 30 B，随后终态 100 B，不回退
  const states = snapshots.map((snapshot) => snapshot.items[0]);
  assert.ok(states.some((entry) => entry.state === 'uploading' && entry.bytes === '30'));
  assert.equal(states[states.length - 1].state, 'completed');
  assert.equal(states[states.length - 1].bytes, '100');
  assert.equal(transport.calls.puts.length, 1);
  assert.equal(transport.calls.tickets.length, 1);
});

test('P0 PUT 结束立即核对：即使下一次在途采样还很远；长 PUT 不消耗结束后的终态核对预算', async () => {
  const { clock, advance, flush } = manualClock();
  const entries = [fileEntry('long.bin', 100)];
  const put = deferred();
  const transport = makeTransport({ 'long.bin': 100 }, {
    putFile: async () => {
      await put.promise;
    },
    ticketStatus: async (id, path, size, self) => {
      if (!self.settled.get(id)) {
        const inFlight = self.calls.status.filter((call) => !call.putSettled).length;
        return { status: 'running', bytesTransferred: String(Math.min(90, inFlight * 10)), totalSize: '100' };
      }
      const finalCalls = self.calls.status.filter((call) => call.putSettled).length;
      return finalCalls < 3 ? { status: 'running', bytesTransferred: '90', totalSize: '100' } : { status: 'completed', bytesTransferred: '100', totalSize: '100' };
    },
  });
  const run = runUploadBatch('long', '', resolutionOf(entries), transport, () => {}, { clock, maxTicketPolls: 3, finalIntervalMs: 1000 });
  await flush();
  // 在途采样：500ms 首查，之后每 1000ms，共 6 次（远多于终态预算 3 次）
  await advance(5500);
  const inFlightCalls = transport.calls.status.filter((call) => !call.putSettled).length;
  assert.equal(inFlightCalls, 6);
  const beforePut = transport.calls.status.length;
  put.resolve();
  await flush();
  // PUT 结束立刻核对第一次，不等待下一个在途采样或 finalIntervalMs
  assert.equal(transport.calls.status.length, beforePut + 1);
  assert.equal(transport.calls.status[beforePut].putSettled, true);
  await advance(1000);
  assert.equal(transport.calls.status.length, beforePut + 2);
  await advance(1000);
  const final = await run;
  assert.equal(final.items[0].state, 'completed');
  assert.equal(transport.calls.status.filter((call) => call.putSettled).length, 3);
  assert.equal(transport.calls.status.length, beforePut + 3);
  assert.equal(transport.calls.puts.length, 1);
});

test('P0 终态核对预算只算 PUT 之后：在途采样再多，结束后仍按 maxTicketPolls 核对并保留原票待核查', async () => {
  const { clock, advance, flush } = manualClock();
  const entries = [fileEntry('never.bin', 100)];
  const put = deferred();
  const transport = makeTransport({ 'never.bin': 100 }, {
    putFile: async () => {
      await put.promise;
    },
    ticketStatus: async (id, path, size, self) =>
      self.settled.get(id)
        ? { status: 'running', bytesTransferred: '90', totalSize: '100' }
        : { status: 'running', bytesTransferred: '20', totalSize: '100' },
  });
  const run = runUploadBatch('never', '', resolutionOf(entries), transport, () => {}, { clock, maxTicketPolls: 3, finalIntervalMs: 1000 });
  await flush();
  await advance(3500); // 在途 500、1500、2500、3500 共 4 次
  assert.equal(transport.calls.status.filter((call) => !call.putSettled).length, 4);
  put.resolve();
  await flush();
  await advance(1000);
  await advance(1000);
  const final = await run;
  assert.equal(transport.calls.status.filter((call) => call.putSettled).length, 3);
  assert.equal(final.items[0].state, 'needsReview');
  assert.equal(final.items[0].ticketId, 't-1');
  assert.match(final.items[0].message, /尚未确认完成.*已写入 90 B \/ 100 B.*原票据 t-1.*重传需手动操作/);
  assert.equal(final.items[0].bytes, '90');
  assert.equal(transport.calls.puts.length, 1);
});

test('P0 终态优先于迟到采样：PUT 未结束先到 completed，后续 running 采样不回退状态与字节', async () => {
  const { clock, advance, flush } = manualClock();
  const entries = [fileEntry('done.bin', 100)];
  const put = deferred();
  let calls = 0;
  const transport = makeTransport({ 'done.bin': 100 }, {
    putFile: async () => {
      await put.promise;
    },
    ticketStatus: async () => {
      calls += 1;
      return calls === 1
        ? { status: 'completed', bytesTransferred: '100', totalSize: '100', message: '节点已确认传输完成' }
        : { status: 'running', bytesTransferred: '40', totalSize: '100' };
    },
  });
  const snapshots = [];
  const run = runUploadBatch('latch', '', resolutionOf(entries), transport, (snapshot) => snapshots.push(snapshot), { clock });
  await flush();
  await advance(500);
  let latest = snapshots[snapshots.length - 1];
  assert.equal(latest.items[0].state, 'completed');
  assert.equal(latest.items[0].bytes, '100');
  const completedAt = snapshots.length;
  // 在途继续采样到迟到的 running：不得回退
  await advance(1000);
  assert.ok(transport.calls.status.length >= 2);
  latest = snapshots[snapshots.length - 1];
  assert.equal(latest.items[0].state, 'completed');
  assert.equal(latest.items[0].bytes, '100');
  assert.equal(latest.items[0].stage, 'completed');
  assert.equal(snapshots.slice(completedAt - 1).some((snapshot) => snapshot.items[0].state === 'uploading'), false);
  put.resolve();
  const final = await run;
  assert.equal(final.items[0].state, 'completed');
  assert.equal(final.items[0].bytes, '100');
  assert.equal(transport.calls.puts.length, 1);
});

test('P0 后台降频、回前台立即核对；查询暂时失败不终止在途 PUT，结束后重试并如实待核查', async () => {
  const { clock, advance, setHidden, flush } = manualClock();
  const entries = [fileEntry('bg.bin', 100)];
  const put = deferred();
  const transport = makeTransport({ 'bg.bin': 100 }, {
    putFile: async () => {
      await put.promise;
    },
    ticketStatus: async (id, path, size, self) =>
      self.settled.get(id)
        ? { status: 'completed', bytesTransferred: '100', totalSize: '100' }
        : { status: 'running', bytesTransferred: '10', totalSize: '100' },
  });
  setHidden(true);
  const run = runUploadBatch('bg', '', resolutionOf(entries), transport, () => {}, { clock, backgroundPollMs: 5000, pollIntervalMs: 1000 });
  await flush();
  await advance(4999);
  assert.equal(transport.calls.status.length, 0);
  await advance(1);
  assert.equal(transport.calls.status.length, 1);
  // 回到前台：打断后台等待，立即核对
  setHidden(false);
  await flush();
  assert.equal(transport.calls.status.length, 2);
  await advance(999);
  assert.equal(transport.calls.status.length, 2);
  await advance(1);
  assert.equal(transport.calls.status.length, 3);
  put.resolve();
  const final = await run;
  assert.equal(final.items[0].state, 'completed');
  assert.equal(transport.calls.puts.length, 1);

  // 查询失败：PUT 不终止；PUT 结束后在预算内重试，仍失败则待核查并保留原票，不报失败/成功
  const { clock: clock2, advance: advance2, flush: flush2 } = manualClock();
  const put2 = deferred();
  const failing = makeTransport({ 'fail.bin': 100 }, {
    putFile: async () => {
      await put2.promise;
    },
    ticketStatus: async () => {
      throw new Error('状态服务暂时不可用');
    },
  });
  const run2 = runUploadBatch('fail', '', resolutionOf([fileEntry('fail.bin', 100)]), failing, () => {}, {
    clock: clock2,
    maxTicketPolls: 3,
    finalIntervalMs: 1000,
  });
  await flush2();
  await advance2(500);
  await advance2(1000);
  assert.equal(put2.resolve !== undefined, true);
  assert.equal(failing.calls.status.filter((call) => !call.putSettled).length, 2);
  put2.resolve();
  await flush2();
  await advance2(1000);
  await advance2(1000);
  const final2 = await run2;
  assert.equal(failing.calls.status.filter((call) => call.putSettled).length, 3);
  assert.equal(final2.items[0].state, 'needsReview');
  assert.equal(final2.items[0].ticketId, 't-1');
  assert.match(final2.items[0].message, /按原票据 t-1 查询失败：状态服务暂时不可用；重传需手动操作/);
  assert.equal(failing.calls.puts.length, 1);
});

test('P0 单文件旧路径、零字节、跳过/排除、签票被拒不发送：共用同一实际进度且不派发未发送项', async () => {
  const { clock, advance, flush } = manualClock();
  // 单文件（旧节点单文件不建目录、不登记批次）：一次签票、一次 PUT、在途采样 + 终态核对
  const singlePut = deferred();
  const single = makeTransport({ 'legacy.bin': 40 }, {
    putFile: async () => {
      await singlePut.promise;
    },
    ticketStatus: async (id, path, size, self) =>
      self.settled.get(id)
        ? { status: 'completed', bytesTransferred: '40', totalSize: '40' }
        : { status: 'running', bytesTransferred: '16', totalSize: '40' },
  });
  const snapshots = [];
  const run = runUploadBatch('legacy-single', '', resolutionOf([fileEntry('legacy.bin', 40)]), single, (snapshot) => snapshots.push(snapshot), {
    clock,
  });
  await flush();
  assert.deepEqual(single.calls.prepare, []);
  assert.equal(single.calls.tickets.length, 1);
  assert.equal(single.calls.puts.length, 1);
  await advance(500);
  let latest = snapshots[snapshots.length - 1];
  assert.equal(latest.items[0].stage, 'sending');
  assert.equal(latest.items[0].bytes, '16');
  assert.equal(uploadBatchProgress(latest.items).percent, 40);
  singlePut.resolve();
  const finalSingle = await run;
  assert.equal(finalSingle.items[0].state, 'completed');
  assert.equal(uploadBatchProgress(finalSingle.items).percent, 100);
  assert.equal(single.calls.tickets.length, 1);
  assert.equal(single.calls.puts.length, 1);

  // 混合：零字节、跳过、排除、目录、以及签票被拒（明确未发送）都不混入已发送字节
  const entries = orderUploadEntries([
    fileEntry('ok.bin', 100),
    fileEntry('zero.bin', 0),
    fileEntry('skip.bin', 50),
    fileEntry('gone.bin', 70),
    fileEntry('rejected.bin', 500),
    { kind: 'directory', path: 'empty' },
  ]);
  const plan = planOf(entries, completed());
  let resolution = resolveUpload(plan, new Map());
  // 手工将 skip.bin 设为跳过、gone.bin 设为排除，模拟决策后的计划
  resolution = {
    ...resolution,
    items: resolution.items.map((entry) =>
      entry.entry.path === 'skip.bin'
        ? { ...entry, state: 'skip', reason: '「skip.bin」已选择跳过' }
        : entry.entry.path === 'gone.bin'
          ? { ...entry, state: 'excluded', reason: '预检未确认' }
          : entry,
    ),
  };
  const mixed = makeTransport({ 'ok.bin': 100, 'zero.bin': 0 }, {
    rejectTicket: (path) => path === 'rejected.bin',
  });
  const finalMixed = await runUploadBatch('mixed', '', resolution, mixed, () => {}, { clock });
  assert.deepEqual(mixed.calls.puts.sort(), ['t-1', 't-3']);
  const rejected = finalMixed.items.find((entry) => entry.path === 'rejected.bin');
  assert.equal(rejected.state, 'failed');
  assert.equal(rejected.notSent, true);
  assert.equal(finalMixed.items.find((entry) => entry.path === 'skip.bin').state, 'skipped');
  assert.equal(finalMixed.items.find((entry) => entry.path === 'gone.bin').state, 'excluded');
  assert.equal(finalMixed.items.find((entry) => entry.path === 'zero.bin').state, 'completed');
  assert.equal(finalMixed.items.find((entry) => entry.path === 'ok.bin').state, 'completed');
  const progress = uploadBatchProgress(finalMixed.items);
  assert.equal(progress.totalFiles, 2); // ok.bin 与 zero.bin；被拒的 rejected.bin 明确未发送不计
  assert.equal(progress.total, 100n);
  assert.equal(progress.written, 100n);
  assert.equal(progress.percent, 100);
  assert.equal(progress.confirmedFiles, 2);
  assert.equal(progress.zeroByteFiles, 1);
  assert.equal(progress.skipped, 1);
  assert.equal(progress.excluded, 1);
  assert.equal(progress.directories, 1);
  // 签票被拒属于明确未发送，不进入批级已尝试分母；摘要仍如实单列未完成项
  assert.equal(progress.failedFiles, 0);
  assert.match(uploadBatchSummary(finalMixed), /未完成 1 项/);
});

test('P0 传输状态暂时返回 needsReview：在途不停止采样、不固定终态，结束后仍能核对到 completed', async () => {
  // needsReview 可能是面板临时未能核实（后续仍会 completed），不作为终态锁定
  const pendingReview = assessTicketSample({ status: 'needsReview', bytesTransferred: '40', totalSize: '100' }, 100);
  assert.equal(pendingReview.terminal, false);
  assert.equal(pendingReview.trustedCompleted, false);
  assert.equal(pendingReview.issue, null);

  // 在途：第一次采样暂时 needsReview，后续采样 completed；PUT 未结束也应继续采样并转为完成
  const { clock, advance, flush } = manualClock();
  const entries = [fileEntry('review.bin', 100)];
  const put = deferred();
  let calls = 0;
  const transport = makeTransport({ 'review.bin': 100 }, {
    putFile: async () => {
      await put.promise;
    },
    ticketStatus: async () => {
      calls += 1;
      if (calls === 1) return { status: 'needsReview', bytesTransferred: '40', totalSize: '100', message: '传输结果未核实；请查询原编号，不要另行上传' };
      return { status: 'completed', bytesTransferred: '100', totalSize: '100', message: '节点已确认传输完成' };
    },
  });
  const snapshots = [];
  const run = runUploadBatch('review', '', resolutionOf(entries), transport, (snapshot) => snapshots.push(snapshot), { clock, finalIntervalMs: 60_000 });
  await flush();
  await advance(500);
  let latest = snapshots[snapshots.length - 1];
  assert.equal(latest.items[0].state, 'uploading');
  assert.equal(latest.items[0].bytes, '40');
  assert.match(latest.items[0].message, /继续按原票据 t-1 核对/);
  assert.equal(uploadBatchProgress(latest.items).percent, 40);
  await advance(1000);
  assert.equal(transport.calls.status.length, 2);
  latest = snapshots[snapshots.length - 1];
  assert.equal(latest.items[0].state, 'completed');
  assert.equal(latest.items[0].bytes, '100');
  put.resolve();
  const final = await run;
  assert.equal(final.items[0].state, 'completed');
  assert.equal(transport.calls.puts.length, 1);
  assert.equal(transport.calls.tickets.length, 1);

  // PUT 结束后：连续两次暂时 needsReview，不提前收尾，第三次 completed 仍能核对成功
  const { clock: clock2, advance: advance2, flush: flush2 } = manualClock();
  const put2 = deferred();
  let settledCalls = 0;
  const afterPut = makeTransport({ 'after.bin': 100 }, {
    putFile: async () => {
      await put2.promise;
    },
    ticketStatus: async (id, path, size, self) => {
      if (!self.settled.get(id)) return { status: 'running', bytesTransferred: '50', totalSize: '100' };
      settledCalls += 1;
      if (settledCalls <= 2) return { status: 'needsReview', bytesTransferred: '80', totalSize: '100', message: '传输结果未核实；请查询原编号，不要另行上传' };
      return { status: 'completed', bytesTransferred: '100', totalSize: '100' };
    },
  });
  const snapshots2 = [];
  const run2 = runUploadBatch('after', '', resolutionOf([fileEntry('after.bin', 100)]), afterPut, (snapshot) => snapshots2.push(snapshot), {
    clock: clock2,
    maxTicketPolls: 4,
    finalIntervalMs: 1000,
  });
  await flush2();
  await advance2(500); // 在途 running
  put2.resolve();
  await flush2(); // 结束后第 1 次：needsReview
  let latest2 = snapshots2[snapshots2.length - 1];
  assert.equal(latest2.items[0].state, 'uploading');
  assert.equal(latest2.items[0].stage, 'confirming');
  await advance2(1000); // 第 2 次：needsReview
  latest2 = snapshots2[snapshots2.length - 1];
  assert.equal(latest2.items[0].state, 'uploading');
  await advance2(1000); // 第 3 次：completed
  const final2 = await run2;
  assert.equal(final2.items[0].state, 'completed');
  assert.equal(final2.items[0].bytes, '100');
  assert.equal(settledCalls, 3);
  assert.equal(afterPut.calls.puts.length, 1);

  // 预算内始终暂时 needsReview：结束时如实待核查，保留原票，不报失败也不重传
  const { clock: clock3, advance: advance3, flush: flush3 } = manualClock();
  const put3 = deferred();
  const neverVerified = makeTransport({ 'hold.bin': 100 }, {
    putFile: async () => {
      await put3.promise;
    },
    ticketStatus: async (id, path, size, self) =>
      self.settled.get(id)
        ? { status: 'needsReview', bytesTransferred: '80', totalSize: '100', message: '传输结果未核实；请查询原编号，不要另行上传' }
        : { status: 'running', bytesTransferred: '20', totalSize: '100' },
  });
  const run3 = runUploadBatch('hold', '', resolutionOf([fileEntry('hold.bin', 100)]), neverVerified, () => {}, {
    clock: clock3,
    maxTicketPolls: 2,
    finalIntervalMs: 1000,
  });
  await flush3();
  put3.resolve();
  await flush3();
  await advance3(1000);
  const final3 = await run3;
  assert.equal(neverVerified.calls.status.filter((call) => call.putSettled).length, 2);
  assert.equal(final3.items[0].state, 'needsReview');
  assert.equal(final3.items[0].ticketId, 't-1');
  assert.match(final3.items[0].message, /原票据 t-1 核对/);
  assert.match(final3.items[0].message, /重传需手动操作/);
  assert.equal(neverVerified.calls.puts.length, 1);
  assert.equal(neverVerified.calls.tickets.length, 1);
});

/* ---------------- P1：受理、查证预算、导航与刷新 ---------------- */

function batchTransport(overrides = {}) {
  const calls = { posts: [], gets: [], activeGets: 0, maxActiveGets: 0 };
  let active = true;
  const { status: statusOverride, ...rest } = overrides;
  const transport = {
    calls,
    setActive(value) {
      active = value;
    },
    active: () => active,
    submit: async (value) => {
      calls.posts.push(value);
      return { id: value.requestId, status: 'running', conflicts: [], results: [] };
    },
    ...rest,
    status: async (id) => {
      calls.gets.push(id);
      calls.activeGets += 1;
      calls.maxActiveGets = Math.max(calls.maxActiveGets, calls.activeGets);
      try {
        if (statusOverride) return await statusOverride(id, calls);
        return { id, status: 'running', conflicts: [], results: [] };
      } finally {
        calls.activeGets -= 1;
      }
    },
  };
  return transport;
}

const requestOf = (overrides = {}) => ({
  requestId: ID,
  scopeVersion: 'scope-1',
  action: 'extract',
  items: [{ path: 'a.zip', target: 'a', format: 'zip' }],
  ...overrides,
});

test('P1 受理即返回：POST 一次，pending/running 不跟随；回执不明只立即 GET 原号一次', async () => {
  const running = batchTransport();
  const accepted = await acceptBatch(requestOf({ preview: true }), running);
  assert.equal(accepted.status, 'running');
  assert.equal(running.calls.posts.length, 1);
  assert.equal(running.calls.gets.length, 0);

  const terminal = batchTransport({
    submit: async (value) => {
      terminal.calls.posts.push(value);
      return { id: value.requestId, status: 'completed', conflicts: [], results: [{ index: 0, status: 'completed' }] };
    },
  });
  const done = await acceptBatch(requestOf(), terminal);
  assert.equal(done.status, 'completed');
  assert.deepEqual(terminal.calls.gets, []);

  // POST 回执丢失：只按原号读回一次，不重复 POST
  const recovered = batchTransport({
    submit: async (value) => {
      recovered.calls.posts.push(value);
      throw new Error('连接中断');
    },
    status: async (id) => {
      return { id, status: 'running', conflicts: [], results: [] };
    },
  });
  const reread = await acceptBatch(requestOf(), recovered);
  assert.equal(reread.status, 'running');
  assert.equal(recovered.calls.posts.length, 1);
  assert.deepEqual(recovered.calls.gets, [ID]);

  // POST 与立即读回都失败：返回 null 交给后续按原号跟踪，不重发 POST
  const unknown = batchTransport({
    submit: async (value) => {
      unknown.calls.posts.push(value);
      throw new Error('超时');
    },
    status: async () => {
      throw new Error('查询失败');
    },
  });
  assert.equal(await acceptBatch(requestOf(), unknown), null);
  assert.equal(unknown.calls.posts.length, 1);
  assert.equal(unknown.calls.gets.length, 1);

  // 明确拒绝：抛 BatchNotSubmittedError 保留原因，不读回
  const rejection = new Error('作用域已变化');
  const rejected = batchTransport({
    submit: async (value) => {
      rejected.calls.posts.push(value);
      throw rejection;
    },
  });
  await assert.rejects(acceptBatch(requestOf(), rejected, { isRejected: (error) => error === rejection }), (error) => {
    return error instanceof BatchNotSubmittedError && error.cause === rejection;
  });
  assert.equal(rejected.calls.gets.length, 0);

  // 校验不通过：不提交
  const invalid = batchTransport();
  await assert.rejects(acceptBatch(requestOf({ requestId: 'bad' }), invalid), BatchNotSubmittedError);
  assert.equal(invalid.calls.posts.length, 0);

  // 兼容：submitBatch 仍跟随到终态
  let polls = 0;
  const legacyFollow = batchTransport({
    status: async (id) => {
      polls += 1;
      return { id, status: polls >= 2 ? 'completed' : 'running', conflicts: [], results: [] };
    },
  });
  const followed = await submitBatch(requestOf(), legacyFollow, { wait: async () => {} });
  assert.equal(followed.status, 'completed');
  assert.equal(legacyFollow.calls.posts.length, 1);
  assert.ok(legacyFollow.calls.gets.length >= 2);
});

test('P1 查证预算按总时长：首查立即，随后 200/500/1000ms 再每 2s；慢查询不叠加，终态停止', async () => {
  const { clock, advance, flush } = manualClock();
  const times = [];
  const receipts = [];
  const running = batchTransport({
    status: async (id) => {
      times.push(clock.now());
      return { id, status: 'running', conflicts: [], results: [] };
    },
  });
  const tracker = trackBatch(ID, 1, running, { clock, budgetMs: 5000, onReceipt: (receipt) => receipts.push(receipt) });
  await flush();
  assert.deepEqual(times, [0]);
  await advance(199);
  assert.deepEqual(times, [0]);
  await advance(1);
  assert.deepEqual(times, [0, 200]);
  await advance(499);
  assert.deepEqual(times, [0, 200]);
  await advance(1);
  assert.deepEqual(times, [0, 200, 700]);
  await advance(999);
  await advance(1);
  await advance(1999);
  await advance(1);
  assert.deepEqual(times, [0, 200, 700, 1700, 3700]);
  await advance(5000);
  const result = await tracker.promise;
  assert.equal(result.reason, 'budget');
  assert.equal(result.receipt.status, 'running');
  assert.deepEqual(times, [0, 200, 700, 1700, 3700]);
  assert.equal(running.calls.posts.length, 0);
  assert.equal(receipts.length, 5);

  // 慢查询占满预算：同一时刻只有一个查询在途，不叠加，也不因次数重新放行
  const { clock: clock2, advance: advance2, flush: flush2 } = manualClock();
  const slow = deferred();
  const slowTransport = batchTransport({
    status: async (id) => {
      return slow.promise;
    },
  });
  const slowTracker = trackBatch(ID, 1, slowTransport, { clock: clock2, budgetMs: 3000 });
  await flush2();
  assert.equal(slowTransport.calls.gets.length, 1);
  await advance2(3000);
  assert.equal(slowTransport.calls.gets.length, 1);
  assert.equal(slowTransport.calls.maxActiveGets, 1);
  slow.resolve({ id: ID, status: 'running', conflicts: [], results: [] });
  await flush2();
  const slowResult = await slowTracker.promise;
  assert.equal(slowResult.reason, 'budget');
  assert.equal(slowTransport.calls.gets.length, 1);

  // 终态即停止：不再调度后续查询
  const { clock: clock3, advance: advance3, flush: flush3 } = manualClock();
  let count = 0;
  const terminalTransport = batchTransport({
    status: async (id) => {
      count += 1;
      return { id, status: count >= 2 ? 'completed' : 'running', conflicts: [], results: [] };
    },
  });
  const terminalTracker = trackBatch(ID, 1, terminalTransport, { clock: clock3, budgetMs: 60_000 });
  await flush3();
  await advance3(200);
  const terminalResult = await terminalTracker.promise;
  assert.equal(terminalResult.reason, 'terminal');
  assert.equal(terminalResult.receipt.status, 'completed');
  await advance3(20_000);
  assert.equal(terminalTransport.calls.gets.length, 2);
});

test('P1 查询失败与回执不符不当作终态；按预算重试，stop 后迟到响应不再回调', async () => {
  const { clock, advance, flush } = manualClock();
  let attempts = 0;
  const flaky = batchTransport({
    status: async (id) => {
      attempts += 1;
      if (attempts === 1) throw new Error('查询失败');
      if (attempts === 2) return { id: 'other', status: 'completed' };
      return { id, status: 'completed', conflicts: [], results: [{ index: 0, status: 'completed' }] };
    },
  });
  const tracker = trackBatch(ID, 1, flaky, { clock, budgetMs: 5000 });
  await flush();
  await advance(200);
  await advance(500);
  const result = await tracker.promise;
  assert.equal(result.reason, 'terminal');
  assert.equal(result.receipt.id, ID);
  assert.equal(flaky.calls.gets.length, 3);
  assert.equal(flaky.calls.posts.length, 0);

  // stop：停止调度并丢弃迟到响应；不调用取消或重放
  const { clock: clock2, advance: advance2, flush: flush2 } = manualClock();
  const late = deferred();
  const receipts = [];
  const stopping = batchTransport({
    status: async (id) => {
      return late.promise;
    },
  });
  const stopTracker = trackBatch(ID, 1, stopping, { clock: clock2, budgetMs: 60_000, onReceipt: (receipt) => receipts.push(receipt) });
  await flush2();
  assert.equal(stopping.calls.gets.length, 1);
  stopTracker.stop();
  late.resolve({ id: ID, status: 'completed', conflicts: [], results: [] });
  await flush2();
  const stopped = await stopTracker.promise;
  assert.equal(stopped.reason, 'inactive');
  assert.deepEqual(receipts, []);
  await advance2(10_000);
  assert.equal(stopping.calls.gets.length, 1);
  assert.equal(stopping.calls.posts.length, 0);

  // 手动核对与在途查询合并为同一请求
  const { clock: clock3, flush: flush3 } = manualClock();
  const shared = deferred();
  const merging = batchTransport({
    status: async (id) => {
      return shared.promise;
    },
  });
  const mergeTracker = trackBatch(ID, 1, merging, { clock: clock3, budgetMs: 60_000 });
  await flush3();
  const manual = mergeTracker.checkNow();
  await flush3();
  assert.equal(merging.calls.gets.length, 1);
  shared.resolve({ id: ID, status: 'completed', conflicts: [], results: [{ index: 0, status: 'completed' }] });
  const [manualResult, trackResult] = await Promise.all([manual, mergeTracker.promise]);
  assert.equal(manualResult.receipt.status, 'completed');
  assert.equal(trackResult.reason, 'terminal');
  assert.equal(merging.calls.gets.length, 1);
});

test('P1 预检后续、目录刷新合并与写锁保留规则', () => {
  const completedReceipt = { id: ID, status: 'completed', conflicts: [], results: [{ index: 0, status: 'completed' }] };
  const conflictReceipt = { ...completedReceipt, conflicts: [{ index: 0, path: 'a/x', revision: 'r1', canReplace: true }] };
  // 未确认/未终态只等待，不执行；作用域或窗口失效即停止，即使回执可信完成
  assert.equal(previewFollowup(null, true), 'wait');
  assert.equal(previewFollowup({ ...completedReceipt, status: 'running' }, true), 'wait');
  assert.equal(previewFollowup({ ...completedReceipt, status: 'pending' }, true), 'wait');
  assert.equal(previewFollowup(completedReceipt, true), 'execute');
  assert.equal(previewFollowup(conflictReceipt, true), 'conflicts');
  assert.equal(previewFollowup({ ...completedReceipt, status: 'failed' }, true), 'stop');
  assert.equal(previewFollowup({ ...completedReceipt, status: 'needsReview' }, true), 'stop');
  assert.equal(previewFollowup({ ...completedReceipt, results: [{ index: 0, status: 'failed' }] }, true), 'stop');
  assert.equal(previewFollowup(completedReceipt, false), 'stop');
  assert.equal(previewFollowup(conflictReceipt, false), 'stop');
  assert.equal(previewFollowup(null, false), 'stop');

  // 只有原目录仍可见、非预检、终态且可能改动内容时才刷新；同一原号只刷新一次
  assert.equal(directoryMayHaveChanged(null), false);
  assert.equal(directoryMayHaveChanged({ ...completedReceipt, status: 'running' }), false);
  assert.equal(directoryMayHaveChanged(completedReceipt), true);
  assert.equal(directoryMayHaveChanged({ ...completedReceipt, status: 'failed', results: [{ index: 0, status: 'completed' }, { index: 1, status: 'failed' }] }), true);
  assert.equal(directoryMayHaveChanged({ ...completedReceipt, status: 'failed', results: [{ index: 0, status: 'failed' }] }), false);
  assert.equal(directoryMayHaveChanged({ ...completedReceipt, status: 'needsReview', results: [{ index: 0, status: 'needsReview' }] }), false);

  const base = { id: ID, preview: false, directory: 'dir', currentDirectory: 'dir', live: true, receipt: completedReceipt };
  assert.equal(shouldRefreshAfterReceipt(base), true);
  assert.equal(shouldRefreshAfterReceipt({ ...base, preview: true }), false);
  assert.equal(shouldRefreshAfterReceipt({ ...base, currentDirectory: 'other' }), false);
  assert.equal(shouldRefreshAfterReceipt({ ...base, live: false }), false);
  assert.equal(shouldRefreshAfterReceipt({ ...base, receipt: { ...completedReceipt, status: 'running' } }), false);
  assert.equal(shouldRefreshAfterReceipt({ ...base, alreadyRefreshed: new Set([ID]) }), false);

  const gate = createDirectoryRefreshGate();
  assert.equal(gate.allow(base), true);
  assert.equal(gate.allow(base), false);
  assert.equal(gate.allow({ ...base, id: 'op-2', currentDirectory: 'elsewhere' }), false);
  assert.equal(gate.allow({ ...base, id: 'op-2', currentDirectory: 'dir' }), true);
  assert.equal(gate.allow({ ...base, id: 'op-2', currentDirectory: 'dir' }), false);

  // 旧节点单项回执补齐展示项，不改变编号与状态
  const legacyDone = legacyReceiptForDisplay({ id: ID, status: 'completed', conflicts: [], results: [], message: '操作已完成' }, 1);
  assert.deepEqual(legacyDone.results, [{ index: 0, status: 'completed' }]);
  assert.equal(legacyDone.id, ID);
  const legacyFailed = legacyReceiptForDisplay({ id: ID, status: 'failed', conflicts: [], results: [], message: '节点失败' }, 1);
  assert.deepEqual(legacyFailed.results, [{ index: 0, status: 'failed', message: '节点失败' }]);
  const legacyRunning = legacyReceiptForDisplay({ id: ID, status: 'running', conflicts: [], results: [] }, 1);
  assert.deepEqual(legacyRunning.results, []);
  const withResults = legacyReceiptForDisplay({ id: ID, status: 'completed', conflicts: [], results: [{ index: 0, status: 'skipped' }] }, 1);
  assert.deepEqual(withResults.results, [{ index: 0, status: 'skipped' }]);

  // 软预算用完：已受理且仍运行的写任务保留写锁；预检、真正未知、终态都不保留
  assert.equal(holdWriteLockAfterBudget({ preview: false, receipt: { ...completedReceipt, status: 'running' } }), true);
  assert.equal(holdWriteLockAfterBudget({ preview: false, receipt: { ...completedReceipt, status: 'pending' } }), true);
  assert.equal(holdWriteLockAfterBudget({ preview: true, receipt: { ...completedReceipt, status: 'running' } }), false);
  assert.equal(holdWriteLockAfterBudget({ preview: false, receipt: null }), false);
  assert.equal(holdWriteLockAfterBudget({ preview: false, receipt: completedReceipt }), false);
  assert.equal(holdWriteLockAfterBudget({ preview: false, receipt: { ...completedReceipt, status: 'failed' } }), false);
});

test('P1 虚拟预检与执行各耗时 100ms：各自受理即返回，后台查证合计 400ms 看到执行终态且各只提交一次', async () => {
  const { clock, advance, flush } = manualClock();
  const ops = new Map();
  const transport = batchTransport({
    submit: async (request) => {
      transport.calls.posts.push(request);
      ops.set(request.requestId, { acceptedAt: clock.now(), preview: request.preview === true });
      return { id: request.requestId, status: 'running', conflicts: [], results: [] };
    },
    status: async (id) => {
      const op = ops.get(id);
      const done = clock.now() - op.acceptedAt >= 100;
      return {
        id,
        status: done ? 'completed' : 'running',
        conflicts: [],
        results: done && !op.preview ? [{ index: 0, status: 'completed' }] : [],
      };
    },
  });

  // 预检：POST 一次，t=0 受理即返回 running；t=0 首查仍运行，t=200 的 200ms 退避查询看到完成
  const previewRequest = requestOf({ requestId: PREVIEW_ID, preview: true });
  const previewAccepted = await acceptBatch(previewRequest, transport);
  assert.equal(previewAccepted.status, 'running');
  assert.equal(clock.now(), 0);
  const previewTracker = trackBatch(PREVIEW_ID, previewRequest.items.length, transport, { clock, budgetMs: 5000 });
  await flush();
  await advance(199);
  assert.equal(transport.calls.posts.length, 1);
  await advance(1);
  const previewResult = await previewTracker.promise;
  assert.equal(previewResult.reason, 'terminal');
  assert.equal(previewResult.receipt.status, 'completed');
  assert.equal(previewFollowup(previewResult.receipt, true), 'execute');
  assert.equal(clock.now(), 200);
  assert.equal(transport.calls.posts.length, 1);

  // 执行：使用预检时捕获的条目与作用域，t=200 POST 一次即返回；t=400 看到执行 completed
  const execRequest = executionRequest('extract', 'scope-1', previewRequest.items, EXEC_ID, []);
  const execAccepted = await acceptBatch(execRequest, transport);
  assert.equal(execAccepted.status, 'running');
  assert.equal(clock.now(), 200);
  let terminalAt = null;
  const execTracker = trackBatch(EXEC_ID, execRequest.items.length, transport, {
    clock,
    budgetMs: 5000,
    onReceipt: (receipt) => {
      if (isTerminalStatus(receipt.status)) terminalAt = clock.now();
    },
  });
  await flush();
  await advance(199);
  assert.equal(terminalAt, null);
  await advance(1);
  const execResult = await execTracker.promise;
  assert.equal(execResult.reason, 'terminal');
  assert.equal(execResult.receipt.status, 'completed');
  assert.deepEqual(execResult.receipt.results, [{ index: 0, status: 'completed' }]);
  assert.equal(terminalAt, 400);
  assert.equal(clock.now(), 400);
  assert.equal(transport.calls.posts.length, 2);
  assert.equal(transport.calls.posts.filter((posted) => posted.preview === true).length, 1);
  assert.equal(transport.calls.posts.filter((posted) => posted.preview !== true).length, 1);
});

test('P1 前端接线：单文件旧路径共用实际进度、无旧上传轮询/中止、状态查询不触发全站加载、写互斥与软预算保锁', () => {
  const sourceOf = (name) => readFileSync(new URL(`../src/pages/instances/detail/files/${name}`, import.meta.url), 'utf8');
  const uploads = sourceOf('useFileUploads.ts');
  const batches = sourceOf('useFileBatches.ts');
  const dialog = sourceOf('FilesDialog.tsx');
  const api = sourceOf('api.ts');
  const http = readFileSync(new URL('../src/api/http.ts', import.meta.url), 'utf8');

  // 旧节点单文件不再走单独的 uploadLegacy/startTransfer 上传分支，而是同一 runUploadResolution
  assert.doesNotMatch(uploads, /uploadLegacy/);
  assert.doesNotMatch(dialog, /uploadLegacy|startTransfer\('upload'|new AbortController\(\)/);
  assert.match(uploads, /await runUploadResolution\(\{[\s\S]*?batchId,\s*token,/);
  // 一次原始 PUT 保留既有凭据与禁止重定向约束，窗口关闭不中止
  assert.match(uploads, /fetch\(ticket\.url, \{ \.\.\.transferUploadInit\(target\), body: file \}\)/);
  // 迟到快照按发起时上下文隔离；换代时批次标记中断而非误报成功
  assert.match(uploads, /if \(!now\.live\.current \|\| !sameUploadContext\(contextOf\(now\), expectedContext\)\) return;\s*upsertBatch\(snapshot\)/);
  assert.match(uploads, /interruptUploadBatch\(batch,/);
  // 批量写入：受理后后台跟踪、预检后续、软预算保锁；没有取消已受理任务的调用
  assert.match(batches, /acceptBatch\(executionRequest\(/);
  assert.match(batches, /trackBatch\(state\.id, state\.items\.length, transport/);
  assert.match(batches, /holdWriteLockAfterBudget\(\{ preview: state\.preview, receipt: last \}\)/);
  assert.match(batches, /previewFollowup\(receipt, active\)/);
  assert.match(batches, /refreshGateRef\.current\.allow\(/);
  assert.match(batches, /runLegacyTracked/);
  assert.doesNotMatch(batches, /cancelOperation|cancelTask|\.cancel\(/);
  // 单文件压缩/解压/删除在旧节点与新节点都不再走旧的 busy 等待
  assert.match(dialog, /runLegacyTracked\(body,/);
  assert.match(dialog, /runDirect\('archive', \[\{ path: source, target: joinPath\(path, name\), format \}\]/);
  // 状态采样静默，不反复触发全站加载提示；提交仍走原请求
  assert.match(api, /operationStatus: \(id: string\) => requestJson<Receipt>\([^\n]+\{ silent: true \}\)/);
  assert.match(api, /transferStatus: \(id: string\) => requestJson<Transfer>\([^\n]+\{ silent: true \}\)/);
  assert.match(http, /if \(init\.silent === true\) \{\s*return executeRequestJson<T>\(path, init\);/);
});
