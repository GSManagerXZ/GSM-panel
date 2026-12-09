/**
 * 面板自升级前端（确认与回执）的纯逻辑与契约测试。
 * 用 Node 自带的测试运行器执行：npm run test:upgrade。
 * 最后一组用例读取后端嵌入的唯一事实源 api/openapi.json，确认前端按真实契约判定与展示。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
  findBatchForSubmission,
  inspectTicketTransport,
  isActiveNodeApplicationTargetStatus,
  isNodeBatchTerminal,
  isTerminalNodeApplicationStatus,
  nodeAgentIncluded,
  nodeComponentLabel,
  nodeFileComponentsIncluded,
  nodePluginChoices,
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
  resolveDefaultSelection,
  resolveWizardStep,
  sameUpgradeSelection,
} from '../src/lib/systemUpgradeFlow.ts';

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
    ['uploading', '直传中', 'blue', true, false],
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

test('插件候选与批次身份：独立包单选，混合包与文件执行器包不开放插件', () => {
  const one = { kind: 'plugin', id: 'plugin.one' };
  const two = { kind: 'plugin', id: 'plugin.two' };
  assert.deepEqual(nodePluginChoices({ nodeComponents: [one, two] }), ['plugin.one', 'plugin.two']);
  assert.deepEqual(nodePluginChoices({ nodeComponents: [one, { kind: 'agent', id: 'gsm-agent' }] }), []);
  assert.deepEqual(nodePluginChoices({ nodeComponents: [one], auxiliaryComponents: [{ kind: 'fileExecutor' }] }), []);
  const agent = parseNodeApplicationBatch(batchSample);
  const plugin = parseNodeApplicationBatch({ ...batchSample, componentId: 'plugin.one' });
  assert.equal(sameNodeBatch(agent, plugin), false);
  assert.equal(sameNodeBatch(plugin, { ...plugin }), true);
  assert.equal(nodeTargetsPath('a/b', 'plugin.one'), '/api/v1/system-upgrade/inspections/a%2Fb/node-targets?componentId=plugin.one');
  assert.equal(nodeTargetsPath('a', 'plugin/x'), '/api/v1/system-upgrade/inspections/a/node-targets?componentId=plugin%2Fx');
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
  assert.equal(nodeTargetsPath('i', FILE_COMPONENTS_ID), '/api/v1/system-upgrade/inspections/i/node-targets?componentId=file.manager%2Bgsm-file-executor');
  const options = parseNodeTargets({ ...targetsSample, componentId: FILE_COMPONENTS_ID });
  assert.equal(options.componentId, FILE_COMPONENTS_ID);
  assert.equal(options.targets[1].eligible, false);
  assert.equal(options.targets[1].reason, '维护下线，暂停新操作');
  const batch = parseNodeApplicationBatch({ ...batchSample, componentId: FILE_COMPONENTS_ID });
  const submission = { componentId: FILE_COMPONENTS_ID, inspectionId: batch.inspectionId, confirmationId: batch.id, archiveSha256: batch.archiveSha256, size: batch.size, nodeIds: ['node-1', 'node-2'], createdAt: 1 };
  assert.equal(findBatchForSubmission([batch], submission), batch);
  assert.equal(findBatchForSubmission([{ ...batch, componentId: 'file.manager' }], submission), undefined);
  useWindowStorage();
  storeNodeSubmission(submission);
  assert.deepEqual(readNodeSubmission(), submission);
  storeNodeBatch({ componentId: FILE_COMPONENTS_ID, inspectionId: batch.inspectionId, batchId: batch.id, archiveSha256: batch.archiveSha256, size: batch.size, startedAt: 1 });
  assert.equal(readNodeBatch().componentId, FILE_COMPONENTS_ID);
  for (const status of ['updated', 'alreadyCurrent', 'rolledBack', 'needsReview']) {
    const receipt = parseNodeApplicationBatch({ ...batch, targets: [{ nodeId: 'n', name: '节点', status }] });
    assert.equal(receipt.targets[0].status, status);
    assert.notEqual(nodeTargetStatusMeta(status).label, status);
  }
});

test('节点升级路径：预检/批次/票据/通知都按编号编码，且不生成直传代理路径', () => {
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

test('节点目标解析：完整摘要、大小、资格与不可选原因', () => {
  const parsed = parseNodeTargets(targetsSample);
  assert.deepEqual(parsed, { ...targetsSample, componentId: 'gsm-agent' });
  assert.equal(parseNodeTargets({ ...targetsSample, componentId: 'plugin.one' }).componentId, 'plugin.one');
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
  assert.deepEqual(list, { batches: [{ ...batchSample, componentId: 'gsm-agent' }] });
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

test('确认记录与批次记录：刷新后可读，损坏或禁用存储时不猜测', () => {
  const storage = useWindowStorage();
  const submission = {
    inspectionId: 'inspection-1',
    confirmationId: 'c'.repeat(32),
    archiveSha256: ARCHIVE_SHA,
    size: 1024,
    nodeIds: ['node-1', 'node-2'],
    createdAt: 1_700_000_000_000,
  };
  storeNodeSubmission(submission);
  assert.deepEqual(readNodeSubmission(), { ...submission, componentId: 'gsm-agent' });
  assert.ok(storage.getItem(NODE_SUBMISSION_KEY) !== null);
  clearNodeSubmission();
  assert.equal(readNodeSubmission(), undefined);

  const batchRecord = {
    inspectionId: 'inspection-1',
    batchId: 'batch-1',
    archiveSha256: ARCHIVE_SHA,
    size: 1024,
    startedAt: 1_700_000_000_000,
  };
  storeNodeBatch(batchRecord);
  assert.deepEqual(readNodeBatch(), { ...batchRecord, componentId: 'gsm-agent' });
  storeNodeBatch({ ...batchRecord, componentId: 'plugin.one' });
  assert.equal(readNodeBatch().componentId, 'plugin.one');
  storeNodeSubmission({ ...submission, componentId: 'plugin.one' });
  assert.equal(readNodeSubmission().componentId, 'plugin.one');
  assert.ok(storage.getItem(NODE_BATCH_KEY) !== null);
  clearNodeBatch();
  assert.equal(readNodeBatch(), undefined);

  storage.setItem(NODE_SUBMISSION_KEY, '{oops');
  assert.equal(readNodeSubmission(), undefined);
  storage.setItem(
    NODE_SUBMISSION_KEY,
    JSON.stringify({ ...submission, nodeIds: [] }),
  );
  assert.equal(readNodeSubmission(), undefined);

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

test('确认回执丢失时：只有预检、摘要、大小与节点集合唯一匹配才采用批次', () => {
  const submission = {
    inspectionId: 'inspection-1',
    confirmationId: 'batch-1',
    archiveSha256: ARCHIVE_SHA,
    size: 1024,
    nodeIds: ['node-1', 'node-2'],
    createdAt: 1,
  };
  const other = { ...batchSample, id: 'batch-2' };
  assert.equal(findBatchForSubmission([batchSample], submission)?.id, 'batch-1');
  assert.equal(findBatchForSubmission([batchSample, other], submission)?.id, 'batch-1');
  assert.equal(findBatchForSubmission([other], submission), undefined, '不能认领不同确认编号的历史批次');
  assert.equal(findBatchForSubmission([{ ...batchSample, componentId: 'plugin.one' }], submission), undefined);
  assert.equal(findBatchForSubmission([batchSample], { ...submission, componentId: 'plugin.one' }), undefined);
  assert.equal(
    findBatchForSubmission(
      [{ ...batchSample, targets: batchSample.targets.slice(0, 1) }],
      submission,
    ),
    undefined,
  );
  assert.equal(
    findBatchForSubmission([{ ...batchSample, archiveSha256: OTHER_SHA }], submission),
    undefined,
  );
});

test('插件混合安装与升级：目标、回执和恢复关联保留安装意图', () => {
  const options = parseNodeTargets({ ...targetsSample, componentId: 'plugin.one', targets: [
    { nodeId: 'node-1', name: '一', eligible: true, operation: 'install' },
    { nodeId: 'node-2', name: '二', eligible: true, operation: 'upgrade' },
    { nodeId: 'node-3', name: '三', eligible: false },
  ] });
  assert.deepEqual(options.targets.map((target) => target.operation), ['install', 'upgrade', undefined]);
  assert.equal(parseNodeTargets({ ...targetsSample, targets: [{ nodeId: 'n', name: 'n', eligible: true, operation: 'other' }] }), undefined);
  const batch = parseNodeApplicationBatch({ ...batchSample, componentId: 'plugin.one', targets: [
    { nodeId: 'node-1', name: '一', operation: 'install', status: 'updated' },
    { nodeId: 'node-2', name: '二', status: 'updated' },
  ] });
  const submission = { inspectionId: batch.inspectionId, componentId: batch.componentId, confirmationId: batch.id, archiveSha256: batch.archiveSha256, size: batch.size, nodeIds: ['node-1', 'node-2'], installNodeIds: ['node-1'], createdAt: 1 };
  assert.equal(findBatchForSubmission([batch], submission), batch);
  assert.equal(findBatchForSubmission([batch], { ...submission, installNodeIds: [] }), undefined);
  assert.equal(findBatchForSubmission([batch], { ...submission, installNodeIds: ['node-2'] }), undefined);
  assert.equal(findBatchForSubmission([batch], { ...submission, installNodeIds: ['node-3'] }), undefined);
  assert.equal(sameNodeBatch(batch, { ...batch, targets: batch.targets.map(({ operation, ...target }) => target) }), false);
  assert.equal(nodeTargetStatusMeta('updated', 'install').label, '已安装');
  assert.equal(nodeTargetStatusMeta('updated').label, '已更新');
  assert.equal(nodeBatchCountsText(batch.targets), '已安装 1 · 已更新 1');
  useWindowStorage();
  storeNodeSubmission(submission);
  assert.deepEqual(readNodeSubmission(), submission);
  storeNodeSubmission({ ...submission, installNodeIds: ['node-3'] });
  assert.equal(readNodeSubmission(), undefined);
  storeNodeSubmission({ ...submission, installNodeIds: ['node-1', 'node-1'] });
  assert.equal(readNodeSubmission(), undefined);
  assert.equal(parseNodeApplicationBatch({ ...batch, targets: [{ nodeId: 'n', name: 'n', status: 'updated', operation: 'other' }] }), undefined);
  assert.equal(parseNodeApplicationBatch({ ...batch, targets: [batch.targets[0], batch.targets[0]] }), undefined);
  const page = readFileSync(new URL('../src/pages/system-upgrade/NodeUpgrade.tsx', import.meta.url), 'utf8');
  assert.match(page, /installNodeIds: selectedTargets\.filter\(\(target\) => target\.operation === 'install'\)/);
  assert.match(page, /installNodeIds: record\.installNodeIds/);
  assert.match(page, /target\.operation === 'install' \? '安装' : '升级'/);
});

test('确认编号：32 位小写十六进制，可重复生成且不撞车', () => {
  const first = createConfirmationId();
  const second = createConfirmationId();
  assert.match(first, /^[0-9a-f]{32}$/);
  assert.match(second, /^[0-9a-f]{32}$/);
  assert.notEqual(first, second);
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
  assert.deepEqual(options.properties.targets.items.properties.operation.enum, ['install', 'upgrade']);
  const confirmation = document.components.schemas.NodeUpgradeConfirmation;
  assert.equal(confirmation.properties.componentId.type, 'string');
  assert.ok(!confirmation.required.includes('componentId'));
  assert.equal(confirmation.properties.installNodeIds.type, 'array');
  assert.ok(!confirmation.required.includes('installNodeIds'));
  for (const field of ['confirmationId', 'archiveSha256', 'nodeIds']) {
    assert.ok(confirmation.required.includes(field), `NodeUpgradeConfirmation 必须包含 ${field}`);
  }
  const batch = document.components.schemas.NodeUpgradeBatch;
  assert.ok(batch.required.includes('componentId'));
  for (const field of ['id', 'inspectionId', 'archiveSha256', 'size', 'createdAt', 'targets']) {
    assert.ok(batch.required.includes(field), `NodeUpgradeBatch 必须包含 ${field}`);
  }
  assert.deepEqual(batch.properties.targets.items.properties.operation.enum, ['install', 'upgrade']);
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
    componentId: 'gsm-agent',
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
  assert.equal(hasOtherActionableTarget(mixedBoth, { kind: 'node', componentId: 'gsm-agent' }), true);

  // 4. 独立单插件自动选中；多插件默认不预选
  const singlePlugin = buildUpgradeComponents({
    ...base,
    applyAvailable: false,
    nodeComponents: [{ id: 'plugin.one', kind: 'plugin', version: '1.0.0', dependencies: [] }],
  });
  assert.deepEqual(resolveDefaultSelection(singlePlugin), { kind: 'node', componentId: 'plugin.one' });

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
    componentId: FILE_COMPONENTS_ID,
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
  assert.equal(sameUpgradeSelection({ kind: 'panel' }, { kind: 'node', componentId: 'a' }), false);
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
