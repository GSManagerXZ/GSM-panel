/**
 * 面板自升级前端（确认与回执）的纯逻辑与契约测试。
 * 用 Node 自带的测试运行器执行：npm run test:upgrade。
 * 最后一组用例读取后端嵌入的唯一事实源 api/openapi.json，确认前端按真实契约判定与展示。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { OFFLINE_UPDATE, checkBatchPolicies, upgradeBlockReason } from '../src/lib/deploymentMode.ts';
import { readFileSync } from 'node:fs';
import {
  APPLICATIONS_PATH,
  INSPECTION_PATH,
  applicationPath,
  applyPath,
  applicationRetryDelay,
  applicationStatusMeta,
  applyUnavailableText,
  classifyApplyStatus,
  clearApplyReconciliation,
  isTerminalApplicationStatus,
  parsePanelUpgradeApplication,
  readApplyReconciliation,
  readApplyReconciliationFor,
  signatureMeta,
  storeApplyReconciliation,
} from '../src/lib/systemUpgrade.ts';
import { Sha256, hashFileSha256, verifyFileSha256 } from '../src/lib/systemUpgradeHash.ts';
import {
  NODE_APPLICATIONS_PATH,
  NODE_BATCH_KEY,
  NODE_SUBMISSION_KEY,
  FILE_COMPONENTS_ID,
  clearNodeBatch,
  clearNodeSubmission,
  createConfirmationId,
  expectedTargetOperation,
  findBatchForSubmission,
  inFlightNodeBatches,
  inspectTicketTransport,
  installComponentsByNode,
  isActiveNodeApplicationTargetStatus,
  isNodeBatchTerminal,
  isTerminalNodeApplicationStatus,
  nodeAgentIncluded,
  nodeApplicationPayload,
  nodeComponentLabel,
  nodeFileComponentsIncluded,
  nodeOperationMeta,
  nodePluginChoices,
  nodeSelectionLabel,
  normalizeComponentIds,
  pendingUploadNodes,
  sameComponentSet,
  sameNodeBatch,
  nodeApplicationPath,
  nodeApplicationSubmitHint,
  nodeApplicationsPath,
  nodeBatchCountsText,
  nodeBatchSummary,
  nodeTargetStatusMeta,
  nodeTargetsPath,
  nodeTicketPath,
  nodeUploadedPath,
  parseNodeApplicationBatch,
  parseNodeApplicationList,
  parseNodeTargets,
  parseNodeUploadTicket,
  proxyUploadIssue,
  resolveNodeUpload,
  readNodeBatch,
  readNodeSubmission,
  storeNodeBatch,
  storeNodeSubmission,
  uploadAbortedIssue,
  uploadHttpIssue,
  uploadMixedContentIssue,
  uploadNetworkIssue,
  uploadTimeoutIssue,
} from '../src/lib/systemUpgradeNode.ts';
import {
  buildUpgradeComponents,
  hasActionableComponent,
  hasOtherActionableTarget,
  isNodeComponentSelected,
  resolveDefaultSelection,
  resolveWizardStep,
  sameUpgradeSelection,
  selectablePluginIds,
  toggleAllNodeComponents,
  toggleNodeComponent,
} from '../src/lib/systemUpgradeFlow.ts';
import { canResumeNodeUpgradeTask, isNodeUpgradeTaskType, taskTypeLabel } from '../src/lib/tasks.ts';

const APPLY_KEY = 'gsm.system-upgrade.apply';

class MemoryStorage {
  constructor() {
    this.map = new Map();
  }

  getItem(key) {
    return this.map.has(key) ? this.map.get(key) : null;
  }

  setItem(key, value) {
    this.map.set(key, String(value));
  }

  removeItem(key) {
    this.map.delete(key);
  }
}

/** 用内存实现替代浏览器 sessionStorage；页面逻辑只依赖 getItem/setItem/removeItem */
function useWindowStorage() {
  const storage = new MemoryStorage();
  globalThis.window = { sessionStorage: storage };
  return storage;
}

test('回执状态：五类状态的中文名、配色与是否终态', () => {
  const cases = [
    ['pending', '等待执行器回执', 'blue', false],
    ['succeeded', '升级成功', 'green', true],
    ['failed', '未应用', 'red', true],
    ['rolled_back', '已回退', 'amber', true],
    ['recovery_required', '需要本机恢复', 'red', true],
  ];
  for (const [status, label, tone, terminal] of cases) {
    const meta = applicationStatusMeta(status);
    assert.equal(meta.label, label);
    assert.equal(meta.tone, tone);
    assert.equal(meta.terminal, terminal);
    assert.equal(isTerminalApplicationStatus(status), terminal);
  }
});

test('回执状态：未识别值原样显示并停止轮询，不推测结果', () => {
  const meta = applicationStatusMeta(' new_status ');
  assert.equal(meta.label, 'new_status');
  assert.equal(meta.tone, 'grey');
  assert.equal(meta.terminal, true);
  assert.equal(applicationStatusMeta('').label, '未识别状态');
});

test('确认失败分类：只有明确未受理才允许清除本地对账记录', () => {
  for (const status of [400, 401, 403, 404, 405, 409, 413, 415, 422]) {
    assert.equal(classifyApplyStatus(status), 'rejected', `${status} 应视为明确未受理`);
  }
  // 网络中断（0）、超时、限流与 5xx 都可能已经记下确认，必须按原编号核对
  for (const status of [0, 408, 425, 429, 500, 502, 503, 504, 507]) {
    assert.equal(classifyApplyStatus(status), 'uncertain', `${status} 应视为结果不确定`);
  }
});

test('重试节奏：递增、封顶 30 秒，达到上限后不再自动重试', () => {
  const delays = [];
  for (let attempt = 1; attempt <= 12; attempt += 1) {
    delays.push(applicationRetryDelay(attempt));
  }
  assert.deepEqual(delays.slice(0, 7), [2000, 3000, 5000, 8000, 13000, 21000, 30000]);
  assert.equal(delays[11], 30000);
  for (let index = 1; index < delays.length; index += 1) {
    assert.ok(delays[index] >= delays[index - 1], '间隔不得变短');
  }
  assert.equal(applicationRetryDelay(0), undefined);
  assert.equal(applicationRetryDelay(13), undefined);
  assert.equal(applicationRetryDelay(1.5), undefined);
  assert.equal(applicationRetryDelay(Number.NaN), undefined);
});

test('签名状态：verified 与未携带、未验证区分，不把已验证当作执行授权', () => {
  const verified = signatureMeta('verified');
  assert.equal(verified.label, '发行签名已验证');
  assert.equal(verified.tone, 'green');
  assert.match(verified.description, /发行公钥/);
  assert.equal(signatureMeta('absent').label, '未携带签名');
  assert.equal(signatureMeta('present_unverified').tone, 'amber');
  assert.equal(signatureMeta('').label, '未返回');
});

test('不可应用原因只来自后端 result，为空时给出兜底说明', () => {
  assert.equal(applyUnavailableText('发行签名未通过本机公钥验证'), '发行签名未通过本机公钥验证');
  assert.equal(applyUnavailableText('   '), applyUnavailableText(undefined));
  assert.match(applyUnavailableText(undefined), /没有给出具体原因/);
});

test('回执解析：缺必要字段时不当作成功，未知状态原样保留', () => {
  const parsed = parsePanelUpgradeApplication({
    id: ' a1 ',
    archiveSha256: ' b2 ',
    version: '0.1.8+upgrade-test.1',
    status: 'pending',
    message: '已记录升级确认',
  });
  assert.deepEqual(parsed, {
    id: 'a1',
    archiveSha256: 'b2',
    version: '0.1.8+upgrade-test.1',
    status: 'pending',
    message: '已记录升级确认',
  });

  const unknownStatus = parsePanelUpgradeApplication({
    id: 'a1',
    archiveSha256: 'b2',
    version: '0.1.9',
    status: 'new_status',
  });
  assert.equal(unknownStatus.status, 'new_status');
  assert.equal(unknownStatus.message, undefined);

  for (const raw of [null, 'text', {}, { id: 'a1' }, { id: 'a1', archiveSha256: 'b2' }, { id: 'a1', archiveSha256: 'b2', version: '1' }, { id: '', archiveSha256: 'b2', status: 'pending' }]) {
    assert.equal(parsePanelUpgradeApplication(raw), undefined, `应当拒绝 ${JSON.stringify(raw)}`);
  }
});

test('对账记录：按预检编号保存、重载后可读，其他编号不匹配', () => {
  useWindowStorage();
  const record = {
    inspectionId: 'a'.repeat(32),
    version: '0.1.8+upgrade-test.1',
    archiveSha256: 'b'.repeat(64),
    startedAt: 1_700_000_000_000,
  };
  storeApplyReconciliation(record);
  assert.deepEqual(readApplyReconciliationFor(record.inspectionId), record);
  assert.equal(readApplyReconciliationFor('c'.repeat(32)), undefined);
  clearApplyReconciliation();
  assert.equal(readApplyReconciliationFor(record.inspectionId), undefined);
});

test('对账记录：页面在预检失效后仍能读到完整记录，用于按原编号继续查回执', () => {
  useWindowStorage();
  assert.equal(readApplyReconciliation(), undefined);

  const record = {
    inspectionId: 'd'.repeat(32),
    version: '0.1.8+upgrade-test.1',
    archiveSha256: 'e'.repeat(64),
    startedAt: 1_700_000_000_000,
  };
  storeApplyReconciliation(record);
  // 预检记录失效（面板重启）后没有 inspectionId 可依赖，页面只能靠这份记录找到回执编号
  assert.deepEqual(readApplyReconciliation(), record);
  assert.deepEqual(readApplyReconciliationFor(record.inspectionId), record);
  clearApplyReconciliation();
  assert.equal(readApplyReconciliation(), undefined);
});

test('对账记录：损坏内容或存储被禁用时不抛错，也不把旧记录当成这次', () => {
  const storage = useWindowStorage();
  storage.setItem(APPLY_KEY, '{oops');
  assert.equal(readApplyReconciliationFor('a'.repeat(32)), undefined);
  storage.setItem(APPLY_KEY, JSON.stringify({ inspectionId: 'a'.repeat(32) }));
  assert.equal(readApplyReconciliationFor('a'.repeat(32)), undefined);

  globalThis.window = {
    sessionStorage: {
      getItem() {
        throw new Error('存储被禁用');
      },
      setItem() {
        throw new Error('存储被禁用');
      },
      removeItem() {
        throw new Error('存储被禁用');
      },
    },
  };
  assert.equal(readApplyReconciliationFor('a'.repeat(32)), undefined);
  storeApplyReconciliation({ inspectionId: 'a'.repeat(32), version: '', archiveSha256: 'b', startedAt: 1 });
  clearApplyReconciliation();
});

