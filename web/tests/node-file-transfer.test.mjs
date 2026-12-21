/**
 * 节点详情：实例文件传输设置（面板代理与面板下载限速）的纯逻辑回归。
 * 覆盖两值原子读取、范围/整数校验、脏值判断、保存回执未知时的读回核对、
 * 链路说明（节点→面板/用户、面板→普通用户、管理员不限速、关闭保留但不生效）
 * 以及换节点/卸载后迟到回执的丢弃闸门。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PANEL_DOWNLOAD_LIMIT_KIBPS_MAX,
  composeFileTransferSettings,
  fileTransferEffectText,
  formatPanelDownloadLimit,
  isFileTransferDirty,
  isUncertainFileTransferSave,
  readFileTransferSettings,
  reconcileFileTransferSave,
  shouldApplyNodeFileTransfer,
  validatePanelDownloadLimitInput,
} from '../src/pages/nodes/fileTransferProxyModel.ts';

test('文件传输设置读取：开关与限速必须同时合法，缺省/坏值不冒充默认值', () => {
  assert.deepEqual(
    readFileTransferSettings({ panelProxyEnabled: true, panelDownloadLimitKiBps: 0 }),
    {
      ok: true,
      value: { panelProxyEnabled: true, panelDownloadLimitKiBps: 0 },
    },
  );
  assert.deepEqual(
    readFileTransferSettings({
      panelProxyEnabled: false,
      panelDownloadLimitKiBps: PANEL_DOWNLOAD_LIMIT_KIBPS_MAX,
    }),
    {
      ok: true,
      value: { panelProxyEnabled: false, panelDownloadLimitKiBps: PANEL_DOWNLOAD_LIMIT_KIBPS_MAX },
    },
  );

  for (const value of [
    null,
    {},
    [],
    { panelProxyEnabled: true },
    { panelDownloadLimitKiBps: 0 },
    { panelProxyEnabled: 'true', panelDownloadLimitKiBps: 0 },
    { panelProxyEnabled: true, panelDownloadLimitKiBps: '0' },
    { panelProxyEnabled: true, panelDownloadLimitKiBps: -1 },
    { panelProxyEnabled: true, panelDownloadLimitKiBps: PANEL_DOWNLOAD_LIMIT_KIBPS_MAX + 1 },
    { panelProxyEnabled: true, panelDownloadLimitKiBps: 1.5 },
    { panelProxyEnabled: true, panelDownloadLimitKiBps: Number.NaN },
  ]) {
    assert.equal(readFileTransferSettings(value).ok, false);
  }
});

test('面板下载限速输入：0 表示不限速，小数/负数/空值/越界都拒绝', () => {
  assert.deepEqual(validatePanelDownloadLimitInput(0), { ok: true, value: 0 });
  assert.deepEqual(validatePanelDownloadLimitInput(1024), { ok: true, value: 1024 });
  assert.deepEqual(validatePanelDownloadLimitInput('2048'), { ok: true, value: 2048 });
  assert.deepEqual(validatePanelDownloadLimitInput(PANEL_DOWNLOAD_LIMIT_KIBPS_MAX), {
    ok: true,
    value: PANEL_DOWNLOAD_LIMIT_KIBPS_MAX,
  });

  for (const value of [
    undefined,
    null,
    '',
    -1,
    1.5,
    '1.5',
    '12KiB',
    Number.NaN,
    PANEL_DOWNLOAD_LIMIT_KIBPS_MAX + 1,
  ]) {
    const result = validatePanelDownloadLimitInput(value);
    assert.equal(result.ok, false);
    assert.ok(result.message.length > 0);
  }
});

test('请求体组合：开关与限速同一次提交，任一值非法都不生成请求', () => {
  assert.deepEqual(composeFileTransferSettings(true, '2048'), {
    ok: true,
    value: { panelProxyEnabled: true, panelDownloadLimitKiBps: 2048 },
  });
  assert.deepEqual(composeFileTransferSettings(false, 0), {
    ok: true,
    value: { panelProxyEnabled: false, panelDownloadLimitKiBps: 0 },
  });
  assert.equal(composeFileTransferSettings(true, '').ok, false);
  assert.equal(composeFileTransferSettings(false, '-1').ok, false);
});

test('显示与链路说明：两条限速链路分开，关闭代理保留限速值但不生效，管理员不限速', () => {
  assert.equal(formatPanelDownloadLimit(0), '不限速');
  assert.equal(formatPanelDownloadLimit(1024), '1,024 KiB/s');
  assert.equal(formatPanelDownloadLimit(PANEL_DOWNLOAD_LIMIT_KIBPS_MAX), '2,147,483,647 KiB/s');
  assert.equal(formatPanelDownloadLimit(-1), '—');

  const proxy = fileTransferEffectText(true, 2048);
  assert.match(proxy, /面板代理/);
  assert.match(proxy, /占用面板带宽/);
  assert.match(proxy, /节点下载限速作用于节点→面板/);
  assert.match(proxy, /面板下载每笔限制为 2,048 KiB\/s/);
  assert.match(proxy, /面板→普通用户/);
  assert.match(proxy, /超级管理下载始终不限速/);

  const direct = fileTransferEffectText(false, 0);
  assert.match(direct, /节点直连/);
  assert.match(direct, /客户端必须能访问 Agent 地址/);
  assert.match(direct, /节点下载限速直接作用于节点→用户/);
  assert.match(direct, /保留数值但不参与限速/);
  assert.match(direct, /超级管理下载始终不限速/);
});

test('脏值与保存回执：任一值变化即脏；未知时只读回核对，重发需手动操作', () => {
  const saved = { panelProxyEnabled: true, panelDownloadLimitKiBps: 1024 };
  assert.equal(
    isFileTransferDirty(saved, { panelProxyEnabled: true, panelDownloadLimitKiBps: '1024' }),
    false,
  );
  assert.equal(
    isFileTransferDirty(saved, { panelProxyEnabled: false, panelDownloadLimitKiBps: '1024' }),
    true,
  );
  assert.equal(
    isFileTransferDirty(saved, { panelProxyEnabled: true, panelDownloadLimitKiBps: '2048' }),
    true,
  );
  assert.equal(
    isFileTransferDirty(saved, { panelProxyEnabled: true, panelDownloadLimitKiBps: 'abc' }),
    true,
  );
  assert.equal(
    isFileTransferDirty(
      { panelProxyEnabled: false, panelDownloadLimitKiBps: 0 },
      { panelProxyEnabled: false, panelDownloadLimitKiBps: '0' },
    ),
    false,
  );

  assert.deepEqual(
    reconcileFileTransferSave(saved, { panelProxyEnabled: true, panelDownloadLimitKiBps: 1024 }),
    { state: 'confirmed', value: saved },
  );
  assert.deepEqual(
    reconcileFileTransferSave(saved, { panelProxyEnabled: false, panelDownloadLimitKiBps: 1024 }),
    { state: 'mismatch', value: { panelProxyEnabled: false, panelDownloadLimitKiBps: 1024 } },
  );
  assert.deepEqual(
    reconcileFileTransferSave(saved, { panelProxyEnabled: true, panelDownloadLimitKiBps: 2048 }),
    { state: 'mismatch', value: { panelProxyEnabled: true, panelDownloadLimitKiBps: 2048 } },
  );
  assert.deepEqual(reconcileFileTransferSave(saved, null), { state: 'unavailable' });
  assert.deepEqual(reconcileFileTransferSave(saved, { panelProxyEnabled: true }), {
    state: 'unavailable',
  });
});

test('回执未知判定：网络/超时/5xx 才读回，4xx 是明确拒绝', () => {
  assert.equal(isUncertainFileTransferSave({ status: 0 }), true);
  assert.equal(isUncertainFileTransferSave({ status: 500 }), true);
  assert.equal(isUncertainFileTransferSave({ status: 502 }), true);
  assert.equal(isUncertainFileTransferSave({ status: 400 }), false);
  assert.equal(isUncertainFileTransferSave({ status: 409 }), false);
  assert.equal(isUncertainFileTransferSave(null), false);
});

test('节点作用域闸门：换节点或卸载后迟到的读取/保存回执一律丢弃', () => {
  assert.equal(
    shouldApplyNodeFileTransfer({ requestNodeId: 'node-a', currentNodeId: 'node-a', mounted: true }),
    true,
  );
  assert.equal(
    shouldApplyNodeFileTransfer({ requestNodeId: 'node-a', currentNodeId: 'node-b', mounted: true }),
    false,
  );
  assert.equal(
    shouldApplyNodeFileTransfer({ requestNodeId: 'node-a', currentNodeId: 'node-a', mounted: false }),
    false,
  );
  assert.equal(
    shouldApplyNodeFileTransfer({ requestNodeId: '', currentNodeId: '', mounted: true }),
    false,
  );
});
