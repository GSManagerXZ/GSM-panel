/**
 * 节点详情：普通用户文件下载限速的纯逻辑回归。
 * 覆盖默认无限制(0)、范围/整数校验、显示、保存回执未知的读回核对、
 * 影响文案（仅本节点、超级管理不限速）以及换节点/卸载后迟到回执的丢弃闸门。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  USER_FILE_DOWNLOAD_LIMIT_KIBPS_MAX,
  fileDownloadLimitEffectText,
  formatFileDownloadLimit,
  isFileDownloadLimitDirty,
  isUncertainFileDownloadSave,
  readFileDownloadLimitSettings,
  reconcileFileDownloadSave,
  shouldApplyNodeFileDownload,
  validateFileDownloadLimitInput,
} from '../src/pages/nodes/fileDownloadLimitModel.ts';

test('节点设置读取：只接受 0 到上限的整数，缺省/坏值不冒充 0', () => {
  assert.deepEqual(readFileDownloadLimitSettings({ userFileDownloadLimitKiBps: 0 }), {
    ok: true,
    value: 0,
    settings: { userFileDownloadLimitKiBps: 0 },
  });
  assert.equal(
    readFileDownloadLimitSettings({
      userFileDownloadLimitKiBps: USER_FILE_DOWNLOAD_LIMIT_KIBPS_MAX,
    }).ok,
    true,
  );
  for (const value of [
    null,
    {},
    { userFileDownloadLimitKiBps: '0' },
    { userFileDownloadLimitKiBps: -1 },
    { userFileDownloadLimitKiBps: USER_FILE_DOWNLOAD_LIMIT_KIBPS_MAX + 1 },
    { userFileDownloadLimitKiBps: 1.5 },
    { userFileDownloadLimitKiBps: Number.NaN },
  ]) {
    assert.equal(readFileDownloadLimitSettings(value).ok, false);
  }
});

test('输入校验：0 表示不限速，小数/负数/空值/越界都拒绝', () => {
  assert.deepEqual(validateFileDownloadLimitInput(0), { ok: true, value: 0 });
  assert.deepEqual(validateFileDownloadLimitInput(1024), { ok: true, value: 1024 });
  assert.deepEqual(validateFileDownloadLimitInput('2048'), { ok: true, value: 2048 });
  assert.deepEqual(validateFileDownloadLimitInput(USER_FILE_DOWNLOAD_LIMIT_KIBPS_MAX), {
    ok: true,
    value: USER_FILE_DOWNLOAD_LIMIT_KIBPS_MAX,
  });

  for (const value of [undefined, null, '', -1, 1.5, '1.5', '12KiB', Number.NaN, USER_FILE_DOWNLOAD_LIMIT_KIBPS_MAX + 1]) {
    const result = validateFileDownloadLimitInput(value);
    assert.equal(result.ok, false);
    assert.ok(result.message.length > 0);
  }
});

test('显示与影响文案：0 明确为不限速，非零带千分位，只作用本节点', () => {
  assert.equal(formatFileDownloadLimit(0), '不限速');
  assert.equal(formatFileDownloadLimit(1024), '1,024 KiB/s');
  assert.equal(formatFileDownloadLimit(USER_FILE_DOWNLOAD_LIMIT_KIBPS_MAX), '2,147,483,647 KiB/s');
  assert.equal(formatFileDownloadLimit(-1), '—');

  assert.match(fileDownloadLimitEffectText(0), /不限速/);
  assert.match(fileDownloadLimitEffectText(0), /本节点/);
  assert.match(fileDownloadLimitEffectText(0), /MCP/);
  assert.match(fileDownloadLimitEffectText(0), /面板代理/);
  assert.match(fileDownloadLimitEffectText(0), /节点→面板/);
  assert.match(fileDownloadLimitEffectText(0), /节点→用户/);
  assert.match(fileDownloadLimitEffectText(0), /已签发/);
  assert.match(fileDownloadLimitEffectText(0), /超级管理/);
  assert.match(fileDownloadLimitEffectText(2048), /2,048 KiB\/s/);
  assert.match(fileDownloadLimitEffectText(2048), /本节点/);
  assert.match(fileDownloadLimitEffectText(2048), /面板代理/);
  assert.match(fileDownloadLimitEffectText(2048), /上传/);
});

test('脏值与保存回执：未知时只读回核对，重发需手动操作', () => {
  assert.equal(isFileDownloadLimitDirty(0, 1), true);
  assert.equal(isFileDownloadLimitDirty(1, 1), false);
  assert.equal(isFileDownloadLimitDirty(1, undefined), false);
  assert.equal(isFileDownloadLimitDirty(0, '0'), false);
  assert.equal(isFileDownloadLimitDirty(0, '0012'), true);
  assert.equal(isFileDownloadLimitDirty(0, '1.5'), true);
  assert.equal(isFileDownloadLimitDirty(0, ''), true);

  assert.deepEqual(reconcileFileDownloadSave(128, { userFileDownloadLimitKiBps: 128 }), {
    state: 'confirmed',
    value: 128,
  });
  assert.deepEqual(reconcileFileDownloadSave(128, { userFileDownloadLimitKiBps: 0 }), {
    state: 'mismatch',
    value: 0,
  });
  assert.deepEqual(reconcileFileDownloadSave(128, null), { state: 'unavailable' });
  assert.deepEqual(reconcileFileDownloadSave(128, { userFileDownloadLimitKiBps: '128' }), {
    state: 'unavailable',
  });
});

test('回执未知判定：网络/超时/5xx 才读回，4xx 是明确拒绝', () => {
  assert.equal(isUncertainFileDownloadSave({ status: 0 }), true);
  assert.equal(isUncertainFileDownloadSave({ status: 500 }), true);
  assert.equal(isUncertainFileDownloadSave({ status: 502 }), true);
  assert.equal(isUncertainFileDownloadSave({ status: 400 }), false);
  assert.equal(isUncertainFileDownloadSave({ status: 409 }), false);
  assert.equal(isUncertainFileDownloadSave(null), false);
});

test('节点作用域闸门：换节点或卸载后迟到的读取/保存回执一律丢弃', () => {
  assert.equal(
    shouldApplyNodeFileDownload({ requestNodeId: 'node-a', currentNodeId: 'node-a', mounted: true }),
    true,
  );
  assert.equal(
    shouldApplyNodeFileDownload({ requestNodeId: 'node-a', currentNodeId: 'node-b', mounted: true }),
    false,
  );
  assert.equal(
    shouldApplyNodeFileDownload({ requestNodeId: 'node-a', currentNodeId: 'node-a', mounted: false }),
    false,
  );
  assert.equal(
    shouldApplyNodeFileDownload({ requestNodeId: '', currentNodeId: '', mounted: true }),
    false,
  );
});
