/**
 * 实例文件批量操作与同名冲突的纯逻辑回归：npm run test:file-batch
 * 覆盖请求校验、回执解析、预检放行、逐项决策与「剩余冲突」适用范围、逐项结果、
 * 剪贴板、输出命名，以及列表／网格共用的选择模型（单击、Ctrl/Cmd、Shift、复选框、全选）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DRAFT_REQUEST_ID,
  MAX_BATCH_ITEMS,
  archiveBaseName,
  archiveItems,
  batchCapable,
  batchRequestError,
  batchSummary,
  buildDecisions,
  chooseConflict,
  clickSelection,
  clipboardAfterMove,
  conflictKey,
  defaultExtractTargets,
  deleteItems,
  extractItems,
  isTerminalStatus,
  legacyOperations,
  multiSelectActive,
  outcomeCounts,
  outcomeMeta,
  outcomeRows,
  parseBatchReceipt,
  pastePlan,
  pruneSelection,
  receiptMeta,
  relativePath,
  resolveExtractTarget,
  setAllVisible,
  toggleSelection,
  undecidedConflicts,
  uuidV4,
} from '../src/pages/instances/detail/files/batchModel.ts';
import { taskTypeLabel } from '../src/lib/tasks.ts';
import {
  BatchNotSubmittedError,
  executionRequest,
  followBatch,
  lateConflicts,
  previewOutcome,
  readBatch,
  submitBatch,
} from '../src/pages/instances/detail/files/batchFlow.ts';

const ID = '11111111-2222-4333-8444-555555555555';
const request = (overrides = {}) => ({
  requestId: ID,
  scopeVersion: 'scope-1',
  action: 'copy',
  items: [{ path: 'a.txt', target: 'dst/a.txt' }],
  ...overrides,
});
const receiptOf = (status, extra = {}) => parseBatchReceipt({ id: ID, status, ...extra }, ID, 2);

test('批量能力只认 batchVersion=1；路径与编号格式从严', () => {
  assert.equal(batchCapable({ batchVersion: 1 }), true);
  for (const value of [undefined, 2, '1', null, true]) assert.equal(batchCapable({ batchVersion: value }), false);

  assert.equal(relativePath('a/b'), true);
  assert.equal(relativePath(''), false);
  assert.equal(relativePath('', true), true);
  for (const bad of ['/a', 'a/', 'a//b', '.', '..', 'a/../b', 'a\\b', 'C:a', 'a\u0000b', 'a\nb']) {
    assert.equal(relativePath(bad), false);
  }
  assert.equal(uuidV4(DRAFT_REQUEST_ID), true);
  assert.equal(uuidV4('not-a-uuid'), false);
  assert.equal(isTerminalStatus('needsReview'), true);
  assert.equal(isTerminalStatus('running'), false);
  assert.deepEqual(receiptMeta('needsReview'), { label: '待核查', tone: 'amber' });
});

test('批量请求校验与后端规则一致：上限、唯一、类型、格式、预检范围', () => {
  assert.equal(batchRequestError(request()), null);
  assert.equal(batchRequestError(request({ requestId: 'x' })), '操作编号必须是 UUID v4');

  const many = Array.from({ length: MAX_BATCH_ITEMS }, (_, i) => ({ path: `f${i}`, target: `d/f${i}` }));
  assert.equal(batchRequestError(request({ items: many })), null);
  assert.match(batchRequestError(request({ items: [...many, { path: 'f64', target: 'd/f64' }] })), /1 至 64/);
  assert.match(batchRequestError(request({ items: [] })), /1 至 64/);

  assert.match(batchRequestError(request({ items: [{ path: 'a', target: 'x' }, { path: 'a', target: 'y' }] })), /不重复/);
  assert.match(batchRequestError(request({ items: [{ path: 'a', target: 'x' }, { path: 'b', target: 'x' }] })), /不重复/);
  assert.match(batchRequestError(request({ items: [{ path: 'a', target: 'a' }] })), /不能是源/);
  assert.match(batchRequestError(request({ items: [{ path: 'a', target: 'a/b' }] })), /不能是源/);
  assert.match(batchRequestError(request({ items: [{ path: 'a', target: 'b', kind: 'file' }] })), /不重复/);
  assert.match(batchRequestError(request({ items: [{ path: 'a', target: 'b', format: 'zip' }] })), /归档格式/);
  assert.match(batchRequestError(request({ items: [{ path: '/a', target: 'b' }] })), /相对路径/);
  assert.match(batchRequestError(request({ items: [{ path: 'a', target: '../b' }] })), /相对路径/);
  assert.match(batchRequestError(request({ items: [{ path: 'a', target: 'b\\c' }] })), /相对路径/);
  assert.match(batchRequestError(request({ items: [{ path: 'a', target: '' }] })), /相对路径/);

  assert.match(batchRequestError(request({ action: 'delete', preview: true, items: [{ path: 'a', kind: 'file' }] })), /只能预检/);
  assert.match(batchRequestError(request({ action: 'delete', items: [{ path: 'a' }] })), /类型/);
  assert.equal(batchRequestError(request({ action: 'delete', items: [{ path: 'a', kind: 'directory' }] })), null);
  assert.match(batchRequestError(request({ action: 'delete', items: [{ path: 'a', kind: 'file', target: 'b' }] })), /类型/);

  assert.equal(batchRequestError(request({ action: 'archive', items: [{ path: 'a', target: 'a.zip', format: 'zip' }] })), null);
  assert.match(batchRequestError(request({ action: 'archive', items: [{ path: 'a', target: 'a.rar', format: 'rar' }] })), /归档格式/);
  assert.equal(batchRequestError(request({ action: 'extract', items: [{ path: 'a.rar', target: 'a', format: 'rar' }] })), null);
  assert.equal(batchRequestError(request({ action: 'extract', items: [{ path: 'a.zip', target: '', format: 'zip' }] })), null);
  // 解压允许同一批多个压缩包解到同一目标（例如都显式填 ./）
  assert.equal(
    batchRequestError(request({
      action: 'extract',
      items: [
        { path: 'a.zip', target: 'sub', format: 'zip' },
        { path: 'b.zip', target: 'sub', format: 'zip' },
      ],
    })),
    null,
  );
  assert.equal(
    batchRequestError(request({
      action: 'extract',
      items: [
        { path: 'a.zip', target: '', format: 'zip' },
        { path: 'b.zip', target: '', format: 'zip' },
      ],
    })),
    null,
  );
  assert.match(batchRequestError(request({ action: 'extract', items: [{ path: 'a.zip', target: 'a/../b', format: 'zip' }] })), /相对路径/);
  assert.match(batchRequestError(request({ action: 'extract', items: [{ path: 'a.zip', target: 'a', format: 'rar.zip' }] })), /归档格式/);

  assert.equal(batchRequestError(request({ action: 'upload', preview: true, items: [{ path: 'a', kind: 'file' }, { path: 'd', kind: 'directory' }] })), null);
  assert.match(batchRequestError(request({ action: 'upload', items: [{ path: 'a', kind: 'file' }] })), /只接受目录/);
  assert.equal(batchRequestError(request({ action: 'upload', items: [{ path: 'd', kind: 'directory' }] })), null);
  assert.equal(
    batchRequestError(request({ action: 'upload', batchId: ID, items: [{ path: 'd', kind: 'directory' }] })),
    null,
  );
  assert.match(
    batchRequestError(request({ action: 'upload', preview: true, batchId: ID, items: [{ path: 'd', kind: 'directory' }] })),
    /预检不能携带批次编号/,
  );
  assert.match(
    batchRequestError(request({ action: 'upload', batchId: 'bad', items: [{ path: 'd', kind: 'directory' }] })),
    /批次编号/,
  );
  assert.match(batchRequestError(request({ action: 'upload', preview: true, items: [{ path: 'a' }] })), /文件或目录/);
  assert.match(batchRequestError(request({ action: 'create', items: [{ path: 'a', target: 'b' }] })), /不支持/);
});

test('冲突决策逐项记录，替换只对可替换项开放，执行请求回送原索引、路径与版本', () => {
  const conflicts = [
    { index: 0, path: 'dst/a.txt', revision: 'r1', canReplace: true },
    { index: 1, path: 'dst/b.txt', revision: 'r2', canReplace: false },
  ];
  let choices = chooseConflict(conflicts, {}, conflicts[0], 'replace', false);
  assert.equal(undecidedConflicts(conflicts, choices).length, 1);
  assert.equal(chooseConflict(conflicts, choices, conflicts[1], 'replace', false), choices);
  assert.equal(buildDecisions(conflicts, choices), null);
  choices = chooseConflict(conflicts, choices, conflicts[1], 'skip', false);
  const decisions = buildDecisions(conflicts, choices);
  assert.deepEqual(decisions, [
    { index: 0, path: 'dst/a.txt', revision: 'r1', action: 'replace' },
    { index: 1, path: 'dst/b.txt', revision: 'r2', action: 'skip' },
  ]);

  const items = [{ path: 'a.txt', target: 'dst/a.txt' }, { path: 'b.txt', target: 'dst/b.txt' }];
  assert.equal(batchRequestError(request({ items, decisions })), null);
  assert.match(batchRequestError(request({ items, decisions, preview: true })), /不能与预检/);
  assert.match(batchRequestError(request({ action: 'delete', items: [{ path: 'a', kind: 'file' }], decisions })), /只能用于/);
  assert.match(batchRequestError(request({ items, decisions: [{ ...decisions[0], path: 'other' }] })), /不属于/);
  assert.match(batchRequestError(request({ items, decisions: [{ ...decisions[0], index: 5 }] })), /索引/);
  assert.match(batchRequestError(request({ items, decisions: [decisions[0], decisions[0]] })), /重复/);
  assert.match(batchRequestError(request({ items, decisions: [{ ...decisions[0], revision: '' }] })), /原版本/);
  assert.match(batchRequestError(request({ items, decisions: [{ ...decisions[0], action: 'delete' }] })), /替换或跳过/);

  const extract = {
    requestId: ID,
    scopeVersion: 'scope-1',
    action: 'extract',
    items: [{ path: 'a.zip', target: 'out', format: 'zip' }, { path: 'b.zip', target: '', format: 'zip' }],
  };
  assert.equal(
    batchRequestError({
      ...extract,
      decisions: [
        { index: 0, path: 'out/x.txt', revision: 'r', action: 'skip' },
        { index: 1, path: 'x.txt', revision: 'r', action: 'skip' },
      ],
    }),
    null,
  );
  assert.match(batchRequestError({ ...extract, decisions: [{ index: 0, path: 'other/x.txt', revision: 'r', action: 'skip' }] }), /不属于/);
});

test('「对本批剩余冲突执行相同操作」只覆盖未决定且适用的冲突', () => {
  const conflicts = [
    { index: 0, path: 't0', revision: 'r0', canReplace: true },
    { index: 1, path: 't1', revision: 'r1', canReplace: false },
    { index: 2, path: 't2', revision: 'r2', canReplace: true },
    { index: 3, path: 't3', revision: 'r3', canReplace: true },
  ];
  let choices = chooseConflict(conflicts, {}, conflicts[3], 'skip', false);
  choices = chooseConflict(conflicts, choices, conflicts[0], 'replace', false);
  assert.deepEqual(choices, { [conflictKey(conflicts[3])]: 'skip', [conflictKey(conflicts[0])]: 'replace' });

  const rest = chooseConflict(conflicts, choices, conflicts[2], 'replace', true);
  assert.deepEqual(rest, {
    [conflictKey(conflicts[3])]: 'skip',
    [conflictKey(conflicts[0])]: 'replace',
    [conflictKey(conflicts[2])]: 'replace',
  });
  assert.deepEqual(undecidedConflicts(conflicts, rest).map((conflict) => conflict.index), [1]);

  const all = chooseConflict(conflicts, {}, conflicts[0], 'skip', true);
  assert.equal(undecidedConflicts(conflicts, all).length, 0);
  assert.deepEqual(buildDecisions(conflicts, all).map((decision) => decision.action), ['skip', 'skip', 'skip', 'skip']);
});

test('冲突路径为 __proto__ / constructor 等合法文件名时仍按未决定处理', () => {
  const conflicts = [
    { index: 0, path: '__proto__', revision: 'r', canReplace: true },
    { index: 0, path: 'constructor', revision: 'r', canReplace: true },
  ];
  assert.equal(undecidedConflicts(conflicts, {}).length, 2);
  assert.equal(buildDecisions(conflicts, {}), null);
  let choices = chooseConflict(conflicts, {}, conflicts[0], 'skip', false);
  assert.equal(undecidedConflicts(conflicts, choices).length, 1);
  choices = chooseConflict(conflicts, choices, conflicts[1], 'replace', true);
  assert.deepEqual(buildDecisions(conflicts, choices), [
    { index: 0, path: '__proto__', revision: 'r', action: 'skip' },
    { index: 0, path: 'constructor', revision: 'r', action: 'replace' },
  ]);
});

test('批量回执必须属于原编号，索引、冲突与结果不重复', () => {
  const conflict = { index: 0, path: 't', revision: 'r', canReplace: true };
  const parsed = parseBatchReceipt(
    { id: ID, status: 'completed', message: '预检结束', conflicts: [conflict], results: [{ index: 0, status: 'failed', message: 'x' }] },
    ID,
    2,
  );
  assert.deepEqual(parsed.conflicts, [conflict]);
  assert.deepEqual(parsed.results, [{ index: 0, status: 'failed', message: 'x' }]);
  assert.equal(parsed.message, '预检结束');
  assert.deepEqual(receiptOf('completed').results, []);

  assert.equal(parseBatchReceipt({ id: 'other', status: 'completed' }, ID, 2), null);
  assert.equal(parseBatchReceipt({ id: ID, status: 'done' }, ID, 2), null);
  assert.equal(parseBatchReceipt(null, ID, 2), null);
  assert.equal(parseBatchReceipt({ id: ID, status: 'completed', conflicts: [{ ...conflict, index: 2 }] }, ID, 2), null);
  assert.equal(parseBatchReceipt({ id: ID, status: 'completed', conflicts: [{ ...conflict, index: 0.5 }] }, ID, 2), null);
  assert.equal(parseBatchReceipt({ id: ID, status: 'completed', conflicts: [{ ...conflict, path: '../t' }] }, ID, 2), null);
  assert.equal(parseBatchReceipt({ id: ID, status: 'completed', conflicts: [{ ...conflict, revision: '' }] }, ID, 2), null);
  assert.equal(parseBatchReceipt({ id: ID, status: 'completed', conflicts: [{ index: 0, path: 't', revision: 'r' }] }, ID, 2), null);
  assert.equal(parseBatchReceipt({ id: ID, status: 'completed', conflicts: [conflict, conflict] }, ID, 2), null);
  assert.equal(parseBatchReceipt({ id: ID, status: 'completed', results: [{ index: 0, status: 'ok' }] }, ID, 2), null);
  assert.equal(parseBatchReceipt({ id: ID, status: 'completed', results: [{ index: 0, status: 'completed' }, { index: 0, status: 'failed' }] }, ID, 2), null);
  assert.equal(parseBatchReceipt({ id: ID, status: 'completed', results: [{ index: 0, status: 'completed', message: 1 }] }, ID, 2), null);
  assert.equal(
    parseBatchReceipt({ id: ID, status: 'completed', results: [{ index: 0, status: 'completed' }, { index: 1, status: 'completed' }, { index: 0, status: 'failed' }] }, ID, 2),
    null,
  );
});

test('预检未完成、失败或有待核查条目时不放行', () => {
  const conflict = { index: 0, path: 't', revision: 'r', canReplace: true };
  assert.equal(previewOutcome(receiptOf('completed')).proceed, true);
  assert.deepEqual(previewOutcome(receiptOf('completed', { conflicts: [conflict] })).conflicts, [conflict]);
  assert.equal(previewOutcome(receiptOf('completed', { results: [{ index: 0, status: 'completed' }] })).proceed, true);
  assert.equal(previewOutcome(null).proceed, false);
  assert.equal(previewOutcome(receiptOf('failed')).proceed, false);
  assert.equal(previewOutcome(receiptOf('needsReview')).proceed, false);
  assert.equal(previewOutcome(receiptOf('running')).proceed, false);
  const bad = previewOutcome(receiptOf('completed', { results: [{ index: 1, status: 'failed', message: '无法核对' }] }));
  assert.equal(bad.proceed, false);
  assert.match(bad.reason, /1 项/);
  assert.equal(previewOutcome(receiptOf('completed', { results: [{ index: 1, status: 'needsReview' }] })).proceed, false);
});

test('逐项结果只在回执缺项时标为未返回，正常完成或跳过不附加说明', () => {
  const items = [{ path: 'a', target: 'b' }, { path: 'c', target: 'd' }];
  const done = receiptOf('completed', {
    results: [{ index: 0, status: 'completed' }, { index: 1, status: 'skipped', message: '已按决策跳过' }],
  });
  const rows = outcomeRows(items, done);
  assert.deepEqual(rows.map((row) => row.outcome), ['completed', 'skipped']);
  assert.equal(rows[0].message, '');
  assert.equal(rows[1].message, '已按决策跳过');

  const partial = outcomeRows(items, receiptOf('needsReview', { results: [{ index: 0, status: 'needsReview', message: '目标已变化，未覆盖' }] }));
  assert.deepEqual(partial.map((row) => row.outcome), ['needsReview', 'unknown']);
  assert.match(partial[1].message, /按原编号/);
  assert.deepEqual(outcomeCounts(partial), { completed: 0, skipped: 0, failed: 0, needsReview: 1, unknown: 1 });

  assert.deepEqual(outcomeRows(items, null).map((row) => row.outcome), ['unknown', 'unknown']);
  assert.deepEqual(outcomeMeta('completed'), { label: '已完成', tone: 'green' });
  assert.deepEqual(outcomeMeta('unknown'), { label: '结果未返回', tone: 'amber' });
});

test('结果未知与失败分开表述，不把待核查写成完成', () => {
  const items = [{ path: 'a', target: 'b' }, { path: 'c', target: 'd' }];
  assert.match(batchSummary('copy', ID, items, null), /结果未确认/);
  const failed = receiptOf('failed', { results: [{ index: 0, status: 'completed' }, { index: 1, status: 'failed' }] });
  assert.equal(batchSummary('move', ID, items, failed), `批量移动（${ID}）已结束：完成 1 项，跳过 0 项，未完成 1 项，待核查 0 项。`);
  assert.match(batchSummary('delete', ID, items, receiptOf('needsReview')), /待核查 2 项/);
  assert.match(batchSummary('archive', ID, items, receiptOf('running')), /尚未确认完成/);
});

test('粘贴排除同目录与源内部目标；剪切板只清除已确认成功移动的条目', () => {
  const clipboard = {
    action: 'move',
    items: [{ path: 'src/a', name: 'a', kind: 'file' }, { path: 'src/dir', name: 'dir', kind: 'directory' }],
  };
  assert.deepEqual(pastePlan(clipboard, 'dst'), {
    items: [{ path: 'src/a', target: 'dst/a' }, { path: 'src/dir', target: 'dst/dir' }],
    excluded: [],
  });
  const same = pastePlan(clipboard, 'src');
  assert.deepEqual(same.items, []);
  assert.equal(same.excluded.length, 2);
  const inside = pastePlan(clipboard, 'src/dir');
  assert.deepEqual(inside.items, [{ path: 'src/a', target: 'src/dir/a' }]);
  assert.match(inside.excluded[0].reason, /源目录内部/);

  const items = [{ path: 'src/a', target: 'dst/a' }, { path: 'src/dir', target: 'dst/dir' }];
  const partial = receiptOf('failed', { results: [{ index: 0, status: 'completed' }, { index: 1, status: 'skipped' }] });
  assert.deepEqual(clipboardAfterMove(clipboard, items, partial).items.map((item) => item.path), ['src/dir']);
  const review = receiptOf('needsReview', { results: [{ index: 0, status: 'needsReview' }, { index: 1, status: 'failed' }] });
  assert.equal(clipboardAfterMove(clipboard, items, review).items.length, 2);
  assert.equal(clipboardAfterMove(clipboard, items, receiptOf('completed')).items.length, 2);
  assert.equal(clipboardAfterMove(clipboard, items, null).items.length, 2);
  const all = receiptOf('completed', { results: [{ index: 0, status: 'completed' }, { index: 1, status: 'completed' }] });
  assert.deepEqual(clipboardAfterMove(clipboard, items, all).items, []);
});

test('压缩沿用单项命名；解压输入相对当前目录解析，空白才按包名自动建目录', () => {
  const entries = [
    { name: 'a', kind: 'directory', size: '0' },
    { name: 'b.txt', kind: 'file', size: '1' },
    { name: 'x', kind: 'other', size: '0' },
  ];
  assert.deepEqual(archiveItems(entries, 'sub', 'tar.gz'), [
    { path: 'sub/a', target: 'sub/a.tar.gz', format: 'tar.gz' },
    { path: 'sub/b.txt', target: 'sub/b.txt.tar.gz', format: 'tar.gz' },
  ]);
  assert.deepEqual(deleteItems(entries, 'sub'), [
    { path: 'sub/a', kind: 'directory' },
    { path: 'sub/b.txt', kind: 'file' },
  ]);

  assert.equal(archiveBaseName('backup.tar.gz'), 'backup');
  assert.equal(archiveBaseName('backup.tgz'), 'backup');
  assert.equal(archiveBaseName('notes.txt'), 'notes.txt');
  assert.deepEqual(defaultExtractTargets(['a.zip', 'a.7z', 'b.tar.gz', 'a-2.zip']), ['a', 'a-2', 'b', 'a-2-2']);

  // 目标相对当前目录：./ 或 . 是当前目录；目录名/相对路径直接定位；只拼接一次
  assert.deepEqual(resolveExtractTarget('sub', '', 'a'), { target: 'sub/a' });
  assert.deepEqual(resolveExtractTarget('sub', '   ', 'a'), { target: 'sub/a' });
  assert.deepEqual(resolveExtractTarget('sub', './', 'a'), { target: 'sub' });
  assert.deepEqual(resolveExtractTarget('sub', '.', 'a'), { target: 'sub' });
  assert.deepEqual(resolveExtractTarget('', './', 'a'), { target: '' });
  assert.deepEqual(resolveExtractTarget('sub', 'out', 'a'), { target: 'sub/out' });
  assert.deepEqual(resolveExtractTarget('sub', './out/dir/', 'a'), { target: 'sub/out/dir' });
  assert.deepEqual(resolveExtractTarget('sub', ' a/./b//c ', 'auto'), { target: 'sub/a/b/c' });
  for (const bad of ['../x', '/abs', 'a\\b', 'C:foo', 'a/../b', './../x', 'a\u0000b']) {
    const resolved = resolveExtractTarget('sub', bad, 'auto');
    assert.equal('error' in resolved, true, `${bad} 应被拒绝`);
  }

  const archives = [
    { name: 'a.zip', kind: 'file', size: '1' },
    { name: 'b.7z', kind: 'file', size: '1' },
  ];
  // 默认输入留空：仍保持原本每包按包名自动建子目录的日常行为
  assert.deepEqual(extractItems(archives, 'sub', ['', '']), [
    { path: 'sub/a.zip', target: 'sub/a', format: 'zip' },
    { path: 'sub/b.7z', target: 'sub/b', format: '7z' },
  ]);
  // 显式 ./（或 .）解到当前目录：嵌套目录提交当前目录实例路径，根目录提交 ''
  assert.deepEqual(extractItems(archives, 'sub', ['./', './']), [
    { path: 'sub/a.zip', target: 'sub', format: 'zip' },
    { path: 'sub/b.7z', target: 'sub', format: '7z' },
  ]);
  assert.deepEqual(extractItems(archives, '', ['./', '.']), [
    { path: 'a.zip', target: '', format: 'zip' },
    { path: 'b.7z', target: '', format: '7z' },
  ]);
  // 直接写目录名或合法相对路径：解到指定目标，不再追加压缩包名或当前目录
  assert.deepEqual(extractItems(archives, 'sub', ['unpacked', 'data/mods']), [
    { path: 'sub/a.zip', target: 'sub/unpacked', format: 'zip' },
    { path: 'sub/b.7z', target: 'sub/data/mods', format: '7z' },
  ]);
  assert.deepEqual(extractItems(archives, '', ['a', 'b']), [
    { path: 'a.zip', target: 'a', format: 'zip' },
    { path: 'b.7z', target: 'b', format: '7z' },
  ]);
  // 同名压缩包都留空时，仍沿用本批内名称顺延
  assert.deepEqual(
    extractItems([{ name: 'a.zip', kind: 'file', size: '1' }, { name: 'a.7z', kind: 'file', size: '1' }], 'sub', ['', '']),
    [
      { path: 'sub/a.zip', target: 'sub/a', format: 'zip' },
      { path: 'sub/a.7z', target: 'sub/a-2', format: '7z' },
    ],
  );
  assert.equal(
    batchRequestError({ requestId: ID, scopeVersion: 'scope-1', action: 'extract', items: extractItems(archives, 'sub', ['./', './']) }),
    null,
  );
  assert.equal(
    batchRequestError({ requestId: ID, scopeVersion: 'scope-1', action: 'extract', items: extractItems(archives, '', ['./', 'b']) }),
    null,
  );
});

test('选择：单击单选、Ctrl/Cmd 追加或取消、Shift 按可见顺序连续、Ctrl/Cmd+Shift 增量', () => {
  const order = ['a', 'b', 'c', 'd', 'e'];
  const plain = { toggle: false, range: false };
  let state = { selected: [], anchor: null };
  state = clickSelection(state, 'b', plain, order);
  assert.deepEqual(state, { selected: ['b'], anchor: 'b' });
  state = clickSelection(state, 'd', { toggle: true, range: false }, order);
  assert.deepEqual(state, { selected: ['b', 'd'], anchor: 'd' });
  state = clickSelection(state, 'b', { toggle: true, range: false }, order);
  assert.deepEqual(state, { selected: ['d'], anchor: 'b' });

  state = clickSelection(state, 'e', { toggle: false, range: true }, order);
  assert.deepEqual(state, { selected: ['b', 'c', 'd', 'e'], anchor: 'b' });
  assert.deepEqual(clickSelection({ selected: ['a'], anchor: 'c' }, 'e', { toggle: true, range: true }, order), {
    selected: ['a', 'c', 'd', 'e'],
    anchor: 'c',
  });
  assert.deepEqual(clickSelection({ selected: ['e'], anchor: 'd' }, 'b', { toggle: false, range: true }, order).selected, ['b', 'c', 'd']);

  assert.deepEqual(clickSelection({ selected: ['a'], anchor: null }, 'c', { toggle: false, range: true }, order), {
    selected: ['c'],
    anchor: 'c',
  });
  assert.deepEqual(clickSelection({ selected: ['a'], anchor: null }, 'c', { toggle: true, range: true }, order), {
    selected: ['a', 'c'],
    anchor: 'c',
  });
  assert.deepEqual(clickSelection({ selected: ['x'], anchor: 'x' }, 'c', { toggle: false, range: true }, order), {
    selected: ['c'],
    anchor: 'c',
  });

  const same = { selected: ['a'], anchor: 'a' };
  assert.equal(clickSelection(same, 'zz', plain, order), same);
});

test('复选框、全选当前显示与刷新后的选择维护', () => {
  let state = { selected: [], anchor: null };
  state = toggleSelection(state, 'a');
  state = toggleSelection(state, 'b');
  assert.deepEqual(state, { selected: ['a', 'b'], anchor: 'b' });
  state = toggleSelection(state, 'a');
  assert.deepEqual(state, { selected: ['b'], anchor: 'a' });

  state = setAllVisible({ selected: ['hidden'], anchor: 'hidden' }, ['x', 'y'], true);
  assert.deepEqual(state.selected, ['hidden', 'x', 'y']);
  state = setAllVisible(state, ['x'], false);
  assert.deepEqual(state, { selected: ['hidden', 'y'], anchor: null });

  assert.deepEqual(pruneSelection({ selected: ['a', 'gone'], anchor: 'gone' }, ['a', 'b']), { selected: ['a'], anchor: null });
  const kept = { selected: ['a'], anchor: 'a' };
  assert.equal(pruneSelection(kept, ['a', 'b']), kept);

  // 多选时隐藏右侧单项预览/操作；选回一项（或清空）恢复
  assert.equal(multiSelectActive(true, 2), true);
  assert.equal(multiSelectActive(true, 1), false);
  assert.equal(multiSelectActive(true, 0), false);
  assert.equal(multiSelectActive(false, 2), false);
  let trimmed = { selected: ['a', 'b'], anchor: 'b' };
  trimmed = toggleSelection(trimmed, 'b');
  assert.deepEqual(trimmed.selected, ['a']);
  assert.equal(multiSelectActive(true, trimmed.selected.length), false);
  assert.equal(multiSelectActive(true, toggleSelection(trimmed, 'a').selected.length), false);
});

test('任务中心显示文件操作中文分类', () => {
  assert.equal(taskTypeLabel('instance-file.move'), '移动文件');
  assert.equal(taskTypeLabel('instance-file.upload-directories'), '准备上传目录');
  assert.equal(taskTypeLabel('instance-file.upload-batch'), '批量上传文件');
  assert.equal(taskTypeLabel('instance-file.delete'), '删除文件或目录');
  assert.equal(taskTypeLabel('instance-file.copy'), '复制文件');
  assert.equal(taskTypeLabel('instance-file.unknown'), 'instance-file.unknown');
});

function fakeBatchTransport(overrides = {}) {
  const calls = { posts: [], gets: [] };
  let active = true;
  const transport = {
    calls,
    setActive(value) {
      active = value;
    },
    active: () => active,
    submit: async (value) => {
      calls.posts.push(value);
      return { id: value.requestId, status: 'completed', conflicts: [], results: [] };
    },
    status: async (id) => {
      calls.gets.push(id);
      return { id, status: 'completed', conflicts: [], results: [] };
    },
    ...overrides,
  };
  return transport;
}
const rejection = new Error('目标已存在，未覆盖');
const wait = async () => {};

test('每个批次只提交一次：回执丢失或网络中断只按原编号查询', async () => {
  const transport = fakeBatchTransport({
    submit: async (value) => {
      transport.calls.posts.push(value);
      throw new Error('连接中断');
    },
  });
  const receipt = await submitBatch(request(), transport, { wait });
  assert.equal(receipt.id, ID);
  assert.equal(transport.calls.posts.length, 1);
  assert.deepEqual(transport.calls.gets, [ID]);
});

test('校验不通过、作用域失效或明确被拒都不提交，也不查询', async () => {
  const transport = fakeBatchTransport();
  await assert.rejects(submitBatch(request({ requestId: 'bad' }), transport, { wait }), BatchNotSubmittedError);
  await assert.rejects(submitBatch(request({ items: [] }), transport, { wait }), BatchNotSubmittedError);
  assert.deepEqual(transport.calls.posts, []);

  transport.setActive(false);
  await assert.rejects(submitBatch(request(), transport, { wait }), BatchNotSubmittedError);
  assert.deepEqual(transport.calls.posts, []);

  const rejecting = fakeBatchTransport({
    submit: async () => {
      throw rejection;
    },
  });
  await assert.rejects(
    submitBatch(request(), rejecting, { wait, isRejected: (error) => error === rejection }),
    (error) => error instanceof BatchNotSubmittedError && /目标已存在/.test(error.message),
  );
  assert.deepEqual(rejecting.calls.gets, []);
});

test('初始回执为待核查时保留原编号，不轮询也不重发；可按原号再查一次', async () => {
  const transport = fakeBatchTransport({
    submit: async (value) => {
      transport.calls.posts.push(value);
      return { id: value.requestId, status: 'needsReview', message: '节点结果未核实' };
    },
    status: async (id) => {
      transport.calls.gets.push(id);
      return { id, status: 'completed', conflicts: [], results: [{ index: 0, status: 'completed' }] };
    },
  });
  const receipt = await submitBatch(request(), transport, { wait });
  assert.equal(receipt.status, 'needsReview');
  assert.deepEqual(transport.calls.gets, []);
  const again = await readBatch(ID, 1, transport);
  assert.equal(again.status, 'completed');
  assert.deepEqual(transport.calls.gets, [ID]);
  assert.equal(transport.calls.posts.length, 1);
});

test('未到终态时按原编号轮询；作用域失效后停止查询', async () => {
  let reads = 0;
  const transport = fakeBatchTransport({
    submit: async (value) => {
      transport.calls.posts.push(value);
      return { id: value.requestId, status: 'pending' };
    },
    status: async (id) => {
      transport.calls.gets.push(id);
      reads += 1;
      if (reads >= 3) transport.setActive(false);
      return { id, status: reads >= 3 ? 'running' : 'pending' };
    },
  });
  const receipt = await submitBatch(request(), transport, { wait, maxPolls: 10 });
  assert.equal(receipt.status, 'running');
  assert.equal(transport.calls.gets.length, 3);
  assert.equal(transport.calls.posts.length, 1);
});

test('回执编号不符或查询失败按结果未知处理，不当作失败', async () => {
  const mismatch = fakeBatchTransport({
    submit: async () => ({ id: 'other', status: 'completed' }),
  });
  const recovered = await submitBatch(request(), mismatch, { wait });
  assert.equal(recovered.id, ID);
  assert.deepEqual(mismatch.calls.gets, [ID]);
  assert.equal(mismatch.calls.posts.length, 0);

  const failing = fakeBatchTransport({
    submit: async (value) => {
      failing.calls.posts.push(value);
      throw new Error('连接中断');
    },
    status: async (id) => {
      failing.calls.gets.push(id);
      throw new Error('查询失败');
    },
  });
  assert.equal(await submitBatch(request(), failing, { wait }), null);
  assert.equal(failing.calls.posts.length, 1);
  await assert.rejects(readBatch(ID, 1, failing), /查询失败/);
  assert.equal(await followBatch(ID, 1, fakeBatchTransport({ status: async () => ({ id: 'x', status: 'completed' }) }), { wait }), null);
});

test('预检未放行不进入执行；执行请求换新编号、同一动作与条目、不带预检', async () => {
  const transport = fakeBatchTransport({
    submit: async (value) => {
      transport.calls.posts.push(value);
      return { id: value.requestId, status: 'completed', conflicts: [{ index: 0, path: 'dst/a.txt', revision: 'r1', canReplace: true }], results: [{ index: 0, status: 'failed' }] };
    },
  });
  const preview = await submitBatch(request({ preview: true }), transport, { wait });
  const outcome = previewOutcome(preview);
  assert.equal(outcome.proceed, false);
  assert.match(outcome.reason, /1 项无法核对/);
  assert.equal(transport.calls.posts.length, 1);

  const items = [{ path: 'a.txt', target: 'dst/a.txt' }, { path: 'b.txt', target: 'dst/b.txt' }];
  const execution = executionRequest('move', 'scope-1', items, DRAFT_REQUEST_ID, [
    { index: 0, path: 'dst/a.txt', revision: 'r1', action: 'replace' },
  ]);
  assert.deepEqual(execution, {
    requestId: DRAFT_REQUEST_ID,
    scopeVersion: 'scope-1',
    action: 'move',
    items,
    decisions: [{ index: 0, path: 'dst/a.txt', revision: 'r1', action: 'replace' }],
  });
  assert.equal('preview' in execution, false);
  assert.equal(batchRequestError(execution), null);
  assert.deepEqual(executionRequest('copy', 'scope-1', items, DRAFT_REQUEST_ID, []), {
    requestId: DRAFT_REQUEST_ID,
    scopeVersion: 'scope-1',
    action: 'copy',
    items,
  });
});

test('执行时晚到的新冲突如实保留，不触发重新提交', () => {
  const late = parseBatchReceipt(
    {
      id: ID,
      status: 'failed',
      conflicts: [{ index: 1, path: 'dst/b.txt', revision: 'r9', canReplace: true }],
      results: [{ index: 0, status: 'completed' }, { index: 1, status: 'failed', message: '目标已存在，未覆盖' }],
    },
    ID,
    2,
  );
  assert.deepEqual(lateConflicts(late).map((conflict) => conflict.path), ['dst/b.txt']);
  assert.deepEqual(lateConflicts(null), []);
});

test('旧节点退回原单项载荷，不向旧节点提交批量条目', () => {
  assert.deepEqual(legacyOperations('copy', [{ path: 'a', target: 'b' }]), [{ action: 'copy', path: 'a', target: 'b' }]);
  assert.deepEqual(legacyOperations('delete', [{ path: 'a', kind: 'directory' }]), [{ action: 'delete', path: 'a', kind: 'directory' }]);
  assert.deepEqual(legacyOperations('extract', [{ path: 'a.zip', target: 'a', format: 'zip' }]), [
    { action: 'extract', path: 'a.zip', target: 'a', format: 'zip' },
  ]);
});
