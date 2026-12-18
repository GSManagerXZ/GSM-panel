/**
 * 批量上传的纯逻辑回归：npm run test:file-upload
 * 覆盖暂存与路径安全、父先子分批、预检合并（整批未确认／逐项失败／祖先冲突去重）、
 * 跳过继承与替换版本、执行编排（先目录后文件、只签一次票、不重传、作用域失效停止）与拖放目录遍历。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_STAGED_UPLOADS,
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
  uploadPreviewItems,
} from '../src/pages/instances/detail/files/uploadModel.ts';
import { UploadStepError, runUploadBatch, uploadCounts, uploadStateMeta } from '../src/pages/instances/detail/files/uploadFlow.ts';
import { browserTreeIo, collectEntryTree } from '../src/pages/instances/detail/files/dropEntries.ts';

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
  const calls = { prepare: [], tickets: [], puts: [], status: [] };
  let active = true;
  return {
    calls,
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
        : { status: 'completed', bytesTransferred: '2' };
    },
  });
  const batch = await runUploadBatch('b2', '', resolution, transport, () => {}, { concurrency: 1, wait, maxTicketPolls: 3 });
  assert.deepEqual(transport.calls.tickets.map((ticket) => ticket.path), ['a.txt', 'b.txt']);
  assert.deepEqual(transport.calls.puts, ['t-1', 't-2']);
  assert.deepEqual(transport.calls.status, ['t-1', 't-2']);
  assert.deepEqual(batch.items.map((item) => [item.state, item.ticketId]), [['needsReview', 't-1'], ['completed', 't-2']]);
  assert.match(batch.items[0].message, /不会自动重传/);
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
  assert.match(batch.items[2].message, /不会自动重签/);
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