test('请求路径：确认与回执都使用原预检编号，并做 URL 编码', () => {
  const id = 'a'.repeat(32);
  assert.equal(INSPECTION_PATH, '/api/v1/system-upgrade/inspections');
  assert.equal(APPLICATIONS_PATH, '/api/v1/system-upgrade/applications');
  assert.equal(applyPath(id), `/api/v1/system-upgrade/inspections/${id}/apply`);
  assert.equal(applicationPath(id), `/api/v1/system-upgrade/applications/${id}`);
  assert.equal(applyPath('a/b'), '/api/v1/system-upgrade/inspections/a%2Fb/apply');
});

const document = JSON.parse(readFileSync(new URL('../../api/openapi.json', import.meta.url), 'utf8'));
const applyOperation = document.paths['/api/v1/system-upgrade/inspections/{inspectionID}/apply'].post;
const applicationOperation = document.paths['/api/v1/system-upgrade/applications/{inspectionID}'].get;

test('真实契约：确认接口是无请求体的同源 Cookie POST，返回 202 回执', () => {
  assert.equal(applyOperation.operationId, 'applyPanelUpgrade');
  assert.equal(applyOperation.requestBody, undefined, '确认接口不应有请求体');
  assert.deepEqual(applyOperation.security, [{ sessionCookie: [] }], '只允许浏览器会话，API Key 不能确认升级');
  assert.equal(
    applyOperation.responses['202'].content['application/json'].schema.$ref,
    '#/components/schemas/PanelUpgradeApplication',
  );
  assert.ok(applyOperation.responses['409'], '必须说明不可应用/已有升级在途的冲突');
  assert.ok(applyOperation.responses['503'], '必须说明交接状态无法确认的情况');
});

test('真实契约：回执查询只读、按原编号、同源 Cookie', () => {
  assert.equal(applicationOperation.operationId, 'getPanelUpgradeApplication');
  assert.deepEqual(applicationOperation.security, [{ sessionCookie: [] }]);
  assert.ok(applicationOperation.responses['200']);
  assert.ok(applicationOperation.responses['404'], '未确认或不属于当前账号时返回 404');
});

test('真实契约：回执状态枚举与前端展示一一对应', () => {
  const status = document.components.schemas.PanelUpgradeApplication.properties.status;
  assert.deepEqual(status.enum, ['pending', 'succeeded', 'failed', 'rolled_back', 'recovery_required']);
  for (const value of status.enum) {
    assert.ok(applicationStatusMeta(value).label.length > 0, `${value} 必须有中文状态名`);
  }
  const required = document.components.schemas.PanelUpgradeApplication.required;
  for (const field of ['id', 'archiveSha256', 'version', 'status']) {
    assert.ok(required.includes(field), `回执必须包含 ${field}`);
  }
});

test('真实契约：预检结果给出 applyAvailable 与拒绝原因，签名包含 verified', () => {
  const result = document.components.schemas.SystemUpgradeInspectionResult;
  assert.ok(result.required.includes('applyAvailable'));
  assert.equal(result.properties.applyAvailable.type, 'boolean');
  assert.equal(result.properties.applyUnavailableReason.type, 'string');
  assert.deepEqual(result.properties.signatureStatus.enum, ['absent', 'present_unverified', 'verified']);
  assert.equal(signatureMeta('verified').tone, 'green');
});

test('真实契约：按契约形状构造的回执能被前端解析', () => {
  const sample = {
    id: 'a'.repeat(32),
    archiveSha256: 'b'.repeat(64),
    version: '0.1.8+upgrade-test.1',
    status: 'pending',
    message: '已记录升级确认，等待独立执行器回执，期间面板可能断开',
  };
  const parsed = parsePanelUpgradeApplication(sample);
  assert.ok(parsed, '契约中的必填字段应能通过解析');
  assert.equal(parsed.status, 'pending');
  assert.equal(applicationStatusMeta(parsed.status).terminal, false);
});

/* 以下为节点 Agent 升级（选点、直传、批次回执）的纯逻辑测试 */

const ARCHIVE_SHA = 'a'.repeat(64);
const OTHER_SHA = 'b'.repeat(64);

const targetsSample = {
  archiveSha256: ARCHIVE_SHA,
  size: 1024,
  targets: [
    {
      nodeId: 'node-1',
      name: '节点一',
      eligible: true,
      os: 'linux',
      arch: 'amd64',
      agentVersion: '0.1.0',
    },
    {
      nodeId: 'node-2',
      name: '节点二',
      eligible: false,
      reason: '维护下线，暂停新操作',
    },
  ],
};

const batchSample = {
  id: 'batch-1',
  inspectionId: 'inspection-1',
  archiveSha256: ARCHIVE_SHA,
  size: 1024,
  createdAt: '2026-12-08T00:00:00Z',
  targets: [
    {
      nodeId: 'node-1',
      name: '节点一',
      status: 'pending',
    },
    {
      nodeId: 'node-2',
      name: '节点二',
      status: 'failed',
      message: '节点不可达',
      uploadId: 'upload-1',
      prepareTaskId: '12',
      applyTaskId: '13',
    },
  ],
};

test('节点回执状态：十类状态的中文名、配色、活动与终态', () => {
  const cases = [
    ['pending', '等待上传', 'grey', true, false],
    ['uploading', '上传中', 'blue', true, false],
    ['preparing', '准备中', 'blue', true, false],
    ['applying', '应用中', 'blue', true, false],
    ['updated', '已更新', 'green', false, true],
    ['alreadyCurrent', '无需更新', 'green', false, true],
    ['failed', '失败', 'red', false, true],
    ['rolledBack', '已回退', 'amber', false, true],
    ['needsReview', '待核查', 'amber', false, false],
    ['notSubmitted', '未提交', 'grey', false, true],
  ];
  for (const [status, label, tone, active, terminal] of cases) {
    const meta = nodeTargetStatusMeta(status);
    assert.equal(meta.label, label);
    assert.equal(meta.tone, tone);
    assert.equal(meta.active, active);
    assert.equal(meta.terminal, terminal);
    assert.equal(isActiveNodeApplicationTargetStatus(status), active);
    assert.equal(isTerminalNodeApplicationStatus(status), terminal);
  }
  const unknown = nodeTargetStatusMeta('new_status');
  assert.equal(unknown.label, 'new_status');
  assert.equal(unknown.tone, 'grey');
  assert.equal(unknown.terminal, true);
  assert.equal(nodeTargetStatusMeta('').label, '未识别状态');
});

test('批次摘要：只有全部已更新/无需更新才称已完成，未知状态不猜成功', () => {
  const active = nodeBatchSummary([{ nodeId: 'n', name: 'n', status: 'preparing' }]);
  assert.equal(active.label, '进行中');
  assert.equal(active.active, true);
  assert.equal(active.good, false);

  const good = nodeBatchSummary([
    { nodeId: 'n1', name: 'n1', status: 'updated' },
    { nodeId: 'n2', name: 'n2', status: 'alreadyCurrent' },
  ]);
  assert.equal(good.label, '已完成');
  assert.equal(good.good, true);

  const failed = nodeBatchSummary([
    { nodeId: 'n1', name: 'n1', status: 'updated' },
    { nodeId: 'n2', name: 'n2', status: 'failed' },
  ]);
  assert.equal(failed.label, '有失败');
  assert.equal(failed.good, false);

  const review = nodeBatchSummary([{ nodeId: 'n', name: 'n', status: 'needsReview' }]);
  assert.equal(review.label, '待核对');

  const unknown = nodeBatchSummary([{ nodeId: 'n', name: 'n', status: 'new_status' }]);
  assert.equal(unknown.label, '有未识别状态');
  assert.equal(unknown.good, false);

  assert.equal(nodeBatchSummary([]).label, '没有目标');
  assert.match(nodeBatchCountsText(batchSample.targets), /等待上传 1/);
  assert.match(nodeBatchCountsText(batchSample.targets), /失败 1/);
  assert.equal(nodeBatchCountsText([]), '没有节点');
});

test('节点批次终态：存在等待/准备/应用中的节点时继续轮询', () => {
  assert.equal(isNodeBatchTerminal(batchSample), false);
  assert.equal(
    isNodeBatchTerminal({
      ...batchSample,
      targets: batchSample.targets.map((target) => ({ ...target, status: 'updated' })),
    }),
    true,
  );
  assert.equal(
    isNodeBatchTerminal({
      ...batchSample,
      targets: [{ nodeId: 'n', name: 'n', status: 'needsReview' }],
    }),
    false,
    '待核查状态仍会由后端继续核对，页面保留只读轮询',
  );
  assert.equal(isNodeBatchTerminal({ ...batchSample, targets: [] }), true);
});

test('节点资格只由包内 gsm-agent 决定，不用面板签名或平台推断', () => {
  assert.equal(
    nodeAgentIncluded({
      nodeComponents: [{ id: 'gsm-agent', kind: 'agent', version: '0.1.0', dependencies: [] }],
    }),
    true,
  );
  assert.equal(
    nodeAgentIncluded({
      nodeComponents: [{ id: 'some-plugin', kind: 'plugin', version: '1', dependencies: [] }],
    }),
    false,
  );
  assert.equal(nodeAgentIncluded(undefined), false);
});

test('插件候选与批次身份：独立包可选单插件或多插件，混合包与文件执行器包不开放插件', () => {
  const one = { kind: 'plugin', id: 'plugin.one' };
  const two = { kind: 'plugin', id: 'plugin.two' };
  assert.deepEqual(nodePluginChoices({ nodeComponents: [one, two] }), ['plugin.one', 'plugin.two']);
  assert.deepEqual(nodePluginChoices({ nodeComponents: [one, { kind: 'agent', id: 'gsm-agent' }] }), []);
  assert.deepEqual(nodePluginChoices({ nodeComponents: [one], auxiliaryComponents: [{ kind: 'fileExecutor' }] }), []);
  const agent = parseNodeApplicationBatch(batchSample);
  const plugin = parseNodeApplicationBatch({ ...batchSample, componentId: 'plugin.one' });
  assert.equal(sameNodeBatch(agent, plugin), false);
  assert.equal(sameNodeBatch(plugin, { ...plugin }), true);
  assert.equal(nodeTargetsPath('a/b', ['plugin.one']), '/api/v1/system-upgrade/inspections/a%2Fb/node-targets?componentId=plugin.one');
  assert.equal(nodeTargetsPath('a', ['plugin/x']), '/api/v1/system-upgrade/inspections/a/node-targets?componentId=plugin%2Fx');
  assert.equal(
    nodeTargetsPath('a', ['plugin.two', 'plugin.one']),
    '/api/v1/system-upgrade/inspections/a/node-targets?componentIds=plugin.one%2Cplugin.two',
    '多选按排序后逗号拼接，避免同组合产生不同地址',
  );
  assert.equal(
    nodeTargetsPath('a', ['plugin.one']),
    '/api/v1/system-upgrade/inspections/a/node-targets?componentId=plugin.one',
    '单选保持原 componentId 参数',
  );
  assert.equal(nodeTargetsPath('a', ['gsm-agent']), '/api/v1/system-upgrade/inspections/a/node-targets');
});

