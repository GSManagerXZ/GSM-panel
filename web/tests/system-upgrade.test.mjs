/**
 * 面板自升级前端（确认与回执）的纯逻辑与契约测试。
 * 用 Node 自带的测试运行器执行：npm run test:upgrade。
 * 最后一组用例读取后端嵌入的唯一事实源 api/openapi.json，确认前端按真实契约判定与展示。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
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
