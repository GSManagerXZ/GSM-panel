/**
 * 通用目录备份前端纯逻辑测试：node --test tests/directory-backups.test.mjs
 * 只覆盖入口条件、方式过滤、创建门禁、请求体、回执归并与展示映射；不启动浏览器或请求后端。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  backupModeLabel,
  backupSourceMeta,
  backupStateMeta,
  buildDirectoryBackupCreateInput,
  directoryBackupCreateBlocker,
  directoryBackupEntryVisible,
  directoryBackupModes,
  directoryBackupQuotaFull,
  directoryBackupQuotaPercent,
  directoryBackupQuotaText,
  formatBackupSize,
  formatBackupTime,
  isBackupOperationActive,
  mergeBackupOperations,
  operationStatusMeta,
  readBackupOperation,
  readableBackupEntries,
} from '../src/pages/instances/detail/directoryBackups/model.ts';

const OPTIONS = {
  kind: 'directories',
  presetId: 'local:one',
  presetRevision: 3,
  scopeVersion: 'scope-1',
  backupDirectories: ['world', 'config'],
  allowedModes: ['stopped', 'stopAndResume'],
  supported: true,
  used: 0,
  limit: 5,
};

const GATE = {
  mode: 'stopped',
  loading: false,
  active: false,
  pending: false,
};

const optionsWith = (patch = {}) => ({ ...OPTIONS, ...patch });
const gateWith = (patch = {}) => ({ ...GATE, ...patch });

test('入口：目录定义或历史目录备份显示；改绑 MC 后仍保留历史目录入口', () => {
  assert.equal(directoryBackupEntryVisible({ backupKind: 'directories' }), true);
  assert.equal(directoryBackupEntryVisible({ hasDirectoryBackups: true }), true);
  assert.equal(directoryBackupEntryVisible({ backupKind: 'minecraft' }), false);
  assert.equal(directoryBackupEntryVisible({}), false);
  assert.equal(directoryBackupEntryVisible(undefined), false);
  assert.equal(
    directoryBackupEntryVisible({
      minecraftSaveEdition: 'java',
      backupKind: 'minecraft',
      hasDirectoryBackups: true,
    }),
    true,
  );
  assert.equal(
    directoryBackupEntryVisible({
      minecraftSaveEdition: 'bedrock',
      backupKind: 'minecraft',
      hasDirectoryBackups: false,
    }),
    false,
  );
});

test('备份方式只取后端允许的停服方式，不把 Java 热备带入通用目录备份', () => {
  assert.deepEqual(
    directoryBackupModes(optionsWith({ allowedModes: ['stopped', 'stopAndResume', 'javaBestEffort'] })),
    [
      { value: 'stopped', label: '仅在已停服时备份' },
      { value: 'stopAndResume', label: '正常停服后备份并自动恢复运行' },
    ],
  );
  assert.deepEqual(directoryBackupModes(optionsWith({ allowedModes: ['stopAndResume'] })), [
    { value: 'stopAndResume', label: '正常停服后备份并自动恢复运行' },
  ]);
  assert.deepEqual(directoryBackupModes(optionsWith({ allowedModes: ['javaBestEffort'] })), []);
  assert.deepEqual(directoryBackupModes(optionsWith({ allowedModes: undefined })), []);
  assert.deepEqual(directoryBackupModes(undefined), []);
});

test('容量只采用合法安全整数，满额拒绝且百分比封顶', () => {
  assert.equal(directoryBackupQuotaFull(optionsWith({ used: 4, limit: 5 })), false);
  assert.equal(directoryBackupQuotaFull(optionsWith({ used: 5, limit: 5 })), true);
  assert.equal(directoryBackupQuotaFull(optionsWith({ used: 9, limit: 5 })), true);
  assert.equal(directoryBackupQuotaFull(optionsWith({ used: 1, limit: 0 })), false);
  assert.equal(directoryBackupQuotaFull(optionsWith({ used: '5', limit: 5 })), false);
  assert.equal(directoryBackupQuotaPercent(optionsWith({ used: 2, limit: 5 })), 40);
  assert.equal(directoryBackupQuotaPercent(optionsWith({ used: 9, limit: 5 })), 100);
  assert.equal(directoryBackupQuotaPercent(optionsWith({ used: 1, limit: 0 })), undefined);
  assert.equal(directoryBackupQuotaText(optionsWith({ used: 2, limit: 5 })), '2 / 5');
  assert.equal(directoryBackupQuotaText(optionsWith({ used: 2, limit: 0 })), '已用 2');
  assert.equal(directoryBackupQuotaText(optionsWith({ used: undefined, limit: 5 })), '未返回');
});

test('创建门禁逐项说明：加载、缺选项、类型不符、不支持、无方式、无目录、修订缺失、待核对、进行中、满额', () => {
  assert.match(directoryBackupCreateBlocker(undefined, gateWith({ loading: true })), /正在读取/);
  assert.match(directoryBackupCreateBlocker(undefined, GATE), /未读取到备份选项/);
  assert.match(
    directoryBackupCreateBlocker(optionsWith({ kind: 'minecraft' }), GATE),
    /目录备份定义/,
  );
  assert.match(
    directoryBackupCreateBlocker(optionsWith({ supported: false, reason: '节点未升级' }), GATE),
    /节点未升级/,
  );
  assert.match(
    directoryBackupCreateBlocker(optionsWith({ allowedModes: [] }), GATE),
    /没有返回可用的备份方式/,
  );
  assert.match(
    directoryBackupCreateBlocker(optionsWith(), gateWith({ mode: 'javaBestEffort' })),
    /当前允许的备份方式/,
  );
  assert.match(
    directoryBackupCreateBlocker(optionsWith({ backupDirectories: [] }), GATE),
    /没有可备份的目录/,
  );
  assert.match(
    directoryBackupCreateBlocker(optionsWith({ scopeVersion: ' ' }), GATE),
    /预设修订或授权代次/,
  );
  assert.match(
    directoryBackupCreateBlocker(optionsWith(), gateWith({ pending: true })),
    /原请求/,
  );
  assert.match(
    directoryBackupCreateBlocker(optionsWith(), gateWith({ active: true })),
    /正在进行/,
  );
  assert.match(
    directoryBackupCreateBlocker(optionsWith({ used: 5, limit: 5 }), GATE),
    /手动备份已达当前上限/,
  );
  assert.equal(directoryBackupCreateBlocker(optionsWith(), GATE), undefined);
});

test('创建请求体只包含当前预设修订、授权代次与允许的方式，可选文本去空白后省略', () => {
  assert.deepEqual(
    buildDirectoryBackupCreateInput(optionsWith(), 'stopped', 'request-1', '  备份一  ', '  版本前  '),
    {
      requestId: 'request-1',
      presetId: 'local:one',
      presetRevision: 3,
      scopeVersion: 'scope-1',
      mode: 'stopped',
      name: '备份一',
      note: '版本前',
    },
  );
  assert.deepEqual(
    buildDirectoryBackupCreateInput(optionsWith(), 'stopAndResume', 'request-2', ' ', ''),
    {
      requestId: 'request-2',
      presetId: 'local:one',
      presetRevision: 3,
      scopeVersion: 'scope-1',
      mode: 'stopAndResume',
    },
  );
  assert.equal(buildDirectoryBackupCreateInput(optionsWith(), 'javaBestEffort', 'r', '', ''), undefined);
  assert.equal(buildDirectoryBackupCreateInput(optionsWith({ supported: false }), 'stopped', 'r', '', ''), undefined);
  assert.equal(buildDirectoryBackupCreateInput(optionsWith(), 'stopped', ' ', '', ''), undefined);
  assert.equal(
    buildDirectoryBackupCreateInput(optionsWith({ presetRevision: 1.5 }), 'stopped', 'r', '', ''),
    undefined,
  );
});

test('操作回执必须带非空编号和状态，轮询只认 queued/running', () => {
  assert.equal(readBackupOperation(undefined), undefined);
  assert.equal(readBackupOperation({ status: 'queued' }), undefined);
  assert.equal(readBackupOperation({ id: 'op-1' }), undefined);
  assert.equal(readBackupOperation({ id: ' ', status: 'queued' }), undefined);
  assert.equal(readBackupOperation({ id: 'op-1', status: ' ' }), undefined);
  assert.deepEqual(readBackupOperation({ id: 'op-1', status: 'running', message: '处理中' }), {
    id: 'op-1',
    status: 'running',
    message: '处理中',
  });
  assert.equal(isBackupOperationActive('queued'), true);
  assert.equal(isBackupOperationActive('running'), true);
  for (const status of ['succeeded', 'failed', 'canceled', 'needsReview', 'unknown']) {
    assert.equal(isBackupOperationActive(status), false);
  }
});

test('原操作按编号去重合并：新记录置前，已有记录原位更新，畸形条目忽略', () => {
  const merged = mergeBackupOperations(
    [
      { id: 'a', status: 'queued' },
      { id: 'b', status: 'running' },
    ],
    [
      { id: 'b', status: 'succeeded', message: '完成' },
      { id: 'c', status: 'queued' },
      { id: '', status: 'queued' },
      { status: 'failed' },
    ],
  );
  assert.deepEqual(merged.map((item) => item.id), ['c', 'a', 'b']);
  assert.equal(merged[2].status, 'succeeded');
  assert.equal(merged[2].message, '完成');
  const same = mergeBackupOperations([{ id: 'a', status: 'queued' }], [{ id: 'a', status: 'running' }]);
  assert.deepEqual(same, [{ id: 'a', status: 'running' }]);
  assert.deepEqual(mergeBackupOperations([{ id: 'a', status: 'queued' }], []), [{ id: 'a', status: 'queued' }]);
});

test('状态、来源、大小与时间映射对未知值保留原样，不伪造成功', () => {
  assert.deepEqual(operationStatusMeta('needsReview'), { label: '待核查', tone: 'amber' });
  assert.deepEqual(operationStatusMeta('failed'), { label: '失败', tone: 'red' });
  assert.deepEqual(operationStatusMeta('mystery'), { label: 'mystery', tone: 'grey' });
  assert.deepEqual(operationStatusMeta(''), { label: '状态未返回', tone: 'grey' });
  assert.deepEqual(backupStateMeta('ready'), { label: '可用', tone: 'green' });
  assert.deepEqual(backupStateMeta('unavailable'), { label: '不可用', tone: 'grey' });
  assert.deepEqual(backupStateMeta('odd'), { label: 'odd', tone: 'grey' });
  assert.deepEqual(backupSourceMeta('manual'), { label: '手动备份', tone: 'blue' });
  assert.deepEqual(backupSourceMeta('scheduled'), { label: '定时备份', tone: 'cyan' });
  assert.deepEqual(backupSourceMeta(''), { label: '来源未返回', tone: 'grey' });
  assert.equal(formatBackupSize(0), '0 B');
  assert.equal(formatBackupSize(1536), '1.50 KiB');
  assert.equal(formatBackupSize(2 * 1024 * 1024), '2.00 MiB');
  assert.equal(formatBackupSize(-1), '大小未返回');
  assert.equal(formatBackupTime(''), '时间未返回');
  assert.equal(formatBackupTime('not-a-time'), 'not-a-time');
  assert.equal(backupModeLabel('javaBestEffort'), '运行中热备（可能不一致）');
  assert.equal(backupModeLabel('mystery'), 'mystery');
  assert.deepEqual(
    readableBackupEntries([
      { id: 'b1', version: 1, edition: 'directories' },
      { id: 'mc1', version: 2, edition: 'java' },
      { id: '', version: 2 },
      null,
    ]),
    [{ id: 'b1', version: 1, edition: 'directories' }],
  );
});