test('文件组件组合只识别 Linux x86_64 v2 双组件；Windows 包仍为独立插件', () => {
  const plugin = { kind: 'plugin', id: 'file.manager' };
  const executor = { kind: 'fileExecutor', id: 'gsm-file-executor' };
  const combo = { manifestVersion: 2, targetOS: 'linux', targetArch: 'x86_64', nodeComponents: [plugin], auxiliaryComponents: [executor] };
  assert.equal(nodeFileComponentsIncluded(combo), true);
  assert.deepEqual(nodePluginChoices(combo), []);
  for (const other of [
    { manifestVersion: 1 }, { manifestVersion: 3 }, { targetOS: 'windows' }, { targetArch: 'aarch64' },
    { panel: {} }, { nodeComponents: [] }, { nodeComponents: [plugin, plugin] },
    { nodeComponents: [plugin, { kind: 'agent', id: 'gsm-agent' }] },
    { nodeComponents: [{ ...plugin, kind: 'agent' }] }, { nodeComponents: [{ ...plugin, id: 'other' }] },
    { auxiliaryComponents: [] }, { auxiliaryComponents: [executor, executor] },
    { auxiliaryComponents: [{ ...executor, kind: 'devClient' }] }, { auxiliaryComponents: [{ ...executor, id: 'other' }] },
  ]) assert.equal(nodeFileComponentsIncluded({ ...combo, ...other }), false);
  const windows = { ...combo, targetOS: 'windows', auxiliaryComponents: [] };
  assert.equal(nodeFileComponentsIncluded(windows), false);
  assert.deepEqual(nodePluginChoices(windows), ['file.manager']);
  assert.deepEqual(nodePluginChoices({ nodeComponents: [{ kind: 'plugin', id: FILE_COMPONENTS_ID }] }), []);
  assert.match(nodeComponentLabel(FILE_COMPONENTS_ID), /文件组件组合.*file\.manager.*gsm-file-executor/);
  assert.equal(nodeComponentLabel('file.manager'), 'file.manager');
});

test('发行包选择器允许 Windows ZIP，上传保留原始文件', () => {
  const page = readFileSync(new URL('../src/pages/system-upgrade/UpgradePage.tsx', import.meta.url), 'utf8');
  const input = page.match(/<input\s+ref=\{fileInputRef\}[\s\S]*?\/>/)?.[0];
  assert.ok(input);
  assert.match(input, /type="file"/);
  assert.doesNotMatch(input, /\baccept=/);
  assert.match(page, /支持 Windows ZIP 与 Linux TAR\.GZ/);
  assert.match(page, /uploadInspection\(selected,/);
});

test('组合目标和回执保留组件身份、节点原因与原批次核对', () => {
  assert.equal(nodeTargetsPath('i', [FILE_COMPONENTS_ID]), '/api/v1/system-upgrade/inspections/i/node-targets?componentId=file.manager%2Bgsm-file-executor');
  const options = parseNodeTargets({ ...targetsSample, componentId: FILE_COMPONENTS_ID });
  assert.equal(options.componentId, FILE_COMPONENTS_ID);
  assert.deepEqual(options.componentIds, [FILE_COMPONENTS_ID]);
  assert.equal(options.targets[1].eligible, false);
  assert.equal(options.targets[1].reason, '维护下线，暂停新操作');
  const batch = parseNodeApplicationBatch({ ...batchSample, componentId: FILE_COMPONENTS_ID });
  const submission = {
    componentIds: [FILE_COMPONENTS_ID],
    inspectionId: batch.inspectionId,
    confirmationId: batch.id,
    archiveSha256: batch.archiveSha256,
    size: batch.size,
    nodeIds: ['node-1', 'node-2'],
    createdAt: 1,
  };
  assert.equal(findBatchForSubmission([batch], submission), batch);
  assert.equal(findBatchForSubmission([{ ...batch, componentId: 'file.manager', componentIds: ['file.manager'] }], submission), undefined);
  useWindowStorage();
  storeNodeSubmission(submission);
  assert.deepEqual(readNodeSubmission(), submission);
  storeNodeBatch({
    componentIds: [FILE_COMPONENTS_ID],
    inspectionId: batch.inspectionId,
    batchId: batch.id,
    archiveSha256: batch.archiveSha256,
    size: batch.size,
    startedAt: 1,
  });
  assert.deepEqual(readNodeBatch().componentIds, [FILE_COMPONENTS_ID]);
  for (const status of ['updated', 'alreadyCurrent', 'rolledBack', 'needsReview']) {
    const receipt = parseNodeApplicationBatch({ ...batch, targets: [{ nodeId: 'n', name: '节点', status }] });
    assert.equal(receipt.targets[0].status, status);
    assert.notEqual(nodeTargetStatusMeta(status).label, status);
  }
});

test('节点升级路径：预检/批次/票据/通知都按编号编码', () => {
  assert.equal(NODE_APPLICATIONS_PATH, '/api/v1/system-upgrade/node-applications');
  assert.equal(
    nodeTargetsPath('a/b'),
    '/api/v1/system-upgrade/inspections/a%2Fb/node-targets',
  );
  assert.equal(
    nodeApplicationsPath('a/b'),
    '/api/v1/system-upgrade/inspections/a%2Fb/node-applications',
  );
  assert.equal(nodeApplicationPath('batch/1'), '/api/v1/system-upgrade/node-applications/batch%2F1');
  assert.equal(
    nodeTicketPath('batch/1', 'node 2'),
    '/api/v1/system-upgrade/node-applications/batch%2F1/nodes/node%202/ticket',
  );
  assert.equal(
    nodeUploadedPath('batch/1', 'node 2'),
    '/api/v1/system-upgrade/node-applications/batch%2F1/nodes/node%202/uploaded',
  );
});

test('节点目标解析：完整摘要、大小、资格、不可选原因与多组件集合', () => {
  const parsed = parseNodeTargets(targetsSample);
  assert.deepEqual(parsed, {
    ...targetsSample,
    componentId: 'gsm-agent',
    componentIds: ['gsm-agent'],
  });
  assert.equal(parseNodeTargets({ ...targetsSample, componentId: 'plugin.one' }).componentId, 'plugin.one');

  const multi = parseNodeTargets({
    ...targetsSample,
    componentId: 'plugin.one+plugin.two',
    componentIds: ['plugin.two', 'plugin.one'],
    targets: [
      {
        nodeId: 'node-1',
        name: '节点一',
        eligible: true,
        operation: 'mixed',
        installComponentIds: ['plugin.two'],
      },
      { nodeId: 'node-2', name: '节点二', eligible: true, operation: 'install' },
    ],
  });
  assert.deepEqual(multi.componentIds, ['plugin.one', 'plugin.two'], '组件集合按排序归一');
  assert.equal(multi.componentId, 'plugin.one+plugin.two');
  assert.equal(multi.targets[0].operation, 'mixed');
  assert.deepEqual(multi.targets[0].installComponentIds, ['plugin.two']);
  assert.equal(multi.targets[1].operation, 'install');
  assert.equal(multi.targets[1].installComponentIds, undefined);

  assert.equal(
    parseNodeTargets({ ...targetsSample, componentId: 'plugin.one', componentIds: ['plugin.two'] }),
    undefined,
    'componentId 与 componentIds 必须一致',
  );
  assert.equal(parseNodeTargets({ ...targetsSample, componentIds: [] }), undefined);
  assert.equal(parseNodeTargets({ ...targetsSample, componentIds: ['a', 'a'] }), undefined);
  assert.equal(
    parseNodeTargets({
      ...targetsSample,
      targets: [{ nodeId: 'n', name: 'n', eligible: true, installComponentIds: 'a' }],
    }),
    undefined,
  );

  assert.equal(parseNodeTargets({ ...targetsSample, componentId: '' }), undefined);
  assert.equal(parseNodeTargets({ ...targetsSample, archiveSha256: 'abc' }), undefined);
  assert.equal(parseNodeTargets({ ...targetsSample, size: 0 }), undefined);
  assert.equal(parseNodeTargets({ ...targetsSample, size: '1024' }), undefined);
  assert.equal(parseNodeTargets({ ...targetsSample, targets: 'none' }), undefined);
  assert.equal(
    parseNodeTargets({
      ...targetsSample,
      targets: [
        { nodeId: 'same', name: '一', eligible: true },
        { nodeId: 'same', name: '二', eligible: true },
      ],
    }),
    undefined,
    '重复节点 ID 不能静默保留',
  );
  assert.equal(
    parseNodeTargets({
      ...targetsSample,
      targets: [{ nodeId: 'n', name: 'n', eligible: 'yes' }],
    }),
    undefined,
  );
});

test('镜像节点更新提示：可选 updateNotice 原样保留，缺失或空白不影响旧接口与资格', () => {
  const notice = '重启同一镜像保留这次手工更新；换用不同镜像时，清单内同 ID 插件以镜像自带版本为准。';
  const parsed = parseNodeTargets({
    ...targetsSample,
    componentId: 'process.native',
    targets: [
      { ...targetsSample.targets[0], updateNotice: `  ${notice}  ` },
      { ...targetsSample.targets[1], updateNotice: notice },
    ],
  });
  assert.ok(parsed);
  assert.equal(parsed.targets[0].updateNotice, notice);
  assert.equal(parsed.targets[0].eligible, true);
  assert.equal(parsed.targets[0].reason, undefined);
  // 不可选节点仍以原 reason 为准，提示不改变资格或原因
  assert.equal(parsed.targets[1].eligible, false);
  assert.equal(parsed.targets[1].reason, '维护下线，暂停新操作');
  assert.equal(parsed.targets[1].updateNotice, notice);

  // 旧 API 没有字段、空串、空白或非字符串都不产生提示
  const legacy = parseNodeTargets(targetsSample);
  assert.equal('updateNotice' in legacy.targets[0], false);
  for (const value of ['', '   ', null, 42, {}, []]) {
    const one = parseNodeTargets({
      ...targetsSample,
      targets: [{ ...targetsSample.targets[0], updateNotice: value }],
    });
    assert.ok(one);
    assert.equal('updateNotice' in one.targets[0], false);
  }

  // 页面只对合格目标展示提示，不改变勾选/禁用与提交字段
  const page = readFileSync(new URL('../src/pages/system-upgrade/NodeUpgrade.tsx', import.meta.url), 'utf8');
  assert.match(page, /const updateNotice = \(target\.updateNotice \?\? ''\)\.trim\(\);/);
  assert.match(
    page,
    /eligible && updateNotice !== '' \? \([\s\S]*?styles\.noticeLine[\s\S]*?\{updateNotice\}[\s\S]*?\) : null\}/,
  );
  assert.match(page, /reason !== '' \? \([\s\S]*?styles\.nodeReason[\s\S]*?\{reason\}[\s\S]*?\) : !eligible/);
  assert.match(page, /disabled=\{!eligible \|\| submitting\}/);
  assert.doesNotMatch(page, /nodeIds[^\n]*updateNotice|updateNotice[^\n]*nodeIds/);
});

