/**
 * 节点管理页的纯逻辑与契约测试：`node --test tests/nodes.test.mjs`。
 * 覆盖状态映射、插件动作前置条件、本地候选只读核对、强停绑定、
 * 配置编辑（大整数原样保留）与接入表单校验。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apiVersionText,
  buildNodePayload,
  candidateInstallState,
  composeConfigText,
  configFieldsFor,
  configModeMeta,
  configOutcomeMeta,
  connectionActionMeta,
  fingerprintText,
  forceStopPayload,
  forceStopTarget,
  generationText,
  installedStateTags,
  isUncertainNodeStatus,
  isWindowsNodeOs,
  locationText,
  nodeInteractive,
  nodeStatusMeta,
  pluginActionDescriptors,
  pluginConfigDescriptor,
  pluginDisplayName,
  problemCodeLabel,
  problemSummary,
  shortDigest,
  steamcmdDirectoryText,
  stoppingGenerationsText,
  targetText,
  transportOf,
  validateConfigFields,
  validateConfigText,
  validateNodeDraft,
  validateSteamcmdDirectory,
} from '../src/pages/nodes/model.ts';

const installedBase = {
  metadata: {
    pluginId: 'run.instance',
    name: '实例管理',
    description: '',
    version: '1.2.3',
  },
  packageDigest: 'a'.repeat(64),
  enabled: true,
  generation: '7',
  workerGeneration: '7',
  stoppingGenerations: [],
  uninstallPending: false,
  customReload: true,
  hasEditableConfig: true,
};

const inventoryBase = {
  bootId: 'boot-1',
  supportsReload: true,
  supportsConfigEdit: true,
  installed: [],
  candidates: [],
  catalogProblems: [],
  capabilities: [],
};

const draft = {
  name: '机房 A',
  endpoint: 'https://192.0.2.10:9443',
  token: 'secret-token',
  fingerprint: '',
  clearFingerprint: false,
};

test('节点状态：已知状态有中文名与语义色，未知值原样且不可交互', () => {
  assert.deepEqual(nodeStatusMeta('online'), { label: '在线', tone: 'green', known: true });
  assert.deepEqual(nodeStatusMeta('offline'), { label: '离线', tone: 'red', known: true });
  assert.deepEqual(nodeStatusMeta('maintenance'), { label: '维护下线', tone: 'amber', known: true });
  assert.deepEqual(nodeStatusMeta('draining'), { label: 'draining', tone: 'grey', known: false });
  assert.equal(nodeStatusMeta('  ').label, '未识别状态');

  assert.equal(nodeInteractive('online'), true);
  assert.equal(nodeInteractive('offline'), false);
  assert.equal(nodeInteractive('maintenance'), false);
  assert.equal(nodeInteractive('unknown'), false);
});

test('接入地址：只有显式 http:// 标为明文 h2c，不自动降级或猜测', () => {
  assert.deepEqual(transportOf('https://host:9443'), { scheme: 'https', label: 'TLS', plaintext: false });
  assert.deepEqual(transportOf('HTTP://host:8080'), { scheme: 'http', label: '明文 h2c', plaintext: true });
  assert.deepEqual(transportOf('host:9443'), { scheme: 'unknown', label: '地址未识别', plaintext: false });
  assert.equal(transportOf('').plaintext, false);
});

test('事实字段：API 版本、平台、指纹与 uint64 代次都按字符串展示', () => {
  assert.equal(apiVersionText(1, 8), 'API 1.8');
  assert.equal(apiVersionText(0, 0), 'API 0.0');
  assert.equal(apiVersionText(1, undefined), '未读取');

  assert.equal(locationText({ os: 'linux', arch: 'x86_64' }), 'linux/x86_64');
  assert.equal(locationText({ os: 'linux' }), 'linux');
  assert.equal(locationText({}), '—');

  assert.equal(fingerprintText(''), '未指定（校验系统信任）');
  assert.equal(fingerprintText('AB:CD'), 'AB:CD');

  assert.equal(generationText('18446744073709551615'), '18446744073709551615');
  assert.equal(generationText(''), '—');
  assert.equal(generationText(undefined), '—');

  assert.equal(stoppingGenerationsText(['2', '3']), '停止中 Worker 代次：2、3');
  assert.equal(stoppingGenerationsText([]), undefined);
  assert.equal(stoppingGenerationsText(undefined), undefined);

  assert.equal(shortDigest('a'.repeat(64), 8), 'aaaaaaaa…');
  assert.equal(shortDigest('abc'), 'abc');
  assert.equal(shortDigest(''), '—');
});

test('插件名称与目标平台：缺名字回退插件 ID，缺平台不展示', () => {
  assert.equal(pluginDisplayName({ pluginId: 'p', name: '名字', description: '', version: '1' }), '名字');
  assert.equal(pluginDisplayName({ pluginId: 'p', name: ' ', description: '', version: '1' }), 'p');
  assert.equal(pluginDisplayName({ pluginId: '', name: '', description: '', version: '1' }), '未命名插件');
  assert.equal(targetText({ os: 'linux', arch: 'arm64' }), 'linux/arm64');
  assert.equal(targetText({}), undefined);
  assert.equal(targetText(undefined), undefined);
});

test('插件状态标签：故障、卸载未完成与原生重载分别标注', () => {
  const tags = installedStateTags({
    ...installedBase,
    problem: { code: 'PLUGIN_PROBLEM_CODE_LIFECYCLE_FAILURE', message: '失败' },
    uninstallPending: true,
  }).map((item) => item.label);
  assert.deepEqual(tags, ['已启用', '有故障', '卸载未完成', '支持原位重载']);

  const disabled = installedStateTags({ ...installedBase, enabled: false, customReload: true }).map(
    (item) => item.label,
  );
  assert.deepEqual(disabled, ['已禁用'], '禁用后不再标原位重载');
});

test('问题码：已知枚举给中文名，未知码原样；原因文本保留代码与相关插件', () => {
  assert.equal(problemCodeLabel('PLUGIN_PROBLEM_CODE_PLATFORM_MISMATCH'), '平台不匹配');
  assert.equal(problemCodeLabel('CANDIDATE_CHANGED'), '候选包已变化');
  assert.equal(problemCodeLabel('SOMETHING_NEW'), 'SOMETHING_NEW');
  assert.equal(problemCodeLabel(''), '');

  const summary = problemSummary({
    code: 'PLUGIN_PROBLEM_CODE_CANDIDATE_CHANGED',
    message: '候选包已变化，请刷新',
    relatedPluginIds: [' a ', 'b', ''],
  });
  assert.match(summary, /候选包已变化，请刷新/);
  assert.match(summary, /PLUGIN_PROBLEM_CODE_CANDIDATE_CHANGED/);
  assert.match(summary, /相关插件：a、b/);

  const withoutMessage = problemSummary({ code: 'PLUGIN_PROBLEM_CODE_DEPENDENCY', message: ' ' });
  assert.match(withoutMessage, /节点返回失败码/);
  assert.match(withoutMessage, /依赖不满足/);
  assert.equal(problemSummary(undefined), '');
});

test('本地候选只读：不可选或摘要缺失只用于展示原因', () => {
  const ok = {
    metadata: { pluginId: 'p', name: '插件', description: '', version: '1' },
    archiveSha256: 'b'.repeat(64),
    packageDigest: 'c'.repeat(64),
    selectable: true,
  };
  assert.deepEqual(candidateInstallState(ok), { ok: true });

  const notSelectable = candidateInstallState({
    ...ok,
    selectable: false,
    problem: { code: 'PLUGIN_PROBLEM_CODE_PLATFORM_MISMATCH', message: '目标平台不符' },
  });
  assert.equal(notSelectable.ok, false);
  assert.match(notSelectable.reason, /目标平台不符/);

  const missingDigest = candidateInstallState({ ...ok, packageDigest: ' ' });
  assert.equal(missingDigest.ok, false);
  assert.match(missingDigest.reason, /摘要/);
});

test('强停绑定 Worker 代次与 bootId，不用普通 generation 猜测', () => {
  const installed = { ...installedBase, generation: '12', workerGeneration: '13' };
  assert.equal(forceStopTarget(installed), '13');
  assert.deepEqual(forceStopPayload('boot-1', installed), {
    action: 'forceStop',
    bootId: 'boot-1',
    generation: '13',
  });
  assert.equal(forceStopTarget({ ...installed, workerGeneration: undefined }), undefined);
  assert.equal(forceStopPayload('boot-1', { ...installed, workerGeneration: undefined }), undefined);
  assert.equal(forceStopPayload('  ', installed), undefined);
});

test('标准面板或标准节点仅去掉独立卸载，不改变启停、重载与按代次强停', () => {
  for (const enabled of [false, true]) {
    const installed = { ...installedBase, enabled };
    const normal = pluginActionDescriptors(installed, inventoryBase).filter((item) => item.visible);
    assert.ok(normal.some((item) => item.action === 'uninstall'));
    for (const [offlineOnly, panelBlocked] of [[true, false], [false, true], [true, true]]) {
      const actual = pluginActionDescriptors(installed, { ...inventoryBase, offlineOnly }, panelBlocked);
      assert.deepEqual(actual.filter((item) => item.visible), normal.filter((item) => item.action !== 'uninstall'));
    }
  }
});

test('插件动作前置条件：重载只看节点 supportsReload，customReload 只影响重载方式', () => {
  const descriptors = pluginActionDescriptors(installedBase, inventoryBase);
  const byAction = Object.fromEntries(descriptors.map((item) => [item.action, item]));
  assert.equal(byAction.enable.visible, false, '已启用时不显示启用');
  assert.equal(byAction.disable.visible, true);
  assert.equal(byAction.reload.blockedReason, undefined);
  assert.equal(byAction.forceStop.blockedReason, undefined);
  assert.equal(byAction.uninstall.blockedReason, undefined);

  const disabled = pluginActionDescriptors({ ...installedBase, enabled: false }, inventoryBase);
  const disabledMap = Object.fromEntries(disabled.map((item) => [item.action, item]));
  assert.equal(disabledMap.enable.visible, true);
  assert.equal(disabledMap.disable.visible, false);
  assert.match(disabledMap.reload.blockedReason, /先启用/);
  assert.equal(disabledMap.forceStop.visible, false, '禁用插件没有可强停 Worker');

  const oldNode = pluginActionDescriptors(installedBase, { ...inventoryBase, supportsReload: false });
  assert.match(
    oldNode.find((item) => item.action === 'reload').blockedReason,
    /旧节点/,
  );

  // customReload=false：仍可重载，节点会等旧 Worker 退出后重新启用原包
  const noHook = pluginActionDescriptors({ ...installedBase, customReload: false }, inventoryBase);
  assert.equal(noHook.find((item) => item.action === 'reload').blockedReason, undefined);

  const pending = pluginActionDescriptors({ ...installedBase, uninstallPending: true }, inventoryBase);
  for (const action of ['enable', 'disable', 'reload', 'uninstall']) {
    assert.ok(
      pending.find((item) => item.action === action).blockedReason !== undefined,
      `${action} 在卸载未完成时应有可见原因`,
    );
  }

  const noBoot = pluginActionDescriptors(installedBase, { ...inventoryBase, bootId: ' ' });
  assert.match(
    noBoot.find((item) => item.action === 'forceStop').blockedReason,
    /启动标识/,
  );
});

test('配置入口：节点支持、插件有既有配置且不在卸载中', () => {
  assert.deepEqual(pluginConfigDescriptor(inventoryBase, installedBase), { available: true });
  assert.match(
    pluginConfigDescriptor({ ...inventoryBase, supportsConfigEdit: false }, installedBase).reason,
    /旧节点/,
  );
  assert.match(
    pluginConfigDescriptor(inventoryBase, { ...installedBase, hasEditableConfig: false }).reason,
    /既有配置/,
  );
  assert.match(
    pluginConfigDescriptor(inventoryBase, { ...installedBase, uninstallPending: true }).reason,
    /卸载未完成/,
  );
});

test('保存模式：识别 proto 枚举字符串与短值，未知值原样', () => {
  assert.equal(configModeMeta('PLUGIN_CONFIG_MODE_IN_PLACE').label, '原位重载');
  assert.equal(configModeMeta('PLUGIN_CONFIG_MODE_RESTART_WORKER').label, '重启 Worker');
  assert.equal(configModeMeta('PLUGIN_CONFIG_MODE_SAVE_ONLY').label, '仅保存');
  assert.equal(configModeMeta('in_place').label, '原位重载');
  assert.equal(configModeMeta('IN_PLACE').label, '原位重载');
  assert.equal(configModeMeta('something_new').known, false);
  assert.equal(configModeMeta('something_new').label, 'something_new');
  assert.equal(configModeMeta('PLUGIN_CONFIG_MODE_UNSPECIFIED').known, false);
  assert.equal(configModeMeta('PLUGIN_CONFIG_MODE_UNSPECIFIED').label, '节点未返回保存模式');
  assert.equal(configModeMeta('').label, '节点未返回保存模式');
});

test('保存结果：五类结果与未识别/未说明区分，不自称成功', () => {
  assert.equal(configOutcomeMeta('PLUGIN_CONFIG_OUTCOME_RELOADED').label, '已保存并重载');
  assert.equal(configOutcomeMeta('PLUGIN_CONFIG_OUTCOME_SAVED').tone, 'green');
  assert.equal(configOutcomeMeta('PLUGIN_CONFIG_OUTCOME_UNCHANGED').tone, 'grey');
  assert.equal(configOutcomeMeta('PLUGIN_CONFIG_OUTCOME_RESTORED').tone, 'amber');
  assert.equal(configOutcomeMeta('PLUGIN_CONFIG_OUTCOME_NEEDS_REVIEW').tone, 'red');
  assert.equal(configOutcomeMeta('PLUGIN_CONFIG_OUTCOME_NEEDS_REVIEW').known, true);
  assert.equal(configOutcomeMeta('PLUGIN_CONFIG_OUTCOME_UNSPECIFIED').known, false);
  assert.equal(configOutcomeMeta('weird').label, 'weird');
  assert.equal(configOutcomeMeta('').label, '未识别保存结果');
});

test('配置字段：只接受节点给出的字段表单；大整数按原文保留', () => {
  const fields = [
    { key: 'workers', jsonValue: '4' },
    { key: 'steamId', jsonValue: '9007199254740993' },
    { key: 'nested', jsonValue: '{"flag":true}' },
  ];
  assert.equal(configFieldsFor({ formAvailable: false, fields }), undefined);
  assert.equal(configFieldsFor({ formAvailable: true, fields: [] }), undefined);
  assert.deepEqual(configFieldsFor({ formAvailable: true, fields }), fields);

  assert.deepEqual(validateConfigFields(fields), {});
  assert.match(validateConfigFields([{ key: 'bad', jsonValue: '{oops' }]).bad, /不是合法 JSON/);

  const composed = composeConfigText(fields);
  assert.equal(composed.ok, true);
  assert.equal(
    composed.text,
    '{\n  "workers": 4,\n  "steamId": 9007199254740993,\n  "nested": {"flag":true}\n}',
    '逐字段用原文拼接，不经过 JSON.parse→stringify，大整数不会改值',
  );

  const invalid = composeConfigText([{ key: 'bad', jsonValue: '{oops' }]);
  assert.equal(invalid.ok, false);
  assert.match(invalid.errors.bad, /不是合法 JSON/);
});

test('原文保存：空正文原样提交，非法 JSON 在本地先拦下', () => {
  assert.deepEqual(validateConfigText(''), { ok: true });
  assert.deepEqual(validateConfigText('  '), { ok: true });
  assert.deepEqual(validateConfigText('{"a":1}'), { ok: true });
  assert.equal(validateConfigText('null').ok, true);
  const invalid = validateConfigText('{"a":}');
  assert.equal(invalid.ok, false);
  assert.match(invalid.message, /正文不是合法 JSON/);
});

test('节点表单：创建必须有令牌，编辑留空保留，指纹留空保留/显式清除', () => {
  assert.deepEqual(validateNodeDraft({ name: '', endpoint: '', token: '', fingerprint: '', clearFingerprint: false }, 'create'), {
    name: '请填写节点名称',
    endpoint: '请填写节点接入地址',
    token: '请填写安装器提供的节点令牌',
  });
  assert.match(
    validateNodeDraft({ ...draft, endpoint: 'ftp://host' }, 'create').endpoint,
    /http:\/\/ 或 https:\/\//,
  );
  assert.match(
    validateNodeDraft({ ...draft, endpoint: 'https://host with space' }, 'create').endpoint,
    /空格/,
  );
  assert.equal(
    validateNodeDraft({ ...draft, name: '名'.repeat(65) }, 'create').name,
    '节点名称最多 64 个字符',
  );
  assert.equal(
    validateNodeDraft({ ...draft, name: '带\n换行' }, 'create').name,
    '节点名称不能包含控制字符',
  );
  assert.match(
    validateNodeDraft({ ...draft, endpoint: `https://${'a'.repeat(2050)}` }, 'create').endpoint,
    /过长/,
  );
  assert.match(
    validateNodeDraft({ ...draft, token: 'x'.repeat(8193) }, 'create').token,
    /过长/,
  );
  assert.deepEqual(validateNodeDraft(draft, 'create'), {});

  const created = buildNodePayload({ ...draft, name: '  机房 A  ', endpoint: '  https://h:1  ' }, 'create');
  assert.equal(created.ok, true);
  assert.deepEqual(created.payload, {
    name: '机房 A',
    endpoint: 'https://h:1',
    token: 'secret-token',
  });

  const edited = buildNodePayload(
    { ...draft, token: '   ', fingerprint: '  ', name: '新名字' },
    'edit',
  );
  assert.deepEqual(edited.payload, { name: '新名字', endpoint: 'https://192.0.2.10:9443' });

  const cleared = buildNodePayload(
    { ...draft, token: '', fingerprint: '', clearFingerprint: true },
    'edit',
  );
  assert.deepEqual(cleared.payload.fingerprint, '');

  const replaced = buildNodePayload(
    { ...draft, token: ' new-token ', fingerprint: ' AB:CD ', clearFingerprint: false },
    'edit',
  );
  assert.equal(replaced.payload.token, 'new-token');
  assert.equal(replaced.payload.fingerprint, 'AB:CD');

  const conflict = buildNodePayload(
    { ...draft, fingerprint: 'AB:CD', clearFingerprint: true },
    'edit',
  );
  assert.equal(conflict.ok, false);
  assert.match(conflict.errors.fingerprint, /不要再填写新指纹/);
});

test('错误分类：只有回执未确认/未知/网络中断需要按真实状态对账', () => {
  for (const status of [0, 500, 502]) {
    assert.equal(isUncertainNodeStatus(status), true, `${status} 不能当成明确未执行`);
  }
  for (const status of [400, 401, 403, 404, 409, 503]) {
    assert.equal(isUncertainNodeStatus(status), false, `${status} 是明确未执行或未受理`);
  }
});

test('连接意图：只有维护下线转为恢复，其余都提交下线意图', () => {
  assert.deepEqual(connectionActionMeta('maintenance'), { maintenance: false, label: '恢复连接' });
  assert.deepEqual(connectionActionMeta('online'), { maintenance: true, label: '下线（仅断开）' });
  assert.deepEqual(connectionActionMeta('offline'), { maintenance: true, label: '下线（仅断开）' });
  assert.deepEqual(connectionActionMeta('unknown'), { maintenance: true, label: '下线（仅断开）' });
});

test('只有节点实际报告 Windows 才展示 SteamCMD 目录', () => {
  assert.equal(isWindowsNodeOs('windows'), true);
  assert.equal(isWindowsNodeOs('Windows 11 Pro'), true);
  assert.equal(isWindowsNodeOs('WIN32'), true);
  assert.equal(isWindowsNodeOs('linux'), false);
  assert.equal(isWindowsNodeOs(''), false);
  assert.equal(isWindowsNodeOs(undefined), false);
  assert.equal(steamcmdDirectoryText('D:\\SteamCMD'), 'D:\\SteamCMD');
  assert.equal(steamcmdDirectoryText('  '), '未配置');
  assert.equal(steamcmdDirectoryText(undefined), '未配置');
});

test('SteamCMD 目录只校验形状：Windows 绝对路径、非根目录、无控制字符', () => {
  assert.equal(validateSteamcmdDirectory(''), undefined, '空串表示清除，不报错');
  assert.equal(validateSteamcmdDirectory('  D:\\SteamCMD  '), undefined);
  assert.equal(validateSteamcmdDirectory('\\\\fileserver\\tools\\SteamCMD'), undefined);
  assert.match(validateSteamcmdDirectory('SteamCMD'), /Windows 绝对路径/);
  assert.match(validateSteamcmdDirectory('/opt/steamcmd'), /Windows 绝对路径/);
  assert.match(validateSteamcmdDirectory('C:\\'), /盘符根目录/);
  assert.match(validateSteamcmdDirectory('D:\\GSM\\..\\Windows'), /上级目录/);
  assert.match(validateSteamcmdDirectory('D:\\Steam\u0000CMD'), /控制字符/);
  assert.match(validateSteamcmdDirectory(`D:\\${'a'.repeat(600)}`), /过长/);
});

test('Windows 节点的 SteamCMD 目录随编辑提交，空串清除，非 Windows 不提交', () => {
  const base = {
    name: '机房-A',
    endpoint: 'https://192.0.2.10:9443',
    token: '',
    fingerprint: '',
    clearFingerprint: false,
  };
  const win = buildNodePayload(
    { ...base, windowsNode: true, steamcmdDirectory: '  D:\\SteamCMD  ' },
    'edit',
  );
  assert.equal(win.ok, true);
  assert.equal(win.payload.steamcmdDirectory, 'D:\\SteamCMD');
  const cleared = buildNodePayload({ ...base, windowsNode: true, steamcmdDirectory: '' }, 'edit');
  assert.equal(cleared.payload.steamcmdDirectory, '');
  const linux = buildNodePayload({ ...base, windowsNode: false, steamcmdDirectory: 'D:\\SteamCMD' }, 'edit');
  assert.equal('steamcmdDirectory' in linux.payload, false);
  const invalid = buildNodePayload(
    { ...base, windowsNode: true, steamcmdDirectory: 'relative\\path' },
    'edit',
  );
  assert.equal(invalid.ok, false);
  assert.match(invalid.errors.steamcmdDirectory, /Windows 绝对路径/);
});
