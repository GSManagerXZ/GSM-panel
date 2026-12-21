/**
 * 批量上传的纯逻辑回归：npm run test:file-upload
 * 覆盖暂存与路径安全、父先子分批、预检合并（整批未确认／逐项失败／祖先冲突去重）、
 * 跳过继承与替换版本、执行编排（先目录后文件、只签一次票、不重传、作用域失效停止）与拖放目录遍历。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  MAX_STAGED_UPLOADS,
  MAX_UPLOAD_FILES,
  buildUploadPlan,
  chooseUploadGroup,
  chunkEntries,
  entriesFromFiles,
  isUnder,
  orderUploadEntries,
  prepareDirectoryItems,
  resolveUpload,
  sameUploadContext,
  stageUpload,
  transferJobs,
  undecidedUploadGroups,
  uploadGroupStatus,
  uploadFileCount,
  uploadLimitExceededMessage,
  uploadLimitMessage,
  uploadPreviewItems,
} from '../src/pages/instances/detail/files/uploadModel.ts';
import {
  UploadStepError,
  blockedUploadBatch,
  createUploadBatch,
  parseUploadBatchReceipt,
  runUploadBatch,
  uploadBatchOpen,
  uploadCounts,
  uploadStateMeta,
} from '../src/pages/instances/detail/files/uploadFlow.ts';
import { browserTreeIo, collectEntryTree, dropCollectBudget } from '../src/pages/instances/detail/files/dropEntries.ts';

const file = (name) => new File(['x'], name);
const withRelative = (name, relative) => {
  const value = file(name);
  Object.defineProperty(value, 'webkitRelativePath', { value: relative });
  return value;
};
const completed = (extra = {}) => ({ id: 'op', status: 'completed', conflicts: [], results: [], ...extra });
const planOf = (entries, receipt) => buildUploadPlan(entries, [{ items: uploadPreviewItems(entries), receipt }]);
const wait = async () => {};

function fakeTransport(overrides = {}) {
  const calls = { prepare: [], prepareChunks: [], tickets: [], puts: [], status: [] };
  let active = true;
  return {
    calls,
    setActive(value) {
      active = value;
    },
    active: () => active,
    prepareDirectories: async (items, chunkIndex) => {
      calls.prepare.push(items.map((item) => item.path));
      calls.prepareChunks.push(chunkIndex);
      return {
        id: 'dirs',
        receipt: { id: 'dirs', status: 'completed', conflicts: [], results: items.map((_, index) => ({ index, status: 'completed' })) },
      };
    },
    issueTicket: async (path, revision) => {
      calls.tickets.push({ path, revision });
      return { id: `t-${calls.tickets.length}`, url: `https://node/${calls.tickets.length}`, expiresAt: 'later' };
    },
    putFile: async (ticket) => {
      calls.puts.push(ticket.id);
    },
    ticketStatus: async (id) => {
      calls.status.push(id);
      return { status: 'completed', bytesTransferred: '1' };
    },
    ...overrides,
  };
}

test('文件选择保留相对目录层级，不安全路径不进入暂存', () => {
  const { entries, rejected } = entriesFromFiles(
    [file('a.txt'), withRelative('b.txt', 'pack/sub/b.txt'), withRelative('c.txt', '../c.txt'), withRelative('d.txt', '/abs/d.txt')],
    'sub',
  );
  assert.deepEqual(entries.map((entry) => entry.path), ['sub/a.txt', 'sub/pack/sub/b.txt']);
  assert.deepEqual(rejected.map((item) => item.name), ['../c.txt', '/abs/d.txt']);
  assert.equal(entries[0].kind, 'file');
});

test('暂存合并：补齐上级目录、同名保留先选、文件与目录互斥', () => {
  const first = stageUpload([], [{ kind: 'file', path: 'p/a.txt', file: file('a.txt') }]);
  assert.deepEqual(first.entries.map((entry) => `${entry.kind}:${entry.path}`), ['directory:p', 'file:p/a.txt']);

  const second = stageUpload(first.entries, [
    { kind: 'file', path: 'p/a.txt', file: file('a.txt') },
    { kind: 'file', path: 'p', file: file('p') },
    { kind: 'file', path: 'p/b/c.txt', file: file('c.txt') },
    { kind: 'directory', path: 'q' },
    { kind: 'file', path: 'q', file: file('q') },
    { kind: 'file', path: '../x', file: file('x') },
  ]);
  assert.deepEqual(second.entries.map((entry) => `${entry.kind}:${entry.path}`), [
    'directory:p',
    'file:p/a.txt',
    'directory:p/b',
    'file:p/b/c.txt',
    'directory:q',
  ]);
  assert.deepEqual(second.duplicates, ['p/a.txt']);
  assert.deepEqual(second.rejected.map((item) => item.name), ['../x', 'p', 'q']);
});

test('暂存上限按条目与上级目录合计，放不下就整条不加入', () => {
  const dirs = (count) => Array.from({ length: count }, (_, i) => ({ kind: 'directory', path: `d${String(i).padStart(4, '0')}` }));
  const fits = stageUpload(dirs(MAX_STAGED_UPLOADS - 3), [{ kind: 'file', path: 'a/b/c.txt', file: file('c.txt') }]);
  assert.equal(fits.entries.length, MAX_STAGED_UPLOADS);
  assert.deepEqual(fits.rejected, []);

  const over = stageUpload(dirs(MAX_STAGED_UPLOADS - 2), [{ kind: 'file', path: 'a/b/c.txt', file: file('c.txt') }]);
  assert.equal(over.entries.length, MAX_STAGED_UPLOADS - 2);
  // 不部分纳入当前分支：a、a/b 都不能出现
  assert.equal(over.entries.some((entry) => entry.path === 'a' || entry.path === 'a/b' || entry.path === 'a/b/c.txt'), false);
  assert.equal(over.rejected.length, 1);
  assert.match(over.rejected[0].reason, /含上级目录/);
});

test('合法文件名 constructor / __proto__ / toString 不会被当成已决定', () => {
  const entries = orderUploadEntries([
    { kind: 'file', path: 'constructor', file: file('constructor') },
    { kind: 'file', path: '__proto__', file: file('__proto__') },
    { kind: 'file', path: 'toString', file: file('toString') },
  ]);
  assert.deepEqual(entries.map((entry) => entry.path), ['__proto__', 'constructor', 'toString']);
  const staged = stageUpload([], entries);
  assert.deepEqual(staged.entries.map((entry) => entry.path), ['__proto__', 'constructor', 'toString']);

  const plan = planOf(
    entries,
    completed({ conflicts: entries.map((entry, index) => ({ index, path: entry.path, revision: `r${index}`, canReplace: true })) }),
  );
  const empty = new Map();
  assert.deepEqual(undecidedUploadGroups(plan, empty).map((group) => group.path), ['__proto__', 'constructor', 'toString']);
  assert.equal(resolveUpload(plan, empty), null);

  const skipped = chooseUploadGroup(plan, empty, plan.groups[1], 'skip', true);
  assert.deepEqual([...skipped].sort(), [['__proto__', 'skip'], ['constructor', 'skip'], ['toString', 'skip']].sort());
  assert.deepEqual(resolveUpload(plan, skipped).items.map((item) => item.state), ['skip', 'skip', 'skip']);
});

test('父先子排序与 64 项分批', () => {
  const entries = [
    { kind: 'file', path: 'a/b/c.txt', file: file('c.txt') },
    { kind: 'directory', path: 'a' },
    { kind: 'file', path: 'a.txt', file: file('a.txt') },
    { kind: 'directory', path: 'a/b' },
  ];
  assert.deepEqual(orderUploadEntries(entries).map((entry) => entry.path), ['a', 'a/b', 'a/b/c.txt', 'a.txt']);
  assert.deepEqual(chunkEntries(Array.from({ length: 130 }, (_, i) => i)).map((chunk) => chunk.length), [64, 64, 2]);
  assert.deepEqual(uploadPreviewItems([{ kind: 'directory', path: 'a' }, { kind: 'file', path: 'a/b', file: file('b') }]), [
    { path: 'a', kind: 'directory' },
    { path: 'a/b', kind: 'file' },
  ]);
  assert.equal(isUnder('a/b', 'a'), true);
  assert.equal(isUnder('ab', 'a'), false);
});

test('预检合并：整批未确认与逐项失败都排除条目及后代，冲突按路径去重', () => {
  const entries = orderUploadEntries([
    { kind: 'file', path: 'a.txt', file: file('a.txt') },
    { kind: 'file', path: 'b.txt', file: file('b.txt') },
    { kind: 'directory', path: 'bad' },
    { kind: 'file', path: 'bad/x.txt', file: file('x.txt') },
    { kind: 'file', path: 'c.txt', file: file('c.txt') },
    { kind: 'directory', path: 'd' },
    { kind: 'file', path: 'd/e.txt', file: file('e.txt') },
    { kind: 'directory', path: 'link' },
    { kind: 'file', path: 'link/l.txt', file: file('l.txt') },
  ]);
  const items = uploadPreviewItems(entries);
  const plan = buildUploadPlan(entries, [
    {
      items: items.slice(0, 3),
      receipt: completed({
        conflicts: [
          { index: 0, path: 'a.txt', revision: 'r1', canReplace: true },
          { index: 1, path: 'b.txt', revision: 'r1', canReplace: true },
          { index: 1, path: 'b.txt', revision: 'r2', canReplace: true },
        ],
      }),
    },
    { items: items.slice(3, 6), receipt: null, error: '预检未完成（failed）' },
    {
      items: items.slice(6),
      receipt: completed({
        results: [{ index: 1, status: 'failed', message: '无法核对链接' }],
        conflicts: [{ index: 0, path: 'd', revision: 'r3', canReplace: false }],
      }),
    },
  ]);

  assert.equal(plan.trusted, true);
  // 未确认批里的目录 d、失败条目 link 及其后代都被排除；bad 本身在可信批里，仍可建目录
  assert.deepEqual([...plan.excludedRoots.keys()], ['bad/x.txt', 'c.txt', 'd', 'link']);
  // 同路径版本不一致只能跳过；被排除分支下的冲突不再需要决定
  assert.deepEqual(plan.groups.map((group) => [group.path, group.canReplace, group.revision]), [
    ['a.txt', true, 'r1'],
    ['b.txt', false, 'r1'],
  ]);

  const first = plan.groups[0];
  const second = plan.groups[1];
  const initial = new Map();
  assert.equal(chooseUploadGroup(plan, initial, second, 'replace', false), initial);
  const replaceAll = chooseUploadGroup(plan, initial, first, 'replace', true);
  assert.deepEqual([...replaceAll], [['a.txt', 'replace']]);
  assert.equal(resolveUpload(plan, replaceAll), null);

  const resolution = resolveUpload(plan, chooseUploadGroup(plan, replaceAll, second, 'skip', false));
  assert.deepEqual(
    resolution.items.map((item) => [item.entry.path, item.state]),
    [
      ['a.txt', 'replace'],
      ['b.txt', 'skip'],
      ['bad', 'keep'],
      ['bad/x.txt', 'excluded'],
      ['c.txt', 'excluded'],
      ['d', 'excluded'],
      ['d/e.txt', 'excluded'],
      ['link', 'excluded'],
      ['link/l.txt', 'excluded'],
    ],
  );
  assert.equal(resolution.items[0].revision, 'r1');
  assert.deepEqual(transferJobs(resolution).map((job) => [job.path, job.replace, job.revision]), [['a.txt', true, 'r1']]);
  assert.deepEqual(prepareDirectoryItems(resolution), [{ path: 'bad', kind: 'directory' }]);
});

test('没有任何可信预检时不生成可执行计划', () => {
  const entries = [{ kind: 'file', path: 'a.txt', file: file('a.txt') }];
  const plan = buildUploadPlan(entries, [{ items: uploadPreviewItems(entries), receipt: { id: 'op', status: 'failed', conflicts: [], results: [] } }]);
  assert.equal(plan.trusted, false);
  assert.equal(plan.excludedRoots.get('a.txt'), '预检未完成（failed）');
});

test('预检未确认的块给出原预检编号', () => {
  const entries = orderUploadEntries([{ kind: 'file', path: 'a.txt', file: file('a.txt') }, { kind: 'file', path: 'b.txt', file: file('b.txt') }]);
  const items = uploadPreviewItems(entries);
  const plan = buildUploadPlan(entries, [
    { items: items.slice(0, 1), receipt: completed(), requestId: 'prev-1' },
    { items: items.slice(1), receipt: null, requestId: 'prev-2' },
  ]);
  assert.equal(plan.excludedRoots.has('a.txt'), false);
  assert.match(plan.excludedRoots.get('b.txt'), /预检结果未确认，预检编号 prev-2/);

  const rejected = buildUploadPlan(entries, [{ items, receipt: null, requestId: 'prev-3', error: '预检被拒绝' }]);
  assert.match(rejected.excludedRoots.get('a.txt'), /预检被拒绝，预检编号 prev-3/);
});

test('跳过祖先即跳过整分支，被挡住的后代冲突不再逐个询问', () => {
  const entries = orderUploadEntries([
    { kind: 'directory', path: 'd' },
    { kind: 'file', path: 'd/e.txt', file: file('e.txt') },
    { kind: 'file', path: 'd/f.txt', file: file('f.txt') },
    { kind: 'file', path: 'x.txt', file: file('x.txt') },
  ]);
  const plan = planOf(
    entries,
    completed({
      conflicts: [
        { index: 0, path: 'd', revision: 'r', canReplace: false },
        { index: 1, path: 'd', revision: 'r', canReplace: false },
        { index: 2, path: 'd', revision: 'r', canReplace: false },
        { index: 3, path: 'x.txt', revision: 'rx', canReplace: true },
      ],
    }),
  );
  assert.deepEqual(plan.groups.map((group) => [group.path, group.canReplace, group.reported.length]), [
    ['d', false, 3],
    ['x.txt', true, 1],
  ]);

  let choices = chooseUploadGroup(plan, new Map(), plan.groups[0], 'skip', false);
  assert.equal(uploadGroupStatus(plan, choices, plan.groups[0]), 'skip');
  assert.deepEqual(undecidedUploadGroups(plan, choices).map((group) => group.path), ['x.txt']);
  choices = chooseUploadGroup(plan, choices, plan.groups[1], 'replace', false);
  const resolution = resolveUpload(plan, choices);
  assert.deepEqual(resolution.items.map((item) => [item.entry.path, item.state]), [
    ['d', 'skip'],
    ['d/e.txt', 'skip'],
    ['d/f.txt', 'skip'],
    ['x.txt', 'replace'],
  ]);
  assert.deepEqual(prepareDirectoryItems(resolution), []);
  assert.deepEqual(transferJobs(resolution).map((job) => job.path), ['x.txt']);
  assert.deepEqual(resolution.skippedRoots, ['d']);
});

test('执行：先父先子建目录再签票；替换带预检版本，跳过与排除不签票', async () => {
  const entries = orderUploadEntries([
    { kind: 'directory', path: 'p' },
    { kind: 'directory', path: 'p/q' },
    { kind: 'file', path: 'p/q/a.txt', file: file('a.txt') },
    { kind: 'file', path: 'p/b.txt', file: file('b.txt') },
    { kind: 'file', path: 'skip.txt', file: file('skip.txt') },
    { kind: 'file', path: 'gone.txt', file: file('gone.txt') },
  ]);
  const plan = planOf(
    entries,
    completed({
      conflicts: [
        { index: 4, path: 'p/q/a.txt', revision: 'rev-a', canReplace: true },
        { index: 5, path: 'skip.txt', revision: 'rev-s', canReplace: true },
      ],
      results: [{ index: 0, status: 'failed', message: '无法核对' }],
    }),
  );
  let choices = chooseUploadGroup(plan, new Map(), plan.groups.find((group) => group.path === 'p/q/a.txt'), 'replace', false);
  choices = chooseUploadGroup(plan, choices, plan.groups.find((group) => group.path === 'skip.txt'), 'skip', false);
  const resolution = resolveUpload(plan, choices);

  const transport = fakeTransport();
  const snapshots = [];
  const batch = await runUploadBatch('b1', 'sub', resolution, transport, (value) => snapshots.push(value), { concurrency: 2, wait });

  assert.deepEqual(transport.calls.prepare, [['p', 'p/q']]);
  assert.deepEqual(
    [...transport.calls.tickets].sort((a, b) => a.path.localeCompare(b.path)).map((ticket) => [ticket.path, ticket.revision]),
    [['p/b.txt', undefined], ['p/q/a.txt', 'rev-a']],
  );
  assert.deepEqual([...transport.calls.puts].sort(), ['t-1', 't-2']);
  assert.deepEqual(
    batch.items.map((item) => [item.path, item.state]),
    [
      ['gone.txt', 'excluded'],
      ['p', 'completed'],
      ['p/b.txt', 'completed'],
      ['p/q', 'completed'],
      ['p/q/a.txt', 'completed'],
      ['skip.txt', 'skipped'],
    ],
  );
  assert.equal(batch.phase, 'done');
  assert.equal(uploadCounts(batch.items).completed, 4);

  // 每次快照独立：旧批次的进度不会被后续状态改写
  const fileState = (value) => value.items.find((item) => item.path === 'p/b.txt').state;
  assert.equal(fileState(snapshots[0]), 'pending');
  assert.equal(fileState(snapshots[snapshots.length - 1]), 'completed');
  assert.notEqual(snapshots[0].items, snapshots[snapshots.length - 1].items);
  assert.deepEqual(uploadStateMeta('needsReview'), { label: '待核查', tone: 'amber' });
});

test('发送结果不明只按原票核对，不重签不重传', async () => {
  const entries = [{ kind: 'file', path: 'a.txt', file: file('a.txt') }, { kind: 'file', path: 'b.txt', file: file('b.txt') }];
  const resolution = resolveUpload(planOf(entries, completed()), new Map());
  const transport = fakeTransport({
    putFile: async (ticket) => {
      transport.calls.puts.push(ticket.id);
      if (ticket.id === 't-1') throw new UploadStepError('网络中断', false);
    },
    ticketStatus: async (id) => {
      transport.calls.status.push(id);
      return id === 't-1'
        ? { status: 'needsReview', bytesTransferred: '0', message: '节点无法确认传输结果' }
        : { status: 'completed', bytesTransferred: '1' };
    },
  });
  const batch = await runUploadBatch('b2', '', resolution, transport, () => {}, { concurrency: 1, wait, maxTicketPolls: 3 });
  assert.deepEqual(transport.calls.tickets.map((ticket) => ticket.path), ['a.txt', 'b.txt']);
  assert.deepEqual(transport.calls.puts, ['t-1', 't-2']);
  // needsReview 可能是节点暂时未能核实：在预算内继续按原票核对，t-1 查满 3 次后才如实待核查
  assert.deepEqual(transport.calls.status, ['t-1', 't-1', 't-1', 't-2']);
  assert.deepEqual(batch.items.map((item) => [item.state, item.ticketId]), [['needsReview', 't-1'], ['completed', 't-2']]);
  assert.match(batch.items[0].message, /重传需手动操作/);
});

test('签票被拒、签票无编号或签票结果不明都不发送正文', async () => {
  const entries = [
    { kind: 'file', path: 'a.txt', file: file('a.txt') },
    { kind: 'file', path: 'b.txt', file: file('b.txt') },
    { kind: 'file', path: 'c.txt', file: file('c.txt') },
    { kind: 'file', path: 'd.txt', file: file('d.txt') },
  ];
  const resolution = resolveUpload(planOf(entries, completed()), new Map());
  const transport = fakeTransport({
    issueTicket: async (path) => {
      transport.calls.tickets.push({ path });
      if (path === 'a.txt') throw new UploadStepError('目标已存在，未覆盖', true);
      if (path === 'b.txt') return { id: '', url: '', expiresAt: '' };
      if (path === 'c.txt') throw new UploadStepError('连接中断', false);
      return { id: 't-d', url: 'https://node/d', expiresAt: 'later' };
    },
  });
  const batch = await runUploadBatch('b3', '', resolution, transport, () => {}, { concurrency: 1, wait });
  assert.deepEqual(transport.calls.puts, ['t-d']);
  assert.deepEqual(batch.items.map((item) => item.state), ['failed', 'failed', 'needsReview', 'completed']);
  assert.match(batch.items[0].message, /签票被拒绝/);
  assert.match(batch.items[1].message, /未发送文件/);
  assert.match(batch.items[2].message, /重签需手动操作/);
});

test('目录未确认创建时其下文件不签票；作用域失效后未开始的文件不签票', async () => {
  const entries = orderUploadEntries([
    { kind: 'directory', path: 'p' },
    { kind: 'file', path: 'p/a.txt', file: file('a.txt') },
    { kind: 'file', path: 'ok.txt', file: file('ok.txt') },
  ]);
  const resolution = resolveUpload(planOf(entries, completed()), new Map());

  const transport = fakeTransport({
    prepareDirectories: async (items) => {
      transport.calls.prepare.push(items.map((item) => item.path));
      return { id: 'dirs', receipt: { id: 'dirs', status: 'needsReview', conflicts: [], results: [{ index: 0, status: 'needsReview', message: '目录结果不明' }] } };
    },
  });
  const batch = await runUploadBatch('b4', '', resolution, transport, () => {}, { concurrency: 1, wait });
  assert.deepEqual(transport.calls.tickets.map((ticket) => ticket.path), ['ok.txt']);
  assert.deepEqual(batch.items.map((item) => [item.path, item.state]), [
    ['ok.txt', 'completed'],
    ['p', 'needsReview'],
    ['p/a.txt', 'blocked'],
  ]);

  const stopped = fakeTransport();
  stopped.setActive(false);
  const halted = await runUploadBatch('b5', '', resolution, stopped, () => {}, { concurrency: 1, wait });
  assert.deepEqual(stopped.calls.tickets, []);
  assert.deepEqual(halted.items.map((item) => [item.path, item.state]), [
    ['ok.txt', 'blocked'],
    ['p', 'blocked'],
    ['p/a.txt', 'blocked'],
  ]);
});

test('并发受限且每个文件只签一次票、只发送一次', async () => {
  const entries = Array.from({ length: 7 }, (_, i) => ({ kind: 'file', path: `f${i}.txt`, file: file(`f${i}.txt`) }));
  const resolution = resolveUpload(planOf(entries, completed()), new Map());
  let current = 0;
  let peak = 0;
  const transport = fakeTransport({
    putFile: async (ticket) => {
      transport.calls.puts.push(ticket.id);
      current += 1;
      peak = Math.max(peak, current);
      await Promise.resolve();
      current -= 1;
    },
  });
  const batch = await runUploadBatch('b6', '', resolution, transport, () => {}, { concurrency: 3, wait });
  assert.equal(peak, 3);
  assert.equal(transport.calls.tickets.length, 7);
  assert.equal(new Set(transport.calls.tickets.map((ticket) => ticket.path)).size, 7);
  assert.equal(transport.calls.puts.length, 7);
  assert.equal(uploadCounts(batch.items).completed, 7);
});

test('节点迟迟不确认时保留原票待核查，不自动重传', async () => {
  const entries = [{ kind: 'file', path: 'a.txt', file: file('a.txt') }];
  const resolution = resolveUpload(planOf(entries, completed()), new Map());
  const transport = fakeTransport({
    ticketStatus: async (id) => {
      transport.calls.status.push(id);
      return { status: 'running', bytesTransferred: '1' };
    },
  });
  const batch = await runUploadBatch('b7', '', resolution, transport, () => {}, { concurrency: 1, wait, maxTicketPolls: 3 });
  assert.deepEqual(transport.calls.status, ['t-1', 't-1', 't-1']);
  assert.equal(batch.items[0].state, 'needsReview');
  assert.equal(batch.items[0].ticketId, 't-1');
  assert.match(batch.items[0].message, /原票据 t-1/);
});

test('拖放目录保留层级与空目录，读取失败有说明', async () => {
  const dir = (name, children) => ({ name, isFile: false, isDirectory: true, children });
  const leaf = (name) => ({ name, isFile: true, isDirectory: false });
  const tree = dir('pack', [leaf('a.txt'), dir('sub', [leaf('b.txt')]), dir('empty', []), dir('bad', null)]);
  const read = new WeakSet();
  const io = {
    file: async (entry) => file(entry.name),
    children: async (entry) => {
      if (entry.children === null) throw new Error('拒绝读取');
      // 浏览器分批返回子项，读尽后返回空数组
      if (read.has(entry)) return [];
      read.add(entry);
      return entry.children;
    },
  };
  const out = [];
  const notes = [];
  await collectEntryTree(tree, '', io, out, notes);
  assert.deepEqual(out.map((entry) => `${entry.kind}:${entry.relativePath}`), [
    'directory:pack',
    'file:pack/a.txt',
    'directory:pack/sub',
    'file:pack/sub/b.txt',
    'directory:pack/empty',
  ]);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /pack\/bad/);

  const other = [];
  const otherNotes = [];
  await collectEntryTree({ name: 'sock', isFile: false, isDirectory: false }, '', io, other, otherNotes);
  assert.deepEqual(other, []);
  assert.equal(otherNotes.length, 1);
});

test('浏览器目录适配：每个目录只创建一个 reader，分批读尽超过 100 项', async () => {
  let readers = 0;
  const leaf = (name) => ({ name, isFile: true, isDirectory: false, file: (ok) => ok(file(name)) });
  const makeDir = (name, children) => ({
    name,
    isFile: false,
    isDirectory: true,
    createReader() {
      readers += 1;
      // 每个 reader 独立分页：新建 reader 只会拿到第一页（Chromium 的行为）
      let page = 0;
      return {
        readEntries(ok) {
          const slice = children.slice(page * 100, (page + 1) * 100);
          page += 1;
          ok(slice);
        },
      };
    },
  });
  const big = makeDir('big', [...Array.from({ length: 250 }, (_, i) => leaf(`f${i}.txt`)), makeDir('sub', Array.from({ length: 150 }, (_, i) => leaf(`g${i}.txt`)))]);
  const out = [];
  const notes = [];
  await collectEntryTree(big, '', browserTreeIo(), out, notes);
  assert.equal(readers, 2);
  assert.deepEqual(notes, []);
  assert.equal(out.filter((entry) => entry.kind === 'file').length, 400);
  assert.equal(out.filter((entry) => entry.relativePath === 'big/sub').length, 1);
});

test('上下文比较：实例、目录、世代、作用域或目录切换任一变化都不再匹配', () => {
  const base = { instanceId: 'i', directory: 'a', generation: 1, scope: 's', navigation: 0 };
  assert.equal(sameUploadContext(base, { ...base }), true);
  for (const patch of [{ instanceId: 'j' }, { directory: 'b' }, { generation: 2 }, { scope: 't' }, { scope: undefined }, { navigation: 1 }]) {
    assert.equal(sameUploadContext(base, { ...base, ...patch }), false);
  }
});

test('签票返回后作用域已失效：保留原票号、不发送正文、不查询', async () => {
  const entries = [{ kind: 'file', path: 'a.txt', file: file('a.txt') }];
  const resolution = resolveUpload(planOf(entries, completed()), new Map());
  const transport = fakeTransport({
    issueTicket: async (path) => {
      transport.calls.tickets.push({ path });
      // 签票等待期间作用域失效或窗口关闭
      transport.setActive(false);
      return { id: 't-late', url: 'https://node/late', expiresAt: 'later' };
    },
  });
  const batch = await runUploadBatch('b8', '', resolution, transport, () => {}, { concurrency: 1, wait });
  assert.deepEqual(transport.calls.puts, []);
  assert.deepEqual(transport.calls.status, []);
  assert.equal(batch.items[0].state, 'needsReview');
  assert.equal(batch.items[0].ticketId, 't-late');
  assert.match(batch.items[0].message, /已签票但未发送/);
  assert.match(batch.items[0].message, /t-late/);
});

test('父目录在上一块未确认时不再提交后代目录；结果未返回给出原目录操作号', async () => {
  const dirs = Array.from({ length: 63 }, (_, i) => ({ kind: 'directory', path: `d${String(i).padStart(2, '0')}` }));
  const entries = orderUploadEntries([
    ...dirs,
    { kind: 'directory', path: 'z' },
    { kind: 'directory', path: 'z/a' },
    { kind: 'directory', path: 'z/a/deep' },
    { kind: 'directory', path: 'z/b' },
    { kind: 'file', path: 'z/b/f.txt', file: file('f.txt') },
  ]);
  const resolution = resolveUpload(planOf(entries, completed()), new Map());
  const stateOf = (batch, path) => batch.items.find((item) => item.path === path);

  // 第一块里 z 的结果未返回（其余已完成）：第二块的后代目录不再提交，文件不签票
  const partial = fakeTransport({
    prepareDirectories: async (items) => {
      partial.calls.prepare.push(items.map((item) => item.path));
      return {
        id: 'dir-1',
        receipt: {
          id: 'dir-1',
          status: 'completed',
          conflicts: [],
          results: items.map((_, index) => (index === 63 ? undefined : { index, status: 'completed' })).filter(Boolean),
        },
      };
    },
  });
  const batch = await runUploadBatch('b9', '', resolution, partial, () => {}, { concurrency: 1, wait });
  assert.deepEqual(partial.calls.prepare.map((chunk) => chunk.length), [64]);
  assert.equal(stateOf(batch, 'z').state, 'needsReview');
  assert.match(stateOf(batch, 'z').message, /目录操作号 dir-1/);
  for (const path of ['z/a', 'z/a/deep', 'z/b']) {
    assert.equal(stateOf(batch, path).state, 'blocked');
    assert.match(stateOf(batch, path).message, /上级目录「z」未确认创建/);
  }
  assert.equal(stateOf(batch, 'z/b/f.txt').state, 'blocked');
  assert.deepEqual(partial.calls.tickets, []);

  // 整块结果未确认：全部目录待核查并给出原操作号，其下文件不签票
  const unknown = fakeTransport({
    prepareDirectories: async (items) => {
      unknown.calls.prepare.push(items.map((item) => item.path));
      return { id: 'dir-9', receipt: null };
    },
  });
  const all = await runUploadBatch('b10', '', resolution, unknown, () => {}, { concurrency: 1, wait });
  assert.equal(unknown.calls.prepare.length, 1);
  assert.equal(stateOf(all, 'd00').state, 'needsReview');
  assert.match(stateOf(all, 'd00').message, /目录操作号 dir-9/);
  assert.deepEqual(unknown.calls.tickets, []);
});

test('一次上传合计最多 100 个实际文件：目录不计，追加按合并后的唯一有效文件判断', () => {
  assert.equal(MAX_UPLOAD_FILES, 100);
  const files = (prefix, count, start = 0) =>
    Array.from({ length: count }, (_, index) => ({
      kind: 'file',
      path: `${prefix}${String(start + index).padStart(3, '0')}.txt`,
      file: file(`${prefix}${start + index}.txt`),
    }));

  const exact = stageUpload([], files('f', 100));
  assert.equal(exact.overLimit, undefined);
  assert.equal(uploadFileCount(exact.entries), 100);

  const withDirs = stageUpload([], [{ kind: 'directory', path: 'empty' }, ...files('d/', 100)]);
  assert.equal(withDirs.overLimit, undefined);
  assert.equal(uploadFileCount(withDirs.entries), 100);
  assert.equal(withDirs.entries.some((entry) => entry.path === 'empty'), true);
  assert.equal(withDirs.entries.some((entry) => entry.path === 'd'), true);

  const rawOver = stageUpload([], files('x/', 101));
  assert.deepEqual(rawOver.overLimit, { current: 0, incoming: 101, limit: 100 });
  assert.deepEqual(rawOver.entries, []);
  assert.match(uploadLimitMessage(rawOver.overLimit.current, rawOver.overLimit.incoming), /先压缩再上传/);
  assert.match(uploadLimitExceededMessage(), /超过 100 个.*先压缩再上传/);

  const current99 = stageUpload([], files('f', 99)).entries;
  // 追加：已有一个重复选择 + 一个新文件，合并后仍为 100 个实际文件，允许加入并保留重复去重提示
  const duplicateAndOne = stageUpload(current99, [
    { kind: 'file', path: 'f000.txt', file: file('dup') },
    { kind: 'file', path: 'new.txt', file: file('new') },
  ]);
  assert.equal(duplicateAndOne.overLimit, undefined);
  assert.equal(uploadFileCount(duplicateAndOne.entries), 100);
  assert.deepEqual(duplicateAndOne.duplicates, ['f000.txt']);
  assert.equal(duplicateAndOne.entries.some((entry) => entry.path === 'new.txt'), true);

  // 追加后唯一有效文件会超过 100：本次选择整体不加入，不部分加入新文件或目录
  const over = stageUpload(current99, [
    { kind: 'file', path: 'f000.txt', file: file('dup') },
    { kind: 'directory', path: 'newdir' },
    { kind: 'file', path: 'newdir/a.txt', file: file('a') },
    { kind: 'file', path: 'newdir/b.txt', file: file('b') },
  ]);
  assert.deepEqual(over.overLimit, { current: 99, incoming: 2, limit: 100 });
  assert.equal(over.entries.length, current99.length);
  assert.equal(over.entries.some((entry) => entry.path === 'newdir' || entry.path.startsWith('newdir/')), false);
  assert.deepEqual(over.rejected, []);
  assert.deepEqual(over.duplicates, []);
  const notice = uploadLimitMessage(over.overLimit.current, over.overLimit.incoming);
  assert.match(notice, /已选 99 个.*本次新增 2 个.*合计 101 个/);
  assert.match(notice, /先压缩再上传/);
});

test('上传批次回执只接受开放中的原编号；创建不确定只按原编号读回，未核实不返回批次号', async () => {
  const ID = '11111111-2222-4333-8444-555555555555';
  for (const bad of [
    null,
    {},
    { id: '22222222-2222-4333-8444-555555555555', status: 'pending' },
    { id: ID, status: 'weird' },
    { id: ID, status: 'pending', batchClosed: 'yes' },
    { id: ID, status: 'pending', message: 3 },
  ]) {
    assert.equal(parseUploadBatchReceipt(bad, ID), null);
  }
  const parsed = parseUploadBatchReceipt({ id: ID, status: 'running', batchClosed: false, message: '已登记' }, ID);
  assert.deepEqual(parsed, { id: ID, status: 'running', batchClosed: false, message: '已登记' });
  assert.equal(uploadBatchOpen(parsed), true);
  assert.equal(uploadBatchOpen({ ...parsed, status: 'pending' }), true);
  assert.equal(uploadBatchOpen({ ...parsed, batchClosed: true }), false);
  assert.equal(uploadBatchOpen({ ...parsed, status: 'completed' }), false);
  assert.equal(uploadBatchOpen({ ...parsed, status: 'failed' }), false);
  assert.equal(uploadBatchOpen({ ...parsed, status: 'needsReview' }), false);

  const calls = { create: [], read: [] };
  const gateway = {
    isRejected: () => false,
    create: async (request) => {
      calls.create.push(request);
      return { id: request.requestId, status: 'pending' };
    },
    read: async (id) => {
      calls.read.push(id);
      return { id, status: 'pending' };
    },
  };
  const created = await createUploadBatch(gateway, ID, 'scope-1', ['a.txt', 'b.txt'], ['dir-1', 'dir-2']);
  assert.deepEqual(created, { ok: true, id: ID });
  assert.deepEqual(calls.create, [
    { requestId: ID, scopeVersion: 'scope-1', paths: ['a.txt', 'b.txt'], directoryRequestIds: ['dir-1', 'dir-2'] },
  ]);
  assert.deepEqual(calls.read, []);

  calls.create.length = 0;
  calls.read.length = 0;
  const noDirs = await createUploadBatch(gateway, ID, 'scope-1', ['a.txt', 'b.txt'], []);
  assert.deepEqual(noDirs, { ok: true, id: ID });
  assert.equal('directoryRequestIds' in calls.create[0], false);

  // 创建回执已结束/已完成/待核查或已关闭登记：明确不可再签票，不再读回
  for (const closed of [
    { id: ID, status: 'completed' },
    { id: ID, status: 'failed' },
    { id: ID, status: 'needsReview' },
    { id: ID, status: 'running', batchClosed: true },
  ]) {
    const closedCalls = { create: 0, read: 0 };
    const result = await createUploadBatch(
      {
        isRejected: () => false,
        create: async () => {
          closedCalls.create += 1;
          return closed;
        },
        read: async () => {
          closedCalls.read += 1;
          return { id: ID, status: 'pending' };
        },
      },
      ID,
      'scope-1',
      ['a.txt'],
    );
    assert.equal(result.ok, false);
    assert.equal(closedCalls.create, 1);
    assert.equal(closedCalls.read, 0);
    assert.match(result.message, /未签票也未上传/);
  }

  // 创建响应丢失或回执编号不符：只 GET 原 requestId；读回开放可签票才继续，POST 只一次
  const retry = { create: 0, read: [] };
  const recovered = await createUploadBatch(
    {
      isRejected: () => false,
      create: async () => {
        retry.create += 1;
        throw new Error('连接中断');
      },
      read: async (id) => {
        retry.read.push(id);
        return { id, status: 'running', batchClosed: false };
      },
    },
    ID,
    'scope-1',
    ['a.txt'],
  );
  assert.deepEqual(recovered, { ok: true, id: ID });
  assert.equal(retry.create, 1);
  assert.deepEqual(retry.read, [ID]);

  const mismatch = { create: 0, read: 0 };
  const mismatched = await createUploadBatch(
    {
      isRejected: () => false,
      create: async () => {
        mismatch.create += 1;
        return { id: 'other', status: 'pending' };
      },
      read: async (id) => {
        mismatch.read += 1;
        return { id, status: 'running' };
      },
    },
    ID,
    'scope-1',
    ['a.txt'],
  );
  assert.deepEqual(mismatched, { ok: true, id: ID });
  assert.equal(mismatch.create, 1);
  assert.equal(mismatch.read, 1);

  for (const readResult of [
    { id: ID, status: 'completed' },
    { id: ID, status: 'running', batchClosed: true },
    { id: 'other', status: 'pending' },
    null,
  ]) {
    const uncertain = { create: 0, read: 0 };
    const result = await createUploadBatch(
      {
        isRejected: () => false,
        create: async () => {
          uncertain.create += 1;
          return null;
        },
        read: async () => {
          uncertain.read += 1;
          return readResult;
        },
      },
      ID,
      'scope-1',
      ['a.txt'],
    );
    assert.equal(result.ok, false);
    assert.equal(uncertain.create, 1);
    assert.equal(uncertain.read, 1);
    assert.match(result.message, /未签票也未上传/);
    assert.match(result.message, new RegExp(ID));
  }

  const failedRead = { create: 0, read: 0 };
  const unreadable = await createUploadBatch(
    {
      isRejected: () => false,
      create: async () => {
        failedRead.create += 1;
        throw new Error('连接中断');
      },
      read: async () => {
        failedRead.read += 1;
        throw new Error('查询失败');
      },
    },
    ID,
    'scope-1',
    ['a.txt'],
  );
  assert.equal(unreadable.ok, false);
  assert.equal(failedRead.create, 1);
  assert.equal(failedRead.read, 1);
  assert.match(unreadable.message, /未能按原编号读回可信回执/);

  // 面板明确拒绝：不读回、不继续
  const rejectionError = new Error('已无权访问');
  const rejectedCalls = { create: 0, read: 0 };
  const rejected = await createUploadBatch(
    {
      isRejected: (error) => error === rejectionError,
      create: async () => {
        rejectedCalls.create += 1;
        throw rejectionError;
      },
      read: async () => {
        rejectedCalls.read += 1;
        return { id: ID, status: 'pending' };
      },
    },
    ID,
    'scope-1',
    ['a.txt'],
  );
  assert.equal(rejected.ok, false);
  assert.equal(rejected.rejected, true);
  assert.equal(rejected.cause, rejectionError);
  assert.equal(rejectedCalls.create, 1);
  assert.equal(rejectedCalls.read, 0);
});

test('批次未登记或未确认时本地结果明确标出未执行项', () => {
  const resolution = {
    skippedRoots: ['skip.txt'],
    items: [
      { entry: { kind: 'directory', path: 'd' }, state: 'keep', reason: '' },
      { entry: { kind: 'file', path: 'd/a', file: file('a') }, state: 'keep', reason: '' },
      { entry: { kind: 'file', path: 'skip.txt', file: file('s') }, state: 'skip', reason: '已跳过' },
      { entry: { kind: 'file', path: 'gone.txt', file: file('g') }, state: 'excluded', reason: '预检未确认' },
      { entry: { kind: 'file', path: 'rep.txt', file: file('r') }, state: 'replace', reason: '替换同名文件', revision: 'r1' },
    ],
  };
  const blocked = blockedUploadBatch('b1', 'sub', resolution, '批次登记未确认；未签票也未上传');
  assert.equal(blocked.phase, 'done');
  assert.deepEqual(
    blocked.items.map((item) => [item.path, item.state, item.replace]),
    [
      ['d', 'blocked', false],
      ['d/a', 'blocked', false],
      ['skip.txt', 'skipped', false],
      ['gone.txt', 'excluded', false],
      ['rep.txt', 'blocked', true],
    ],
  );
  assert.match(blocked.items[0].message, /未签票也未上传/);
  assert.equal(blocked.items[2].message, '已跳过');
  assert.equal(blocked.items[3].message, '预检未确认');
});

test('目录准备按分块索引调用；整块被阻断时不提交该块', async () => {
  const dirs = Array.from({ length: 130 }, (_, index) => ({
    kind: 'directory',
    path: `d${String(index).padStart(3, '0')}`,
  }));
  const resolution = resolveUpload(planOf(dirs, completed()), new Map());
  const transport = fakeTransport();
  const batch = await runUploadBatch('chunks', '', resolution, transport, () => {}, { concurrency: 1, wait });
  assert.deepEqual(transport.calls.prepareChunks, [0, 1, 2]);
  assert.deepEqual(transport.calls.prepare.map((chunk) => chunk.length), [64, 64, 2]);
  assert.equal(uploadCounts(batch.items).completed, 130);

  const entries = orderUploadEntries([
    ...Array.from({ length: 63 }, (_, index) => ({ kind: 'directory', path: `a${String(index).padStart(2, '0')}` })),
    { kind: 'directory', path: 'z' },
    { kind: 'directory', path: 'z/child' },
  ]);
  const blockedResolution = resolveUpload(planOf(entries, completed()), new Map());
  const partial = fakeTransport({
    prepareDirectories: async (items, chunkIndex) => {
      partial.calls.prepare.push(items.map((item) => item.path));
      partial.calls.prepareChunks.push(chunkIndex);
      return {
        id: 'dir-x',
        receipt: {
          id: 'dir-x',
          status: 'completed',
          conflicts: [],
          results: items
            .map((item, index) => (item.path === 'z' ? undefined : { index, status: 'completed' }))
            .filter(Boolean),
        },
      };
    },
  });
  const blockedBatch = await runUploadBatch('chunks-blocked', '', blockedResolution, partial, () => {}, { concurrency: 1, wait });
  assert.deepEqual(partial.calls.prepareChunks, [0]);
  assert.equal(partial.calls.prepare.length, 1);
  assert.equal(blockedBatch.items.find((item) => item.path === 'z/child').state, 'blocked');
});

test('拖入目录树在第 101 个实际文件处停止读取，整批拒绝并提示先压缩', async () => {
  const dir = (name, children) => ({ name, isFile: false, isDirectory: true, children });
  const leaf = (name) => ({ name, isFile: true, isDirectory: false });
  let fileReads = 0;
  let childReads = 0;
  const io = {
    file: async (entry) => {
      fileReads += 1;
      return file(entry.name);
    },
    children: async (entry) => {
      childReads += 1;
      return entry.children;
    },
  };
  const tree = dir('big', Array.from({ length: 130 }, (_, index) => leaf(`f${String(index).padStart(3, '0')}.txt`)));
  const out = [];
  const notes = [];
  const budget = dropCollectBudget();
  await collectEntryTree(tree, '', io, out, notes, budget);
  assert.equal(budget.exceeded, true);
  assert.equal(budget.files, 101);
  assert.equal(fileReads, 100);
  assert.equal(childReads, 1);
  assert.deepEqual(out, []);
  assert.match(uploadLimitExceededMessage(), /超过 100 个.*先压缩再上传/);

  const smallOut = [];
  const smallBudget = dropCollectBudget();
  await collectEntryTree(dir('small', [leaf('a.txt')]), '', io, smallOut, [], smallBudget);
  assert.equal(smallBudget.exceeded, false);
  assert.equal(smallBudget.files, 1);
  assert.equal(smallOut.length, 2);
});

test('前端接线：上传批次登记/领票/建目录/收尾同一入口，多选隐藏右侧预览与入口', () => {
  const sourceOf = (name) => readFileSync(new URL(`../src/pages/instances/detail/files/${name}`, import.meta.url), 'utf8');
  const hooks = sourceOf('useFileUploads.ts');
  // 新旧节点共用同一执行入口：登记、finish 各只有一处；领票、建目录携带 batchId；上下文含目录切换计数
  assert.equal((hooks.match(/await createUploadBatch\(/g) ?? []).length, 1);
  assert.equal((hooks.match(/await h\.api\.finishUploadBatch\(/g) ?? []).length, 1);
  assert.match(hooks, /api\.transfer\('upload', path, params\.scopeVersion, revision, params\.batchId\)/);
  assert.match(hooks, /batchId: params\.batchId/);
  assert.match(hooks, /action: 'upload',\s*items,\s*\.\.\.\(params\.batchId \? \{ batchId: params\.batchId \} : \{\}\)/);
  assert.match(hooks, /directoryRequestIds = chunkEntries\(prepareDirectoryItems\(resolution\), MAX_BATCH_ITEMS\)\.map\(\(\) => requestId\(\)\)/);
  assert.match(hooks, /sameUploadContext\(contextOf\(hostRef\.current\), expectedContext\)/);
  assert.match(hooks, /create: \(body\) => h\.api\.uploadBatch\(body\)/);
  assert.match(hooks, /read: \(id\) => h\.api\.operationStatus\(id\)/);
  assert.match(hooks, /if \(overLimit !== undefined\)/);

  const api = sourceOf('api.ts');
  assert.match(api, /upload-batches`, \{ method: 'POST', body: JSON\.stringify\(body\)/);
  assert.match(api, /upload-batches\/\$\{encodeURIComponent\(id\)\}\/finish`, \{ method: 'POST' \}/);
  assert.match(api, /\.\.\.\(direction === 'upload' && batchId \? \{ batchId \} : \{\}\)/);

  const dialog = sourceOf('FilesDialog.tsx');
  assert.match(dialog, /previewOpen && !multiSelected \? \(/);
  assert.match(dialog, /!multiSelected \? \(\s*<Tooltip content=\{previewOpen/);
  assert.match(dialog, /aria-pressed=\{previewOpen\}/);
  assert.match(dialog, /resolveExtractTarget\(path, name/);

  const batchDialog = sourceOf('batchDialogs.tsx');
  assert.match(batchDialog, /setTargets\(prompt\.action === 'extract' \? prompt\.entries\.map\(\(\) => ''\) : \[\]\)/);
  assert.match(batchDialog, /留空：按压缩包名建目录；\.\/ 或 \.：当前目录/);
  assert.match(batchDialog, /resolveExtractTarget\(directory, targets\[index\] \?\? ''/);
});