test('镜像管理的 Panel／Agent 本体：服务端不可更新原因原样展示，不误报可更新', () => {
  const panelReason = '容器版面板本体随镜像更新，不能从网页替换本体。';
  const items = buildUpgradeComponents({
    archiveSha256: 'a'.repeat(64),
    targetOS: 'linux',
    targetArch: 'x86_64',
    manifestVersion: 2,
    signatureStatus: 'verified',
    applyAvailable: false,
    applyUnavailableReason: ` ${panelReason} `,
    upgradeable: false,
    panel: {
      version: '0.2.0',
      panelSchema: 4,
      currentVersion: '0.1.9',
      currentSchema: 4,
      currentOS: 'linux',
      currentArch: 'x86_64',
      compatible: true,
      mismatches: [],
    },
    nodeComponents: [],
    auxiliaryComponents: [],
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].actionable, false);
  assert.equal(items[0].statusLabel, '不可更新');
  assert.equal(items[0].reason, panelReason);
  assert.equal(hasActionableComponent(items), false);
  // 仅有不可更新的面板时仍保留选中，以展示服务端原因而不是空白确认页
  assert.deepEqual(resolveDefaultSelection(items), { kind: 'panel' });

  const preview = readFileSync(
    new URL('../src/pages/system-upgrade/InspectionPreview.tsx', import.meta.url),
    'utf8',
  );
  assert.match(preview, /item\.reason === undefined \? null : \([\s\S]*?styles\.componentReason[\s\S]*?\{item\.reason\}/);
  const panelApply = readFileSync(
    new URL('../src/pages/system-upgrade/PanelApply.tsx', import.meta.url),
    'utf8',
  );
  assert.match(panelApply, /const applyAvailable = useUpgradeBlockReason\(\) === undefined && result\.applyAvailable === true;/);
  assert.match(panelApply, /disabled=\{!applyAvailable \|\| submitting\}/);

  // Agent 本体不可选时也展示节点逐台返回的容器原因，且不可勾选、不进入请求
  const agentReason = '容器节点的 Agent 本体随镜像更新，不能从网页更新本体';
  const targets = parseNodeTargets({
    ...targetsSample,
    componentId: 'gsm-agent',
    componentIds: undefined,
    targets: [
      { ...targetsSample.targets[0], eligible: false, reason: agentReason, updateNotice: undefined },
      { ...targetsSample.targets[1], eligible: true, updateNotice: agentReason },
    ],
  });
  assert.ok(targets);
  assert.equal(targets.targets[0].eligible, false);
  assert.equal(targets.targets[0].reason, agentReason);
  const page = readFileSync(new URL('../src/pages/system-upgrade/NodeUpgrade.tsx', import.meta.url), 'utf8');
  assert.match(page, /reason !== '' \? \([\s\S]*?\{reason\}[\s\S]*?\) : !eligible/);
  assert.match(page, /eligible && updateNotice !== '' \? \([\s\S]*?\{updateNotice\}/);
  assert.match(page, /const selectedTargets = useMemo\(\(\) => \{[\s\S]*?target\.eligible && selectedIds\.includes\(target\.nodeId\)/);
});

test('节点批次解析：状态原样保留、任务编号可作参考、缺字段不当作成功', () => {
  const parsed = parseNodeApplicationBatch(batchSample);
  assert.ok(parsed);
  assert.equal(parsed.id, 'batch-1');
  assert.equal(parsed.targets[1].status, 'failed');
  assert.equal(parsed.targets[1].message, '节点不可达');
  assert.equal(parsed.targets[1].prepareTaskId, '12');
  assert.equal(parsed.targets[1].applyTaskId, '13');

  const unknownStatus = parseNodeApplicationBatch({
    ...batchSample,
    targets: [{ nodeId: 'n', name: 'n', status: 'new_status' }],
  });
  assert.ok(unknownStatus);
  assert.equal(unknownStatus.targets[0].status, 'new_status');

  const list = parseNodeApplicationList({ batches: [batchSample] });
  assert.deepEqual(list, {
    batches: [{ ...batchSample, componentId: 'gsm-agent', componentIds: ['gsm-agent'] }],
  });
  assert.equal(parseNodeApplicationBatch({ ...batchSample, componentId: 'plugin.one' }).componentId, 'plugin.one');
  assert.equal(parseNodeApplicationBatch({ ...batchSample, componentId: null }), undefined);
  assert.equal(parseNodeApplicationList({}), undefined);
  assert.equal(parseNodeApplicationList({ batches: [{}] }), undefined);
  assert.equal(parseNodeApplicationBatch({ ...batchSample, createdAt: '' }), undefined);
  assert.equal(parseNodeApplicationBatch({ ...batchSample, size: -1 }), undefined);
  assert.equal(
    parseNodeApplicationBatch({ ...batchSample, targets: [{ nodeId: 'n', name: 'n' }] }),
    undefined,
  );
});

test('节点票据解析：地址、上传编号、有效期缺一不可；地址只做协议检查', () => {
  const ticket = {
    uploadId: 'upload-1',
    url: 'https://node.example/upload/one-time',
    expiresAt: '2026-12-08T00:05:00Z',
  };
  assert.deepEqual(parseNodeUploadTicket(ticket), ticket);
  assert.equal(parseNodeUploadTicket({ ...ticket, url: '' }), undefined);
  assert.equal(parseNodeUploadTicket({ ...ticket, uploadId: ' ' }), undefined);
  assert.equal(parseNodeUploadTicket({ ...ticket, expiresAt: undefined }), undefined);
  assert.equal(parseNodeUploadTicket(null), undefined);
});

test('确认记录与批次记录：刷新后可读，旧单选记录可迁移，损坏或禁用存储时不猜测', () => {
  const storage = useWindowStorage();
  const submission = {
    inspectionId: 'inspection-1',
    componentIds: ['gsm-agent'],
    confirmationId: 'c'.repeat(32),
    archiveSha256: ARCHIVE_SHA,
    size: 1024,
    nodeIds: ['node-1', 'node-2'],
    createdAt: 1_700_000_000_000,
  };
  storeNodeSubmission(submission);
  assert.deepEqual(readNodeSubmission(), submission);
  assert.ok(storage.getItem(NODE_SUBMISSION_KEY) !== null);
  clearNodeSubmission();
  assert.equal(readNodeSubmission(), undefined);

  const batchRecord = {
    componentIds: ['gsm-agent'],
    inspectionId: 'inspection-1',
    batchId: 'batch-1',
    archiveSha256: ARCHIVE_SHA,
    size: 1024,
    startedAt: 1_700_000_000_000,
  };
  storeNodeBatch(batchRecord);
  assert.deepEqual(readNodeBatch(), batchRecord);
  storeNodeBatch({ ...batchRecord, componentIds: ['plugin.one'] });
  assert.deepEqual(readNodeBatch().componentIds, ['plugin.one']);
  storeNodeSubmission({ ...submission, componentIds: ['plugin.one'] });
  assert.deepEqual(readNodeSubmission().componentIds, ['plugin.one']);
  assert.ok(storage.getItem(NODE_BATCH_KEY) !== null);
  clearNodeBatch();
  assert.equal(readNodeBatch(), undefined);

  // 旧版本本地记录只有 componentId/installNodeIds：读时迁移成新结构，不丢原批次
  storage.setItem(
    NODE_SUBMISSION_KEY,
    JSON.stringify({
      componentId: 'plugin.one',
      inspectionId: 'inspection-1',
      confirmationId: 'c'.repeat(32),
      archiveSha256: ARCHIVE_SHA,
      size: 1024,
      nodeIds: ['node-1', 'node-2'],
      installNodeIds: ['node-2'],
      createdAt: 1,
    }),
  );
  assert.deepEqual(readNodeSubmission(), {
    inspectionId: 'inspection-1',
    componentIds: ['plugin.one'],
    confirmationId: 'c'.repeat(32),
    archiveSha256: ARCHIVE_SHA,
    size: 1024,
    nodeIds: ['node-1', 'node-2'],
    installComponentsByNode: { 'node-2': ['plugin.one'] },
    createdAt: 1,
  });
  storage.setItem(
    NODE_BATCH_KEY,
    JSON.stringify({
      componentId: 'plugin.one',
      inspectionId: 'inspection-1',
      batchId: 'batch-1',
      archiveSha256: ARCHIVE_SHA,
      size: 1024,
      startedAt: 1,
    }),
  );
  assert.deepEqual(readNodeBatch().componentIds, ['plugin.one']);

  storage.setItem(NODE_SUBMISSION_KEY, '{oops');
  assert.equal(readNodeSubmission(), undefined);
  storage.setItem(
    NODE_SUBMISSION_KEY,
    JSON.stringify({ ...submission, nodeIds: [] }),
  );
  assert.equal(readNodeSubmission(), undefined);
  storage.setItem(
    NODE_SUBMISSION_KEY,
    JSON.stringify({
      ...submission,
      componentIds: ['plugin.one', 'plugin.two'],
      installComponentsByNode: { 'node-3': ['plugin.one'] },
    }),
  );
  assert.equal(readNodeSubmission(), undefined, '首装节点必须在本次节点集合内');
  storage.setItem(
    NODE_SUBMISSION_KEY,
    JSON.stringify({
      ...submission,
      componentIds: ['plugin.one', 'plugin.two'],
      installComponentsByNode: { 'node-1': ['plugin.three'] },
    }),
  );
  assert.equal(readNodeSubmission(), undefined, '首装组件必须在本次组件集合内');
  storage.setItem(
    NODE_SUBMISSION_KEY,
    JSON.stringify({
      ...submission,
      componentIds: ['plugin.one', 'plugin.two'],
      installComponentsByNode: { 'node-1': [] },
    }),
  );
  assert.equal(readNodeSubmission(), undefined, '空首装清单不是有效意图');

  globalThis.window = {
    sessionStorage: {
      getItem() {
        throw new Error('存储被禁用');
      },
      setItem() {
        throw new Error('存储被禁用');
      },
      removeItem() {
        throw new Error('存储被禁用');
      },
    },
  };
  assert.equal(readNodeSubmission(), undefined);
  assert.equal(readNodeBatch(), undefined);
  storeNodeSubmission(submission);
  storeNodeBatch(batchRecord);
  clearNodeSubmission();
  clearNodeBatch();
});

test('确认回执丢失时：只有预检、摘要、大小、组件集合与节点集合唯一匹配才采用批次', () => {
  const submission = {
    inspectionId: 'inspection-1',
    componentIds: ['gsm-agent'],
    confirmationId: 'batch-1',
    archiveSha256: ARCHIVE_SHA,
    size: 1024,
    nodeIds: ['node-1', 'node-2'],
    createdAt: 1,
  };
  const agentBatch = parseNodeApplicationBatch(batchSample);
  const other = parseNodeApplicationBatch({ ...batchSample, id: 'batch-2' });
  assert.equal(findBatchForSubmission([agentBatch], submission)?.id, 'batch-1');
  assert.equal(findBatchForSubmission([agentBatch, other], submission)?.id, 'batch-1');
  assert.equal(findBatchForSubmission([other], submission), undefined, '不能认领不同确认编号的历史批次');
  assert.equal(
    findBatchForSubmission([parseNodeApplicationBatch({ ...batchSample, componentId: 'plugin.one' })], submission),
    undefined,
  );
  assert.equal(
    findBatchForSubmission([agentBatch], { ...submission, componentIds: ['plugin.one'] }),
    undefined,
  );
  assert.equal(
    findBatchForSubmission(
      [parseNodeApplicationBatch({ ...batchSample, targets: batchSample.targets.slice(0, 1) })],
      submission,
    ),
    undefined,
  );
  assert.equal(
    findBatchForSubmission(
      [parseNodeApplicationBatch({ ...batchSample, archiveSha256: OTHER_SHA })],
      submission,
    ),
    undefined,
  );
});

test('插件安装与升级：单选用 installNodeIds，多选用逐节点首装组件并完整绑定对账', () => {
  // 单选：目标给出 install/upgrade，提交沿用旧字段
  const options = parseNodeTargets({
    ...targetsSample,
    componentId: 'plugin.one',
    targets: [
      { nodeId: 'node-1', name: '一', eligible: true, operation: 'install' },
      { nodeId: 'node-2', name: '二', eligible: true, operation: 'upgrade' },
      { nodeId: 'node-3', name: '三', eligible: false },
    ],
  });
  assert.deepEqual(options.targets.map((target) => target.operation), ['install', 'upgrade', undefined]);
  assert.equal(
    parseNodeTargets({
      ...targetsSample,
      targets: [{ nodeId: 'n', name: 'n', eligible: true, operation: 'other' }],
    }),
    undefined,
  );
  const singlePayload = nodeApplicationPayload({
    inspectionId: 'inspection-1',
    componentIds: ['plugin.one'],
    confirmationId: 'batch-1',
    archiveSha256: ARCHIVE_SHA,
    size: 1024,
    nodeIds: ['node-1', 'node-2'],
    installComponentsByNode: { 'node-1': ['plugin.one'] },
    createdAt: 1,
  });
  assert.deepEqual(singlePayload, {
    confirmationId: 'batch-1',
    archiveSha256: ARCHIVE_SHA,
    nodeIds: ['node-1', 'node-2'],
    componentId: 'plugin.one',
    installNodeIds: ['node-1'],
  });

  // 多选：mixed 目标必须带首装子集；缺清单或清单与意图矛盾时页面不猜
  const multiTargets = parseNodeTargets({
    ...targetsSample,
    componentId: 'plugin.one+plugin.two',
    componentIds: ['plugin.two', 'plugin.one'],
    targets: [
      {
        nodeId: 'node-1',
        name: '一',
        eligible: true,
        operation: 'mixed',
        installComponentIds: ['plugin.two'],
      },
      { nodeId: 'node-2', name: '二', eligible: true, operation: 'upgrade' },
      { nodeId: 'node-3', name: '三', eligible: true, operation: 'install' },
    ],
  });
  const installs = installComponentsByNode(['plugin.two', 'plugin.one'], multiTargets.targets);
  assert.deepEqual(installs, {
    'node-1': ['plugin.two'],
    'node-3': ['plugin.one', 'plugin.two'],
  });
  const multiSubmission = {
    inspectionId: 'inspection-1',
    componentIds: ['plugin.one', 'plugin.two'],
    confirmationId: 'batch-1',
    archiveSha256: ARCHIVE_SHA,
    size: 1024,
    nodeIds: ['node-1', 'node-2', 'node-3'],
    installComponentsByNode: installs,
    createdAt: 1,
  };
  const multiPayload = nodeApplicationPayload(multiSubmission);
  assert.deepEqual(multiPayload.componentIds, ['plugin.one', 'plugin.two'], '提交时组件排序');
  assert.equal(multiPayload.componentId, undefined, '多选不发送单选字段');
  assert.equal(multiPayload.installNodeIds, undefined);
  assert.deepEqual(multiPayload.installComponentsByNode, installs);
  assert.equal(installComponentsByNode(['plugin.one', 'plugin.two'], [{ nodeId: 'n', operation: 'mixed' }]), undefined);
  assert.equal(
    installComponentsByNode(['plugin.one', 'plugin.two'], [
      { nodeId: 'n', operation: 'mixed', installComponentIds: ['plugin.one', 'plugin.two'] },
    ]),
    undefined,
    '全选组件的混合意图应按安装处理，不做猜测',
  );
  assert.equal(
    installComponentsByNode(['plugin.one'], [{ nodeId: 'n', operation: 'mixed', installComponentIds: ['plugin.one'] }]),
    undefined,
  );

  // 对账：批次回执的组件集合、逐目标意图与首装子集必须与提交一致
  const multiBatch = parseNodeApplicationBatch({
    ...batchSample,
    componentId: 'plugin.one+plugin.two',
    componentIds: ['plugin.one', 'plugin.two'],
    targets: [
      {
        nodeId: 'node-1',
        name: '一',
        status: 'pending',
        operation: 'mixed',
        installComponentIds: ['plugin.two'],
      },
      { nodeId: 'node-2', name: '二', status: 'pending', operation: 'upgrade' },
      { nodeId: 'node-3', name: '三', status: 'pending', operation: 'install' },
    ],
  });
  assert.equal(findBatchForSubmission([multiBatch], multiSubmission), multiBatch);
  assert.equal(
    findBatchForSubmission([multiBatch], { ...multiSubmission, installComponentsByNode: {} }),
    undefined,
    '首装意图变化不能采用原批次',
  );
  assert.equal(
    findBatchForSubmission([multiBatch], {
      ...multiSubmission,
      installComponentsByNode: { ...installs, 'node-1': ['plugin.one'] },
    }),
    undefined,
  );
  assert.equal(
    findBatchForSubmission([multiBatch], { ...multiSubmission, componentIds: ['plugin.one'] }),
    undefined,
    '缺少或多出组件都不能采用原批次',
  );
  assert.equal(
    findBatchForSubmission(
      [
        {
          ...multiBatch,
          targets: [
            ...multiBatch.targets,
            { nodeId: 'node-4', name: '四', status: 'pending', operation: 'upgrade' },
          ],
        },
      ],
      multiSubmission,
    ),
    undefined,
  );
  assert.equal(
    sameNodeBatch(multiBatch, {
      ...multiBatch,
      targets: [
        { ...multiBatch.targets[0], installComponentIds: ['plugin.one'] },
        multiBatch.targets[1],
        multiBatch.targets[2],
      ],
    }),
    false,
    '首装子集变化要视为不同回执',
  );
  assert.equal(expectedTargetOperation(['plugin.one', 'plugin.two'], []), 'upgrade');
  assert.equal(expectedTargetOperation(['plugin.one', 'plugin.two'], ['plugin.one']), 'mixed');
  assert.equal(expectedTargetOperation(['plugin.one', 'plugin.two'], ['plugin.one', 'plugin.two']), 'install');

  // 显示：逐目标操作词与首装说明
  assert.equal(nodeOperationMeta('install').label, '安装');
  assert.equal(nodeOperationMeta('upgrade').label, '升级');
  assert.equal(nodeOperationMeta('mixed').label, '安装 + 升级');
  assert.equal(nodeOperationMeta(undefined).label, '未返回');
  assert.equal(nodeTargetStatusMeta('updated', 'install').label, '已安装');
  assert.equal(nodeTargetStatusMeta('updated', 'mixed').label, '已更新');

  // 本地记录保存多组件与首装意图，读回一致
  useWindowStorage();
  storeNodeSubmission(multiSubmission);
  assert.deepEqual(readNodeSubmission(), multiSubmission);
  storeNodeSubmission({ ...multiSubmission, installComponentsByNode: { 'node-9': ['plugin.one'] } });
  assert.equal(readNodeSubmission(), undefined, '首装节点必须属于本次提交');

  const page = readFileSync(new URL('../src/pages/system-upgrade/NodeUpgrade.tsx', import.meta.url), 'utf8');
  assert.match(page, /installComponentsByNode\(selectedComponentIds, selectedTargets\)/);
  assert.match(page, /nodeOperationMeta\(target\.operation\)/);
  assert.doesNotMatch(page, /installNodeIds: selectedTargets\.filter/);
});

test('确认编号：32 位小写十六进制，可重复生成且不撞车', () => {
  const first = createConfirmationId();
  const second = createConfirmationId();
  assert.match(first, /^[0-9a-f]{32}$/);
  assert.match(second, /^[0-9a-f]{32}$/);
  assert.notEqual(first, second);
});

const batchId = 'Batch_ID-1234567';
const nodeId = 'Node_1';
const uploadId = 'c'.repeat(32);
const proxyPath = (batch, node, upload) =>
  `/api/v1/system-upgrade/node-applications/${batch}/nodes/${node}/upload-content/${upload}`;
const proxyTicket = {
  transport: 'proxy', uploadId, url: proxyPath(batchId, nodeId, uploadId), expiresAt: '2026-12-15T00:00:00Z',
};
const legacyTicket = { uploadId, url: 'https://node.example/upload', expiresAt: proxyTicket.expiresAt };

test('同批目标可分别预检代理、直连和旧版；未知方式不按直连处理', () => {
  const targets = ['proxy', 'direct', undefined].map((uploadTransport, index) => ({
    ...targetsSample.targets[0], nodeId: `node-${index}`, uploadTransport,
  }));
  const result = parseNodeTargets({ ...targetsSample, targets });
  assert.deepEqual(result.targets.map(t => t.uploadTransport), ['proxy', 'direct', undefined]);
  assert.ok(!('uploadTransport' in result.targets[2]));
  for (const transport of ['unknown', '', null, ' proxy', false]) {
    assert.equal(parseNodeTargets({ ...targetsSample, targets: [{ ...targets[0], uploadTransport: transport }] }), undefined);
    assert.equal(parseNodeUploadTicket({ ...legacyTicket, transport }), undefined);
    assert.ok(resolveNodeUpload({ ...legacyTicket, transport }, batchId, nodeId, 'https:').issue);
  }
});

test('代理上传只允许原始同源路径，批次、节点、上传号逐个绑定，不归一化或拼接额外参数', () => {
  const { url } = proxyTicket;
  const resolve = (ticket, batch = batchId, node = nodeId) => resolveNodeUpload(ticket, batch, node, 'https:');
  assert.equal(resolve(parseNodeUploadTicket(proxyTicket)).url, url);
  assert.equal(resolveNodeUpload(proxyTicket, batchId, nodeId, 'http:').plaintext, true);
  for (const bad of [
    `https://panel.example${url}`, `//panel.example${url}`, `/${url}`, `${url}/`, `${url}?`, `${url}#`,
    `${url}?x=1`, `${url}#frag`, `${url}/extra`, `/../${url}`, url.replace('/nodes/', '/x/../nodes/'),
    url.replace('/nodes/', '/%2e%2e/nodes/'), url.replace('/nodes/', '/nodes%2f'), url.replace('/', '\\'),
    url.replace(batchId, 'a'.repeat(32)), url.replace(nodeId, 'Node_2'), url.replace(uploadId, 'a'.repeat(32)),
    ` ${url}`, `${url}\n`,
  ]) {
    assert.match(resolve({ ...proxyTicket, url: bad }).issue.message, /面板代理/);
  }
  for (const [batch, node, upload] of [
    ['a'.repeat(15), nodeId, uploadId], ['a'.repeat(129), nodeId, uploadId], [batchId, 'n'.repeat(129), uploadId],
    [batchId, '..', uploadId], [batchId, 'a/b', uploadId], [batchId, nodeId, 'C'.repeat(32)],
    [batchId, nodeId, 'c'.repeat(31)], [batchId, nodeId, '../x'],
  ]) {
    assert.ok(resolve({ ...proxyTicket, url: proxyPath(batch, node, upload), uploadId: upload }, batch, node).issue);
  }
  assert.equal(parseNodeUploadTicket({ ...proxyTicket, url: ` ${url}` }), undefined);
  assert.equal(parseNodeUploadTicket({ ...proxyTicket, uploadId: `${uploadId} ` }), undefined);
  assert.ok(resolve({ ...legacyTicket, url }).issue);
  assert.match(resolve({ ...legacyTicket, url: 'http://127.0.0.1/upload' }).issue.message, /混合内容/);
});

test('混合批次按票据 PUT 原文件：只有代理带同源凭据，失败不回退、不重试', async t => {
  // Node 直跑请求层时为无扩展名的相对导入补齐 .ts。
  const hook = registerHooks({
    resolve(specifier, context, next) {
      return next(specifier.startsWith('.') && !specifier.endsWith('.ts') ? `${specifier}.ts` : specifier, context);
    },
  });
  const { putArchiveToNode } = await import('../src/api/systemUpgrade.ts').finally(() => hook.deregister());
  const request = t.mock.method(globalThis, 'fetch', async () => new Response('传输中断', { status: 502 }));
  const file = new File(['abc'], 'package.zip', { type: 'application/zip' });
  const tickets = [proxyTicket, { ...legacyTicket, transport: 'direct' }, legacyTicket];
  for (const [index, ticket] of tickets.entries()) {
    const target = resolveNodeUpload(parseNodeUploadTicket(ticket), batchId, index ? `Node_${index + 1}` : nodeId, 'https:');
    await assert.rejects(putArchiveToNode(target, file), { status: 502, reason: '传输中断' });
    assert.equal(request.mock.callCount(), index + 1);
    const [url, init] = request.mock.calls[index].arguments;
    assert.equal(url, ticket.url);
    assert.equal(init.body, file);
    assert.equal(init.method, 'PUT');
    assert.equal(init.redirect, 'error');
    if (ticket.transport === 'proxy') {
      assert.equal(init.credentials, 'same-origin');
      assert.equal(init.mode, 'same-origin');
      assert.equal(new Headers(init.headers).get('Content-Type'), 'application/octet-stream');
    } else {
      assert.equal(init.credentials, 'omit');
      assert.equal(init.referrerPolicy, 'no-referrer');
    }
  }
});

test('代理上传失败提示核对原批次，不误导为浏览器信任节点证书问题', () => {
  for (const cause of ['network', 'aborted', 'timeout', 403, 502]) {
    const issue = proxyUploadIssue(cause);
    assert.match(issue.title, /面板代理/);
    assert.match(issue.message, /刷新原批次.*重传、重新签票或改为直连需手动操作/);
    assert.doesNotMatch(issue.message, /证书|跨域|TLS/);
    assert.equal(issue.uncertain, true);
  }
});

test('直传地址检查：只接受绝对 HTTP(S)，HTTPS 页面不降级到 HTTP', () => {
  const https = inspectTicketTransport('https://node.example/u', 'https:');
  assert.equal(https.protocol, 'https:');
  assert.equal(https.mixedContent, false);
  assert.equal(https.plaintext, false);

  const httpOnHttps = inspectTicketTransport('http://node.example/u', 'https:');
  assert.equal(httpOnHttps.protocol, 'http:');
  assert.equal(httpOnHttps.mixedContent, true);
  assert.equal(httpOnHttps.plaintext, true);

  const httpOnHttp = inspectTicketTransport('http://node.example/u', 'http:');
  assert.equal(httpOnHttp.mixedContent, false);
  assert.equal(httpOnHttp.plaintext, true);

  assert.match(inspectTicketTransport('/relative', 'https:').error, /绝对 URL/);
  assert.match(inspectTicketTransport('ftp://node.example/u', 'https:').error, /不受支持/);
  assert.match(
    inspectTicketTransport('https://user:pass@node.example/u', 'https:').error,
    /用户名或密码/,
  );
  assert.match(inspectTicketTransport('https://node.example/u#frag', 'https:').error, /片段/);
  assert.match(inspectTicketTransport('', 'https:').error, /没有返回直传地址/);
});

test('直传失败文案：区分混合内容、票据失效、限流、5xx、网络、超时与主动停止', () => {
  const mixed = uploadMixedContentIssue();
  assert.equal(mixed.tone, 'danger');
  assert.equal(mixed.uncertain, false);
  assert.match(mixed.message, /混合内容/);

  const forbidden = uploadHttpIssue(403, '票据过期', false);
  assert.equal(forbidden.tone, 'danger');
  assert.equal(forbidden.uncertain, false);
  assert.match(forbidden.message, /票据过期/);

  const full = uploadHttpIssue(413, '', false);
  assert.equal(full.tone, 'danger');
  assert.match(full.message, /上限/);

  const server = uploadHttpIssue(502, '', true);
  assert.equal(server.tone, 'warning');
  assert.equal(server.uncertain, true);
  assert.match(server.message, /HTTP 明文/);

  const network = uploadNetworkIssue(true);
  assert.equal(network.uncertain, true);
  assert.match(network.message, /证书/);
  assert.match(network.message, /跨域/);
  assert.match(network.message, /HTTP 明文/);

  assert.match(uploadTimeoutIssue().message, /30 分钟/);
  assert.equal(uploadAbortedIssue().uncertain, true);
});

test('提交失败分类与提示：明确未受理与结果不确定分开', () => {
  for (const status of [400, 401, 403, 404, 405, 409, 413, 415, 422]) {
    assert.match(nodeApplicationSubmitHint(status), /./);
  }
  assert.match(nodeApplicationSubmitHint(409), /在途|不可用/);
  assert.match(nodeApplicationSubmitHint(404), /预检/);
});

test('SHA-256：空串、abc、百万个 a 与分块喂入都符合标准向量', () => {
  assert.equal(new Sha256().digestHex(), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(
    new Sha256().update(new TextEncoder().encode('abc')).digestHex(),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  const million = new Uint8Array(1_000_000).fill(97);
  assert.equal(
    new Sha256().update(million).digestHex(),
    'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0',
  );

  const bytes = Uint8Array.from({ length: 131071 }, (_, index) => (index * 31 + 7) & 0xff);
  const oneShot = new Sha256().update(bytes).digestHex();
  const chunked = new Sha256();
  for (const value of bytes) {
    chunked.update(Uint8Array.of(value));
  }
  assert.equal(chunked.digestHex(), oneShot);
  assert.equal(oneShot, createHash('sha256').update(bytes).digest('hex'));
});

test('本地文件摘要：按原文件计算、进度到 100、摘要不符不通过', async () => {
  const bytes = Uint8Array.from({ length: 1024 * 1024 + 17 }, (_, index) => (index * 17 + 3) & 0xff);
  const expected = createHash('sha256').update(bytes).digest('hex');
  const file = new File([bytes], 'archive.bin');
  const progress = [];
  const digest = await hashFileSha256(file, (value) => progress.push(value));
  assert.equal(digest, expected);
  assert.ok(progress.length > 1);
  assert.equal(progress[progress.length - 1].percent, 100);

  const matched = await verifyFileSha256(file, expected.toUpperCase());
  assert.equal(matched.matches, true);
  assert.equal(matched.digest, expected);

  const mismatched = await verifyFileSha256(file, OTHER_SHA);
  assert.equal(mismatched.matches, false);

  // 超过单块 4 MiB 的文件必须分块续算，不能只覆盖第一块
  const largeBytes = Uint8Array.from(
    { length: 4 * 1024 * 1024 + 1234 },
    (_, index) => (index * 29 + 11) & 0xff,
  );
  const largeFile = new File([largeBytes], 'large-archive.bin');
  const largeDigest = await hashFileSha256(largeFile);
  assert.equal(largeDigest, createHash('sha256').update(largeBytes).digest('hex'));
});

test('本地文件摘要：取消时不把结果当成校验失败', async () => {
  const bytes = Uint8Array.from({ length: 1024 * 1024 + 17 }, (_, index) => index & 0xff);
  const file = new File([bytes], 'archive.bin');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => hashFileSha256(file, undefined, controller.signal),
    (error) => error instanceof Error && error.name === 'AbortError',
  );
});

test('真实契约：节点升级接口、请求体与批次状态枚举与页面一致', () => {
  const targets = document.paths['/api/v1/system-upgrade/inspections/{inspectionID}/node-targets'].get;
  assert.equal(targets.operationId, 'listNodeUpgradeTargets');
  assert.deepEqual(targets.security, [{ sessionCookie: [] }]);
  assert.ok(targets.parameters.some((item) => item.name === 'componentId' && item.in === 'query' && item.required !== true));

  const submit = document.paths['/api/v1/system-upgrade/inspections/{inspectionID}/node-applications'].post;
  assert.equal(submit.operationId, 'submitNodeUpgrade');
  assert.deepEqual(submit.security, [{ sessionCookie: [] }]);
  assert.equal(
    submit.requestBody.content['application/json'].schema.$ref,
    '#/components/schemas/NodeUpgradeConfirmation',
  );

  const list = document.paths['/api/v1/system-upgrade/node-applications'].get;
  assert.equal(list.operationId, 'listNodeUpgrades');
  const one = document.paths['/api/v1/system-upgrade/node-applications/{batchId}'].get;
  assert.equal(one.operationId, 'getNodeUpgrade');
  const ticket = document.paths['/api/v1/system-upgrade/node-applications/{batchId}/nodes/{nodeId}/ticket'].post;
  assert.equal(ticket.operationId, 'issueNodeUpgradeTicket');
  assert.deepEqual(ticket.security, [{ sessionCookie: [] }]);
  const uploaded = document.paths['/api/v1/system-upgrade/node-applications/{batchId}/nodes/{nodeId}/uploaded'].post;
  assert.equal(uploaded.operationId, 'checkNodeUpgradeUpload');

  const options = document.components.schemas.NodeUpgradeOptions;
  for (const field of ['archiveSha256', 'size', 'targets']) {
    assert.ok(options.required.includes(field), `NodeUpgradeOptions 必须包含 ${field}`);
  }
  assert.ok(options.required.includes('componentId'));
  assert.deepEqual(options.properties.targets.items.properties.operation.enum, [
    'install',
    'upgrade',
    'mixed',
  ]);
  assert.equal(options.properties.componentIds.type, 'array', '多选初筛返回 componentIds 数组');
  assert.ok(!options.required.includes('componentIds'));
  assert.equal(options.properties.targets.items.properties.installComponentIds.type, 'array');
  assert.equal(options.properties.targets.items.properties.updateNotice.type, 'string');
  assert.ok(!options.required.includes('updateNotice'), 'updateNotice 必须为可选字段');

  const confirmation = document.components.schemas.NodeUpgradeConfirmation;
  assert.equal(confirmation.properties.componentId.type, 'string');
  assert.ok(!confirmation.required.includes('componentId'));
  assert.equal(confirmation.properties.installNodeIds.type, 'array');
  assert.ok(!confirmation.required.includes('installNodeIds'));
  assert.equal(confirmation.properties.componentIds.type, 'array');
  assert.equal(confirmation.properties.componentIds.minItems, 2, '多选只用于两个以上组件');
  assert.equal(confirmation.properties.installComponentsByNode.type, 'object');
  assert.equal(
    confirmation.properties.installComponentsByNode.additionalProperties.type,
    'array',
  );
  for (const field of ['confirmationId', 'archiveSha256', 'nodeIds']) {
    assert.ok(confirmation.required.includes(field), `NodeUpgradeConfirmation 必须包含 ${field}`);
  }

  const batch = document.components.schemas.NodeUpgradeBatch;
  assert.ok(batch.required.includes('componentId'));
  for (const field of ['id', 'inspectionId', 'archiveSha256', 'size', 'createdAt', 'targets']) {
    assert.ok(batch.required.includes(field), `NodeUpgradeBatch 必须包含 ${field}`);
  }
  assert.deepEqual(batch.properties.targets.items.properties.operation.enum, [
    'install',
    'upgrade',
    'mixed',
  ]);
  assert.equal(batch.properties.componentIds.type, 'array');
  assert.equal(batch.properties.targets.items.properties.installComponentIds.type, 'array');
  const statusEnum = batch.properties.targets.items.properties.status.enum;
  assert.deepEqual(statusEnum, [
    'pending',
    'uploading',
    'preparing',
    'applying',
    'updated',
    'alreadyCurrent',
    'failed',
    'rolledBack',
    'needsReview',
    'notSubmitted',
  ]);
  for (const status of statusEnum) {
    assert.ok(nodeTargetStatusMeta(status).label.length > 0, `${status} 必须有中文状态名`);
  }
});

/* 以下为三步升级向导流程与组件归类的纯逻辑测试 */

test('三步向导：按当前阶段仅落入步骤一/二/三，结果态优先于预检态', () => {
  assert.equal(resolveWizardStep({ hasResultView: false, inspectionSucceeded: false }), 0);
  assert.equal(resolveWizardStep({ hasResultView: false, inspectionSucceeded: true }), 1);
  assert.equal(resolveWizardStep({ hasResultView: true, inspectionSucceeded: false }), 2);
  assert.equal(resolveWizardStep({ hasResultView: true, inspectionSucceeded: true }), 2);
});

test('三步向导：面板、Agent、混合包、插件包与文件组件组合的组件归类及默认选择', () => {
  const base = {
    archiveSha256: ARCHIVE_SHA,
    targetOS: 'linux',
    targetArch: 'x86_64',
    manifestVersion: 2,
    signatureStatus: 'verified',
    upgradeable: true,
    nodeComponents: [],
    auxiliaryComponents: [],
  };

  // 1. 仅面板包（可更新）
  const panelOnly = buildUpgradeComponents({
    ...base,
    applyAvailable: true,
    panel: {
      version: '0.2.0',
      panelSchema: 4,
      currentVersion: '0.1.9',
      currentSchema: 4,
      currentOS: 'linux',
      currentArch: 'x86_64',
      compatible: true,
      mismatches: [],
    },
  });
  assert.equal(panelOnly.length, 1);
  assert.equal(panelOnly[0].versionText, '0.1.9 → 0.2.0');
  assert.equal(panelOnly[0].actionable, true);
  assert.deepEqual(resolveDefaultSelection(panelOnly), { kind: 'panel' });
  assert.equal(hasOtherActionableTarget(panelOnly, { kind: 'panel' }), false);

  // 2. 混合包（面板不可更新 + Agent 可更新）→ 默认落到 Agent
  const mixedUnavailablePanel = buildUpgradeComponents({
    ...base,
    applyAvailable: false,
    applyUnavailableReason: '平台不匹配',
    panel: {
      version: '0.2.0',
      panelSchema: 4,
      currentVersion: '0.1.9',
      currentSchema: 4,
      currentOS: 'windows',
      currentArch: 'x86_64',
      compatible: false,
      mismatches: ['目标系统不一致'],
    },
    nodeComponents: [
      { id: 'gsm-agent', kind: 'agent', version: '0.2.0', dependencies: [] },
      { id: 'file.manager', kind: 'plugin', version: '0.2.0', dependencies: [] },
    ],
  });
  assert.equal(mixedUnavailablePanel.length, 3);
  assert.equal(mixedUnavailablePanel[0].actionable, false);
  assert.match(mixedUnavailablePanel[0].reason, /平台不匹配.*目标系统不一致/);
  assert.equal(mixedUnavailablePanel[1].actionable, true);
  assert.equal(mixedUnavailablePanel[2].actionable, false);
  assert.deepEqual(resolveDefaultSelection(mixedUnavailablePanel), {
    kind: 'node',
    componentIds: ['gsm-agent'],
  });

  // 3. 混合包（面板与 Agent 均可更新）→ 两者独立可选，允许回步骤二更新另一组件
  const mixedBoth = buildUpgradeComponents({
    ...base,
    applyAvailable: true,
    panel: {
      version: '0.2.0',
      panelSchema: 4,
      currentVersion: '0.1.9',
      currentSchema: 4,
      currentOS: 'linux',
      currentArch: 'x86_64',
      compatible: true,
      mismatches: [],
    },
    nodeComponents: [{ id: 'gsm-agent', kind: 'agent', version: '0.2.0', dependencies: [] }],
  });
  assert.deepEqual(resolveDefaultSelection(mixedBoth), { kind: 'panel' });
  assert.equal(hasOtherActionableTarget(mixedBoth, { kind: 'panel' }), true);
  assert.equal(
    hasOtherActionableTarget(mixedBoth, { kind: 'node', componentIds: ['gsm-agent'] }),
    true,
  );

  // 4. 独立单插件自动选中；多插件默认不预选
  const singlePlugin = buildUpgradeComponents({
    ...base,
    applyAvailable: false,
    nodeComponents: [{ id: 'plugin.one', kind: 'plugin', version: '1.0.0', dependencies: [] }],
  });
  assert.deepEqual(resolveDefaultSelection(singlePlugin), {
    kind: 'node',
    componentIds: ['plugin.one'],
  });

  const multiPlugin = buildUpgradeComponents({
    ...base,
    applyAvailable: false,
    nodeComponents: [
      { id: 'plugin.one', kind: 'plugin', version: '1.0.0', dependencies: [] },
      { id: 'plugin.two', kind: 'plugin', version: '2.0.0', dependencies: [] },
    ],
  });
  assert.equal(resolveDefaultSelection(multiPlugin), null);
  assert.equal(hasActionableComponent(multiPlugin), true);

  // 5. Linux x86_64 v2 文件组件组合：合并为单一可更新项，不重复列出执行器
  const fileCombo = buildUpgradeComponents({
    ...base,
    applyAvailable: false,
    nodeComponents: [{ id: 'file.manager', kind: 'plugin', version: '0.3.0', dependencies: [] }],
    auxiliaryComponents: [{ id: 'gsm-file-executor', kind: 'fileExecutor', version: '0.3.0', dependencies: [] }],
  });
  assert.equal(fileCombo.length, 1);
  assert.equal(fileCombo[0].kind, 'fileComponents');
  assert.deepEqual(resolveDefaultSelection(fileCombo), {
    kind: 'node',
    componentIds: [FILE_COMPONENTS_ID],
  });

  // 6. 无可更新项
  const emptyPkg = buildUpgradeComponents({
    ...base,
    applyAvailable: false,
    upgradeable: false,
    auxiliaryComponents: [{ id: 'dev-client', kind: 'devClient', version: '0.1.0', dependencies: [] }],
  });
  assert.equal(hasActionableComponent(emptyPkg), false);
  assert.equal(resolveDefaultSelection(emptyPkg), null);
  assert.equal(sameUpgradeSelection({ kind: 'panel' }, { kind: 'panel' }), true);
  assert.equal(sameUpgradeSelection({ kind: 'panel' }, { kind: 'node', componentIds: ['a'] }), false);
});

test('三步向导页面结构：固定展示三步且移除侧边说明与历史批次面板', () => {
  const page = readFileSync(new URL('../src/pages/system-upgrade/UpgradePage.tsx', import.meta.url), 'utf8');
  const steps = page.match(/<Steps\.Step\b/g) ?? [];
  assert.equal(steps.length, 3);
  assert.match(page, /title="上传压缩包"/);
  assert.match(page, /title="确认更新组件"/);
  assert.match(page, /title="更新结果"/);
  assert.doesNotMatch(page, /<aside\b/);
  assert.doesNotMatch(page, /本次工作范围/);
});

test('插件多选与全选：与面板互斥，取消到空表示什么都不选', () => {
  const base = {
    archiveSha256: ARCHIVE_SHA,
    targetOS: 'linux',
    targetArch: 'x86_64',
    manifestVersion: 2,
    signatureStatus: 'verified',
    upgradeable: true,
    applyAvailable: false,
    nodeComponents: [
      { id: 'plugin.one', kind: 'plugin', version: '1.0.0', dependencies: [] },
      { id: 'plugin.two', kind: 'plugin', version: '2.0.0', dependencies: [] },
    ],
    auxiliaryComponents: [],
  };
  const items = buildUpgradeComponents(base);
  assert.deepEqual(selectablePluginIds(items), ['plugin.one', 'plugin.two']);

  const first = toggleNodeComponent(null, 'plugin.two', true);
  assert.deepEqual(first, { kind: 'node', componentIds: ['plugin.two'] });
  const both = toggleNodeComponent(first, 'plugin.one', true);
  assert.deepEqual(both, { kind: 'node', componentIds: ['plugin.two', 'plugin.one'] });
  assert.equal(isNodeComponentSelected(both, 'plugin.one'), true);
  assert.equal(isNodeComponentSelected(both, 'panel'), false);
  const onlyFirst = toggleNodeComponent(both, 'plugin.two', false);
  assert.deepEqual(onlyFirst, { kind: 'node', componentIds: ['plugin.one'] });
  const empty = toggleNodeComponent(onlyFirst, 'plugin.one', false);
  assert.deepEqual(empty, { kind: 'node', componentIds: [] });
  assert.equal(isNodeComponentSelected(empty, 'plugin.one'), false);

  assert.deepEqual(toggleAllNodeComponents(items, true), {
    kind: 'node',
    componentIds: ['plugin.one', 'plugin.two'],
  });
  assert.deepEqual(toggleAllNodeComponents(items, false), { kind: 'node', componentIds: [] });

  // 与面板互斥：勾插件后不再选中面板；同集合不同顺序视为同一选择
  assert.equal(sameUpgradeSelection(both, { kind: 'node', componentIds: ['plugin.one', 'plugin.two'] }), true);
  assert.equal(sameUpgradeSelection(both, { kind: 'panel' }), false);
  assert.equal(hasOtherActionableTarget(items, both), false, '全选后没有其他可更新项');

  // Agent 与文件组件组合不进入多选集
  const agentItems = buildUpgradeComponents({
    ...base,
    nodeComponents: [{ id: 'gsm-agent', kind: 'agent', version: '0.1.0', dependencies: [] }],
  });
  assert.deepEqual(selectablePluginIds(agentItems), []);
  const comboItems = buildUpgradeComponents({
    ...base,
    targetOS: 'linux',
    nodeComponents: [{ id: 'file.manager', kind: 'plugin', version: '1.0.0', dependencies: [] }],
    auxiliaryComponents: [{ id: 'gsm-file-executor', kind: 'fileExecutor', version: '1.0.0', dependencies: [] }],
  });
  assert.deepEqual(selectablePluginIds(comboItems), []);
});

test('在途批次：只列本人服务端未终结批次，未领票节点单独计数', () => {
  const active = {
    ...batchSample,
    id: 'batch-active',
    createdAt: '2026-12-08T01:00:00Z',
  };
  const finished = {
    ...batchSample,
    id: 'batch-finished',
    createdAt: '2026-12-08T02:00:00Z',
    targets: batchSample.targets.map((target) => ({ ...target, status: 'updated' })),
  };
  const review = {
    ...batchSample,
    id: 'batch-review',
    createdAt: '2026-12-08T03:00:00Z',
    targets: [{ nodeId: 'node-1', name: '节点一', status: 'needsReview' }],
  };
  const ticketed = {
    ...batchSample,
    id: 'batch-ticketed',
    createdAt: '2026-12-08T00:00:00Z',
    targets: [
      { nodeId: 'node-1', name: '节点一', status: 'pending', uploadId: 'upload-1' },
      { nodeId: 'node-2', name: '节点二', status: 'uploading' },
    ],
  };
  const inFlight = inFlightNodeBatches([active, finished, review, ticketed]);
  assert.deepEqual(
    inFlight.map((batch) => batch.id),
    ['batch-review', 'batch-active', 'batch-ticketed'],
    '最新的在前，已完成批次与结果页分开',
  );
  assert.deepEqual(
    pendingUploadNodes(active).map((target) => target.nodeId),
    ['node-1'],
  );
  assert.deepEqual(pendingUploadNodes(ticketed), [], '已领票或已开始上传的节点不再重传');
});

test('任务中心只导航：仅本人未结束的节点任务提供升级页入口', () => {
  for (const type of [
    'node-upgrade.agent',
    'node-plugin.install',
    'node-plugin.upgrade',
    'node-plugin.bundle-upgrade',
  ]) {
    assert.equal(isNodeUpgradeTaskType(type), true, `${type} 应可导航到升级页`);
  }
  for (const type of ['system-upgrade.inspection', 'instance.start', 'node-plugin.enable', '']) {
    assert.equal(isNodeUpgradeTaskType(type), false, `${type} 不应导航到升级页`);
  }

  const task = (status, username = 'admin') => ({
    id: 1,
    ownerId: 1,
    username,
    type: 'node-plugin.upgrade',
    title: '节点插件更新',
    status,
    progress: 5,
    message: '等待向节点上传更新包',
    error: '',
    createdAt: '2026-12-11T03:09:21Z',
    updatedAt: '2026-12-11T03:09:21Z',
  });
  assert.equal(canResumeNodeUpgradeTask(task('queued'), 'admin'), true);
  assert.equal(canResumeNodeUpgradeTask(task('running'), 'admin'), true);
  assert.equal(canResumeNodeUpgradeTask(task('interrupted'), 'admin'), true);
  assert.equal(canResumeNodeUpgradeTask(task('succeeded'), 'admin'), false);
  assert.equal(canResumeNodeUpgradeTask(task('failed'), 'admin'), false);
  assert.equal(
    canResumeNodeUpgradeTask(task('running', 'other-admin'), 'admin'),
    false,
    '「全部任务」里其他管理员的卡不诱导续传',
  );
  assert.equal(canResumeNodeUpgradeTask(task('running', ''), 'admin'), false);
  assert.equal(
    canResumeNodeUpgradeTask({ ...task('running'), type: 'instance.start' }, 'admin'),
    false,
  );

  const modal = readFileSync(new URL('../src/components/TaskDetailModal.tsx', import.meta.url), 'utf8');
  assert.match(modal, /onResumeUpgrade/);
  assert.match(modal, /前往升级页续传/);
  const provider = readFileSync(new URL('../src/tasks/AsyncTasksProvider.tsx', import.meta.url), 'utf8');
  assert.match(provider, /canResumeNodeUpgradeTask\(selectedTask, user\.username\)/);
  assert.match(provider, /onNavigate\('upgrade'\)/);
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /<AsyncTasksProvider onNavigate=\{handleNavigate\}>/);
});

test('只有最新成功读取的普通部署可进入网页更新；单节点仍按实际目标限制', () => {
  assert.equal(upgradeBlockReason('ready', 'plugins'), undefined);
  assert.equal(upgradeBlockReason('ready', 'plugins', false), undefined);
  assert.equal(upgradeBlockReason('ready', 'plugins', true), OFFLINE_UPDATE);
  assert.equal(upgradeBlockReason('ready', 'standard', false), OFFLINE_UPDATE);
  for (const mode of [undefined, 'unavailable', 'other']) assert.ok(upgradeBlockReason('ready', mode));
  for (const phase of ['loading', 'error']) assert.ok(upgradeBlockReason(phase, 'plugins'));
  assert.ok(upgradeBlockReason('ready', 'plugins', null));
});

test('旧混合批次按节点核实，交错返回不串目标，库存不可用不能当成普通节点', async () => {
  let finish;
  const late = new Promise((resolve) => { finish = resolve; });
  const inventory = { bootId: 'boot', installed: [] };
  const seen = [];
  const checks = checkBatchPolicies(['locked', 'normal', 'broken', 'legacy', 'invalid'], async (id) => {
    seen.push(id);
    if (id === 'locked') return late;
    if (id === 'normal') return { ...inventory, offlineOnly: false };
    if (id === 'legacy') return inventory;
    if (id === 'invalid') return {};
    throw new Error('读取失败');
  });
  assert.equal(seen.length, 5);
  finish({ ...inventory, offlineOnly: true });
  const policies = await checks;
  assert.equal(policies.get('locked'), OFFLINE_UPDATE);
  assert.match(policies.get('broken'), /无法核实/);
  assert.match(policies.get('invalid'), /无法核实/);
  assert.deepEqual([...policies].filter(([, reason]) => !reason).map(([id]) => id), ['normal', 'legacy']);
});

test('标准部署保留只读回执，并拦截新归档、旧预检、原确认重试和自动直传', () => {
  const source = (name) => readFileSync(new URL(`../src/pages/system-upgrade/${name}.tsx`, import.meta.url), 'utf8');
  const page = source('UpgradePage');
  assert.match(page, /if \(readOnly \|\| uploadingRef.current/);
  assert.match(page, /readOnly \? null : selectedTarget\?\.kind === 'panel'/);
  assert.match(page, /mode="result"/);
  assert.match(source('PanelApply'), /useUpgradeBlockReason\(\) === undefined && result.applyAvailable/);
  const detail = source('NodeBatchDetail');
  assert.match(detail, /if \(!canRetry \|\| busyRef.current\)/);
  assert.match(detail, /autoStartDoneRef.current \|\| loading \|\| readOnly/);
  assert.match(detail, /reasons\?\.has\(target.nodeId\) && !reasons.get\(target.nodeId\)/);
  assert.match(detail, /useNodeApplicationPolling\(batchId/);
});

test('升级页结构：在途批次列表全页共享，直传时锁住批次切换，可复用同摘要文件', () => {
  const page = readFileSync(new URL('../src/pages/system-upgrade/UpgradePage.tsx', import.meta.url), 'utf8');
  assert.match(page, /<NodeBatchList/);
  assert.doesNotMatch(page, /currentStep === 2 \? null/, '结果视图也要保留在途批次入口');
  assert.match(page, /busy=\{uploading \|\| \(!readOnly && pendingUpload\) \|\| actionBusy\}/);
  assert.match(page, /onBusyChange=\{handleActionBusy\}/);

  const list = readFileSync(new URL('../src/pages/system-upgrade/NodeBatchList.tsx', import.meta.url), 'utf8');
  assert.match(list, /listNodeApplications\(\)/);
  assert.match(list, /inFlightNodeBatches\(all\)/);
  assert.match(list, /继续上传（/);
  assert.match(list, /核对回执/);
  assert.doesNotMatch(list, /sessionStorage/, '在途批次只从服务端读取');

  const detail = readFileSync(new URL('../src/pages/system-upgrade/NodeBatchDetail.tsx', import.meta.url), 'utf8');
  assert.match(detail, /pendingUploadNodes\(batch\)/);
  assert.match(detail, /verifyFileSha256\(/, '复用页面保留的压缩包也要校验原摘要');
  assert.match(detail, /candidateFile/);
  assert.match(detail, /pageStyles\.mono/);
});

test('确认回执丢失后按原确认编号只读自动核对，重发需手动操作确认或上传', () => {
  const detail = readFileSync(
    new URL('../src/pages/system-upgrade/NodeBatchDetail.tsx', import.meta.url),
    'utf8',
  );
  // 挂载时立即核对；页面可见时按轮询间隔静默调用 checkServer(true)，成功后交给 adoptBatch
  assert.match(detail, /void checkServer\(\);/);
  assert.match(
    detail,
    /setInterval\(\(\) => \{\s*if \(document\.visibilityState === 'visible'\) \{\s*void checkServer\(true\);\s*\}\s*\}, NODE_BATCH_POLL_MS\)/,
  );
  // 自动核对只读批次列表，绝不调用按原编号重试的 POST
  const intervalBlock = detail.slice(detail.indexOf('void checkServer(true)') - 160, detail.indexOf('void checkServer(true)') + 120);
  assert.doesNotMatch(intervalBlock, /retrySameConfirmation|createNodeApplication/);
  assert.match(detail, /const batches = await listNodeApplications\(\);/);
  assert.match(detail, /const matched = findBatchForSubmission\(batches, submission\);/);
  assert.match(detail, /adoptBatch\(matched\);/);
});
