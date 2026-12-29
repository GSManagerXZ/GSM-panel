/**
 * 游戏预设与实例游戏配置的纯逻辑测试：node --test tests/game-presets.test.mjs
 *
 * 覆盖：预设命名/检索/归档过滤、文件状态语义、结构化文档归一与字段展开、
 * 结构化改动（只有 editId 可写、数字用十进制文本、字段边界）、
 * 保存请求（UUID v4 requestId + 预设 ID/数值版本 + 文件 scopeVersion/revision；
 * 原文只传 text，结构化只传 changes）、预设归属核对、回执与「只改预设」判定。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyFieldChange,
  buildGameConfigSave,
  collectDocumentChanges,
  configStatusMeta,
  countGroupChanges,
  describeSaveFailure,
  documentEditIndex,
  documentRows,
  duplicatePresetFilePaths,
  editableNodeCount,
  effectiveControlType,
  filterGamePresets,
  formatInputNumberChange,
  hasGameConfigEntry,
  isSafeInputNumber,
  isUuidV4,
  matchChangedPaths,
  matchDocumentPaths,
  normalizeDocument,
  parserLabel,
  presetBackupDirectories,
  presetBackupDirectoryCount,
  presetBindingPayload,
  presetBindingText,
  presetEditDiff,
  presetLabel,
  presetSearchText,
  presetSaveGate,
  preferredEditorMode,
  rawEditable,
  rawViewable,
  readSaveResult,
  resolveFieldDisplay,
  saveReceiptInFlight,
  saveRequestSignature,
  structuredViewable,
  textByteLength,
  textEolKind,
  unifyTextEol,
  validateDocumentChanges,
  visiblePresets,
  withPresetOverride,
  MAX_CONFIG_TEXT_BYTES,
} from '../src/pages/instances/gameConfigs/model.ts';
import {
  buildCreatePayload,
  draftWithGamePreset,
  newWizardDraft,
} from '../src/pages/instances/model.ts';

const UUID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

function preset(overrides = {}) {
  return {
    id: 'builtin:minecraft-java',
    source: 'builtin',
    typeName: 'Minecraft Java',
    displayName: 'Minecraft Java',
    version: 'mcsm-da1cb823',
    revision: 1,
    files: [
      {
        id: 'minecraft-java-server-properties',
        path: 'server.properties',
        parser: 'properties',
        group: '基础',
        description: 'Minecraft Java 服务器属性',
        fields: [
          { path: 'server-port', label: '服务器端口', type: 'auto', minimum: 1, maximum: 65535 },
          { path: 'motd', label: '服务器描述', type: 'text' },
          { path: 'online-mode', label: '正版验证', type: 'boolean' },
          {
            path: 'difficulty',
            label: '难度',
            type: 'select',
            options: ['peaceful', 'easy', 'normal', 'hard'],
          },
        ],
      },
      {
        id: 'minecraft-java-eula',
        path: 'eula.txt',
        parser: 'properties',
        group: '许可',
        description: 'Minecraft EULA 状态',
        fields: [{ path: 'eula', label: '接受 EULA', type: 'boolean' }],
      },
    ],
    ...overrides,
  };
}

/** 稳定契约的节点：path 用于显示/元数据匹配，editId 才允许写回 */
function documentNodes() {
  return [
    { path: 'server-port', value: '25565', type: 'number', editId: 'e-port' },
    { path: 'motd', value: 'A Minecraft Server', type: 'text', editId: 'e-motd' },
    { path: 'online-mode', value: true, type: 'boolean', editId: 'e-online' },
    { path: 'difficulty', value: 'normal', type: 'text', editId: 'e-difficulty' },
    { path: 'unknown-key', value: 'keep-me', type: 'text' },
    {
      path: 'settings',
      type: 'object',
      children: [
        { path: 'settings.restart-on-crash', value: 'true', type: 'text', editId: 'e-restart' },
      ],
    },
  ];
}

function fileView(overrides = {}) {
  return {
    fileId: 'minecraft-java-server-properties',
    path: 'server.properties',
    parser: 'properties',
    status: 'present',
    scopeVersion: 'scope-1',
    revision: 'rev-7',
    text: 'server-port=25565\nmotd=A Minecraft Server\n',
    document: documentNodes(),
    ...overrides,
  };
}

const IDS = {
  requestId: UUID,
  presetId: 'builtin:minecraft-java',
  presetRevision: 1,
};

test('预设命名：核心类型与本地标记', () => {
  assert.equal(presetLabel(preset()), 'Minecraft Java');
  assert.equal(
    presetLabel({ displayName: 'Minecraft', typeName: 'Paper', source: 'builtin' }),
    'Minecraft（Paper）',
  );
  assert.equal(
    presetLabel({ displayName: '整合服', typeName: 'Paper', source: 'local' }),
    '整合服（Paper）（本地）',
  );
  assert.equal(
    presetLabel({ displayName: '本地服（本地）', typeName: 'Paper', source: 'local' }),
    '本地服（本地）（Paper）',
  );
  assert.equal(presetLabel({ displayName: '', typeName: '', source: 'builtin' }), '未命名预设');
});

test('预设检索：游戏名、核心类型与配置文件名，多个关键词同时命中', () => {
  const java = preset();
  const paper = preset({
    id: 'builtin:paper',
    typeName: 'Paper',
    displayName: 'Paper',
    files: [{ id: 'paper-legacy', path: 'paper.yml', parser: 'yaml' }],
  });
  const list = [java, paper];
  assert.deepEqual(
    filterGamePresets(list, 'server.properties').map((item) => item.id),
    ['builtin:minecraft-java'],
  );
  assert.deepEqual(
    filterGamePresets(list, 'PAPER').map((item) => item.id),
    ['builtin:paper'],
  );
  assert.deepEqual(
    filterGamePresets(list, 'minecraft properties').map((item) => item.id),
    ['builtin:minecraft-java'],
  );
  assert.equal(filterGamePresets(list, '').length, 2);
  assert.equal(filterGamePresets(list, '不存在').length, 0);
});

test('本地预设备份目录参与检索与计数，未带该字段的旧预设保持兼容', () => {
  const local = preset({
    id: 'local:backup-only',
    source: 'local',
    displayName: '任意游戏',
    typeName: '任意游戏',
    files: [],
    backupDirectories: ['saves', 'config/world', '  '],
  });
  assert.deepEqual(presetBackupDirectories(local), ['saves', 'config/world']);
  assert.equal(presetBackupDirectoryCount(local), 2);
  assert.match(presetSearchText(local), /saves/);
  assert.match(presetSearchText(local), /config\/world/);
  assert.equal(filterGamePresets([local], 'config/world').length, 1);
  assert.equal(presetBackupDirectoryCount(preset()), 0);
  assert.deepEqual(presetBackupDirectories(undefined), []);
});

test('游戏配置入口优先使用明确能力；旧载荷缺字段时仍按是否绑定回退', () => {
  assert.equal(hasGameConfigEntry({ gamePresetId: 'local:a' }), true);
  assert.equal(hasGameConfigEntry({ gamePresetId: 'local:a', hasGameConfigFiles: false }), false);
  assert.equal(hasGameConfigEntry({ hasGameConfigFiles: true }), true);
  assert.equal(hasGameConfigEntry({ gamePreset: preset() }), true);
  assert.equal(hasGameConfigEntry({}), false);
  assert.equal(hasGameConfigEntry(undefined), false);
});

test('归档预设不进入新选项，但实例绑定仍能显示名称', () => {
  const archived = preset({ id: 'local:a', source: 'local', archived: true, displayName: '旧服' });
  assert.deepEqual(visiblePresets([preset(), archived]).map((item) => item.id), ['builtin:minecraft-java']);
  assert.equal(
    presetBindingText({ gamePresetId: 'local:a', gamePreset: archived }),
    '旧服（Minecraft Java）（本地）（已归档）',
  );
  assert.equal(
    presetBindingText({ gamePresetId: 'builtin:minecraft-java', gamePreset: preset() }),
    'Minecraft Java',
  );
  assert.equal(presetBindingText({}), '通用（未选择游戏预设）');
  assert.equal(presetBindingText({ gamePresetId: 'builtin:x' }), '预设 builtin:x（未读取到摘要）');
});

test('预设内重复路径被单独指出', () => {
  const duplicated = preset({
    files: [
      { id: 'a', path: 'config.yml', parser: 'yaml' },
      { id: 'b', path: 'config.yml', parser: 'yaml' },
      { id: 'c', path: 'server.properties', parser: 'properties' },
    ],
  });
  assert.deepEqual(duplicatePresetFilePaths(duplicated), ['config.yml']);
  assert.deepEqual(duplicatePresetFilePaths(preset()), []);
});

test('文件状态：可编辑范围与未识别状态不猜语义', () => {
  const present = configStatusMeta('present');
  assert.equal(present.label, '存在');
  assert.equal(present.readable, true);
  assert.match(present.description, /只读|原始文本/);
  assert.equal(configStatusMeta('missing').label, '缺失');
  assert.equal(configStatusMeta('parseError').tone, 'amber');
  assert.equal(configStatusMeta('duplicate').tone, 'red');
  const unknown = configStatusMeta('frobnicated');
  assert.equal(unknown.known, false);
  assert.equal(unknown.label, 'frobnicated');
  assert.equal(unknown.readable, false);
  assert.equal(configStatusMeta('').label, '未返回状态');
  assert.equal(parserLabel('line-kv'), '行式键值');
  assert.equal(parserLabel('weird'), 'weird');
});

test('编辑方式：结构化需要文档，原文保存受状态限制', () => {
  assert.equal(structuredViewable(fileView()), true);
  assert.equal(structuredViewable(fileView({ document: undefined })), false);
  assert.equal(structuredViewable(fileView({ status: 'parseError' })), false);
  assert.equal(preferredEditorMode(fileView()), 'structured');
  assert.equal(preferredEditorMode(fileView({ document: undefined })), 'raw');
  assert.equal(preferredEditorMode(fileView({ status: 'missing', text: undefined })), undefined);
  assert.equal(rawViewable(fileView({ status: 'parseError' })), true);
  assert.equal(rawEditable(fileView({ status: 'parseError' })), true);
  assert.equal(rawEditable(fileView({ status: 'duplicate' })), false);
  assert.equal(rawEditable(fileView({ status: 'unsupported' })), true);
  assert.equal(rawEditable(fileView({ status: 'present', text: undefined })), false);
});

test('文档归一：保留 type/editId，数字保持十进制文本', () => {
  const normalized = normalizeDocument(documentNodes());
  assert.equal(normalized.shape, 'nodes');
  const byPath = new Map(normalized.nodes.map((node) => [node.path, node]));
  assert.equal(byPath.get('server-port').type, 'number');
  assert.equal(byPath.get('server-port').value, '25565');
  assert.equal(byPath.get('server-port').editId, 'e-port');
  assert.equal(byPath.get('unknown-key').editId, undefined);
  assert.equal(byPath.get('settings').children[0].path, 'settings.restart-on-crash');
  assert.equal(byPath.get('settings').children[0].editId, 'e-restart');

  const compat = normalizeDocument({ listeners: [{ host: '0.0.0.0:25565' }], online: true, port: 25565 });
  assert.equal(compat.shape, 'plain');
  const compatMap = new Map(compat.nodes.map((node) => [node.path, node]));
  assert.equal(compatMap.get('port').type, 'number');
  assert.equal(compatMap.get('port').value, '25565');
  assert.equal(compatMap.get('port').editId, undefined);
  assert.equal(compatMap.get('listeners').children[0].path, 'listeners[0]');
  assert.equal(normalizeDocument(undefined), undefined);
  assert.deepEqual(normalizeDocument([]), { nodes: [], shape: 'nodes' });
});

test('字段展开：editId 决定可改，元数据只提升显示与枚举', () => {
  const normalized = normalizeDocument(documentNodes());
  const rows = documentRows(normalized.nodes, preset().files[0].fields);
  const byPath = new Map(rows.map((row) => [row.path, row]));
  assert.equal(byPath.get('server-port').label, '服务器端口');
  assert.equal(byPath.get('server-port').type, 'number');
  assert.equal(byPath.get('server-port').editable, true);
  assert.equal(byPath.get('server-port').minimum, 1);
  assert.equal(byPath.get('server-port').maximum, 65535);
  assert.equal(byPath.get('online-mode').type, 'boolean');
  assert.equal(byPath.get('difficulty').type, 'select');
  assert.deepEqual(byPath.get('difficulty').options, ['peaceful', 'easy', 'normal', 'hard']);
  assert.equal(byPath.get('unknown-key').editable, false);
  assert.equal(byPath.get('unknown-key').known, false);
  assert.equal(byPath.get('settings').isGroup, true);
  assert.equal(byPath.get('settings.restart-on-crash').editable, true);
  assert.equal(editableNodeCount(normalized.nodes), 5);
  assert.equal(documentEditIndex(normalized.nodes).get('e-port').path, 'server-port');
});

test('字段筛选保留命中项的上级分组', () => {
  const normalized = normalizeDocument(documentNodes());
  const fields = [{ path: 'settings.restart-on-crash', label: '崩溃后重启', type: 'auto' }];
  const visible = matchDocumentPaths(normalized.nodes, fields, '崩溃');
  assert.equal(visible.has('settings'), true);
  assert.equal(visible.has('settings.restart-on-crash'), true);
  assert.equal(visible.has('server-port'), false);
  assert.equal(matchDocumentPaths(normalized.nodes, fields, '  ').size, 0);
});

test('原文行尾：统一 CRLF 的文件保存前换回 CRLF，混合换行单独提示', () => {
  assert.equal(textEolKind('a\nb\n'), 'lf');
  assert.equal(textEolKind('a\r\nb\r\n'), 'crlf');
  assert.equal(textEolKind('a\r\nb\n'), 'mixed');
  assert.equal(textEolKind('a\rb'), 'mixed');
  assert.equal(textEolKind(''), 'lf');
  // 浏览器文本框把 CRLF 读成 LF 后要换回来，且不重复添加 \r
  assert.equal(unifyTextEol('a\nb\n', 'crlf'), 'a\r\nb\r\n');
  assert.equal(unifyTextEol('a\r\nb\r\n', 'crlf'), 'a\r\nb\r\n');
  // LF 与混合换行原样保留（混合由界面提示可能被统一）
  assert.equal(unifyTextEol('a\nb\n', 'lf'), 'a\nb\n');
  assert.equal(unifyTextEol('a\r\nb\n', 'mixed'), 'a\r\nb\n');
  // 只处理换行，不动 BOM
  assert.equal(unifyTextEol('\ufeffa\n', 'crlf'), '\ufeffa\r\n');
});

test('文本标量按元数据布尔/数字使用控件，提交仍是字符串', () => {
  const nodes = [
    { path: 'online-mode', value: 'true', type: 'text', editId: 'e-bool' },
    { path: 'server-port', value: '25565', type: 'text', editId: 'e-num' },
    { path: 'weird-flag', value: 'yes', type: 'text', editId: 'e-text' },
    { path: 'difficulty', value: '1', type: 'text', editId: 'e-select' },
  ];
  const fields = [
    { path: 'online-mode', label: '正版验证', type: 'boolean' },
    { path: 'server-port', label: '端口', type: 'number', minimum: 1, maximum: 65535 },
    { path: 'weird-flag', label: '非标准布尔', type: 'boolean' },
    { path: 'difficulty', label: '难度', type: 'select', options: ['0', '1', '2'] },
  ];
  const rows = new Map(documentRows(nodes, fields).map((row) => [row.path, row]));
  assert.equal(rows.get('online-mode').type, 'boolean');
  assert.equal(rows.get('server-port').type, 'number');
  // 旧值不能按布尔表示时保留文本控件，不改写原文
  assert.equal(rows.get('weird-flag').type, 'text');
  // select 对当前数值文本同样生效，并保留当前项
  assert.equal(rows.get('difficulty').type, 'select');
  assert.deepEqual(rows.get('difficulty').options, ['0', '1', '2']);
  // 文本标量按布尔编辑也必须提交字符串；数字仍递交十进制文本并检查边界
  assert.deepEqual(validateDocumentChanges(nodes, { 'e-bool': 'false', 'e-num': '25566' }, fields), {});
  assert.match(validateDocumentChanges(nodes, { 'e-bool': false }, fields)['e-bool'], /字符串/);
  assert.match(validateDocumentChanges(nodes, { 'e-num': '70000' }, fields)['e-num'], /65535/);
  assert.deepEqual(collectDocumentChanges(nodes, { 'e-bool': 'false' }), [
    { id: 'e-bool', value: 'false' },
  ]);
  // 原生布尔/数字节点仍按原生类型校验
  const native = [
    { path: 'online-mode', value: true, type: 'boolean', editId: 'e-native-bool' },
    { path: 'server-port', value: '25565', type: 'number', editId: 'e-native-num' },
  ];
  assert.deepEqual(validateDocumentChanges(native, { 'e-native-bool': false }, fields), {});
  assert.match(
    validateDocumentChanges(native, { 'e-native-bool': 'false' }, fields)['e-native-bool'],
    /布尔/,
  );
  assert.deepEqual(validateDocumentChanges(native, { 'e-native-num': '25566' }, fields), {});
});

test('结构化改动：只能按 editId、按节点类型与字段边界校验', () => {
  const nodes = documentNodes();
  const fields = preset().files[0].fields;
  assert.deepEqual(validateDocumentChanges(nodes, { 'e-port': '25566' }, fields), {});
  assert.deepEqual(validateDocumentChanges(nodes, { 'e-online': false }, fields), {});
  assert.equal(
    validateDocumentChanges(nodes, { 'e-port': '很多' }, fields)['e-port'].includes('十进制'),
    true,
  );
  assert.match(validateDocumentChanges(nodes, { 'e-port': '70000' }, fields)['e-port'], /65535/);
  assert.match(validateDocumentChanges(nodes, { 'e-port': '0' }, fields)['e-port'], /1/);
  assert.match(validateDocumentChanges(nodes, { 'e-online': 'true' }, fields)['e-online'], /布尔/);
  assert.match(validateDocumentChanges(nodes, { 'e-motd': true }, fields)['e-motd'], /字符串/);
  assert.match(validateDocumentChanges(nodes, { ghost: 'x' }, fields).ghost, /不在本次读取/);
  assert.deepEqual(validateDocumentChanges(nodes, { 'e-difficulty': 'hard' }, fields), {});
  // 没有字段说明时不校验边界，仍校验类型
  assert.deepEqual(validateDocumentChanges(nodes, { 'e-port': '70000' }), {});
});

test('结构化改动：只收集与原值不同的 editId，按文档顺序', () => {
  const nodes = documentNodes();
  const changes = collectDocumentChanges(nodes, {
    'e-motd': '新描述',
    'e-port': '25565', // 与原值相同，不提交
    'e-online': false,
    'e-difficulty': 'normal', // 相同
  });
  assert.deepEqual(changes, [
    { id: 'e-motd', value: '新描述' },
    { id: 'e-online', value: false },
  ]);
  assert.deepEqual(collectDocumentChanges(nodes, {}), []);
});

test('UUID v4 校验与请求编号', () => {
  assert.equal(isUuidV4(UUID), true);
  assert.equal(isUuidV4(UUID.toUpperCase()), true);
  assert.equal(isUuidV4('3f2504e0-4f89-11d3-9a0c-0305e82c3301'), false);
  assert.equal(isUuidV4('not-a-uuid'), false);
});

test('保存请求：原文只传 text，结构化只传 changes', () => {
  const file = fileView();
  const raw = buildGameConfigSave(file, { mode: 'raw', text: 'server-port=25566\n' }, IDS);
  assert.equal(raw.ok, true);
  assert.deepEqual(raw.body, {
    requestId: UUID,
    presetId: 'builtin:minecraft-java',
    presetRevision: 1,
    scopeVersion: 'scope-1',
    revision: 'rev-7',
    text: 'server-port=25566\n',
  });
  assert.equal('changes' in raw.body, false);

  const structured = buildGameConfigSave(
    file,
    { mode: 'structured', changes: [{ id: 'e-port', value: '25566' }] },
    IDS,
  );
  assert.equal(structured.ok, true);
  assert.deepEqual(structured.body, {
    requestId: UUID,
    presetId: 'builtin:minecraft-java',
    presetRevision: 1,
    scopeVersion: 'scope-1',
    revision: 'rev-7',
    changes: [{ id: 'e-port', value: '25566' }],
  });
  assert.equal('text' in structured.body, false);
});

test('保存请求：缺少归属或版本时逐项报错，不提交', () => {
  const file = fileView();
  const cases = [
    [{ ...IDS, requestId: '' }, 'requestId'],
    [{ ...IDS, requestId: 'not-a-uuid' }, 'requestId'],
    [{ ...IDS, presetId: '' }, 'presetId'],
    [{ ...IDS, presetRevision: 0 }, 'presetRevision'],
    [{ ...IDS, presetRevision: Number.NaN }, 'presetRevision'],
  ];
  for (const [ids, key] of cases) {
    const built = buildGameConfigSave(file, { mode: 'raw', text: 'changed' }, ids);
    assert.equal(built.ok, false);
    assert.ok(built.errors[key], `应报 ${key}`);
  }
  const missingScope = buildGameConfigSave(fileView({ scopeVersion: undefined }), { mode: 'raw', text: 'x' }, IDS);
  assert.equal(missingScope.ok, false);
  assert.ok(missingScope.errors.scopeVersion);
  const missingRevision = buildGameConfigSave(fileView({ revision: undefined }), { mode: 'raw', text: 'x' }, IDS);
  assert.equal(missingRevision.ok, false);
  assert.ok(missingRevision.errors.revision);
});

test('保存请求：未修改、空字符、超限、空改动与重复 editId 都拒绝', () => {
  const file = fileView();
  const unchanged = buildGameConfigSave(file, { mode: 'raw', text: file.text }, IDS);
  assert.equal(unchanged.ok, false);
  assert.ok(unchanged.errors.unchanged);
  const nul = buildGameConfigSave(file, { mode: 'raw', text: 'a\0b' }, IDS);
  assert.equal(nul.ok, false);
  assert.ok(nul.errors.text);
  const huge = buildGameConfigSave(file, { mode: 'raw', text: 'a'.repeat(MAX_CONFIG_TEXT_BYTES + 1) }, IDS);
  assert.equal(huge.ok, false);
  assert.ok(huge.errors.text);
  const empty = buildGameConfigSave(file, { mode: 'structured', changes: [] }, IDS);
  assert.equal(empty.ok, false);
  assert.ok(empty.errors.unchanged);
  const duplicated = buildGameConfigSave(
    file,
    {
      mode: 'structured',
      changes: [
        { id: 'e-port', value: '1' },
        { id: 'e-port', value: '2' },
      ],
    },
    IDS,
  );
  assert.equal(duplicated.ok, false);
  assert.ok(duplicated.errors.changes);
  assert.equal(textByteLength('中文'), 6);
});

test('保存签名：内容或版本变化即换新请求编号', () => {
  const base = {
    presetId: 'builtin:minecraft-java',
    presetRevision: 1,
    scopeVersion: 'scope-1',
    revision: 'rev-7',
    changes: [{ id: 'e-port', value: '25566' }],
  };
  assert.equal(saveRequestSignature('f1', base), saveRequestSignature('f1', { ...base }));
  assert.notEqual(saveRequestSignature('f1', base), saveRequestSignature('f2', base));
  assert.notEqual(
    saveRequestSignature('f1', base),
    saveRequestSignature('f1', { ...base, changes: [{ id: 'e-port', value: '25567' }] }),
  );
  assert.notEqual(
    saveRequestSignature('f1', base),
    saveRequestSignature('f1', { ...base, presetRevision: 2 }),
  );
});

test('预设归属核对：换预设、缺版本都拒绝保存', () => {
  assert.deepEqual(
    presetSaveGate({
      instancePresetId: 'builtin:minecraft-java',
      loadedPresetId: 'builtin:minecraft-java',
      presetRevision: 1,
    }),
    { blocked: false, reason: '' },
  );
  assert.equal(presetSaveGate({ instancePresetId: '', loadedPresetId: 'a', presetRevision: 1 }).blocked, true);
  assert.equal(
    presetSaveGate({ instancePresetId: 'builtin:a', loadedPresetId: '', presetRevision: 1 }).blocked,
    true,
  );
  const switched = presetSaveGate({
    instancePresetId: 'builtin:a',
    loadedPresetId: 'builtin:b',
    presetRevision: 1,
  });
  assert.equal(switched.blocked, true);
  assert.match(switched.reason, /预设.*改动/);
  assert.equal(
    presetSaveGate({ instancePresetId: 'builtin:a', loadedPresetId: 'builtin:a' }).blocked,
    true,
  );
});

test('保存回执：沿用 FileOperationView，只有 completed 才算节点确认', () => {
  const confirmed = readSaveResult({ id: 'op-1', status: 'completed', message: '' });
  assert.equal(confirmed.kind, 'saved');
  assert.equal(confirmed.label, '节点已确认写回');
  assert.match(confirmed.message, /重新读取/);
  assert.match(confirmed.message, /op-1/);
  assert.equal(readSaveResult({ status: 'ok' }).kind, 'saved');
  assert.equal(readSaveResult({ status: 'conflict' }).kind, 'conflict');
  assert.equal(readSaveResult({ status: 'revision_conflict' }).kind, 'conflict');
  assert.equal(readSaveResult({ status: 'failed', message: '权限不足' }).kind, 'failed');
  assert.equal(readSaveResult(undefined).kind, 'unknown');
  assert.equal(readSaveResult({ status: 'pending', id: 'op-2' }).kind, 'unknown');
  assert.match(readSaveResult({ status: 'pending', id: 'op-2' }).message, /重试需手动操作/);
  const review = readSaveResult({ status: 'needsReview', id: 'op-3', message: '写入回执丢失' });
  assert.equal(review.kind, 'unknown');
  assert.equal(review.label, '结果待核查');
  assert.match(review.message, /重试需手动操作/);
  assert.match(review.message, /op-3/);
  assert.equal(readSaveResult({ status: 'weird' }).kind, 'unknown');
  assert.equal(readSaveResult({ status: '' }).kind, 'unknown');
  // 只有 pending/running 允许继续读取同一回执；needsReview 重试需手动操作
  assert.equal(saveReceiptInFlight({ status: 'pending' }), true);
  assert.equal(saveReceiptInFlight({ status: 'running' }), true);
  assert.equal(saveReceiptInFlight({ status: 'needsReview' }), false);
  assert.equal(saveReceiptInFlight({ status: 'completed' }), false);
  assert.equal(saveReceiptInFlight(undefined), false);
});

test('HTTP 保存失败的中文口径', () => {
  assert.equal(describeSaveFailure(409, '[REVISION] 已变化').kind, 'conflict');
  assert.match(describeSaveFailure(409, '').message, /重新读取/);
  assert.equal(describeSaveFailure(403, '').kind, 'denied');
  assert.equal(describeSaveFailure(404, '').kind, 'missing');
  assert.equal(describeSaveFailure(0, '').kind, 'unknown');
  assert.equal(describeSaveFailure(502, '').kind, 'unknown');
  assert.equal(describeSaveFailure(400, '').kind, 'failed');
});

test('编辑实例：只改预设走独立保存，不动运行参数', () => {
  const base = {
    gamePresetId: '',
    name: '帕鲁',
    workDir: '/srv/game',
    createDirectory: false,
    config: { mode: 'native', startCommand: './start.sh' },
    stopInput: '',
    portChanges: [],
  };
  assert.deepEqual(presetEditDiff(base, base), {
    presetChanged: false,
    runtimeChanged: false,
    presetOnly: false,
  });
  assert.deepEqual(
    presetEditDiff(base, { ...base, gamePresetId: 'builtin:minecraft-java' }),
    { presetChanged: true, runtimeChanged: false, presetOnly: true },
  );
  assert.equal(
    presetEditDiff(base, {
      ...base,
      gamePresetId: 'builtin:minecraft-java',
      name: '改名',
    }).presetOnly,
    false,
  );
  assert.equal(
    presetEditDiff(
      { ...base, portChanges: [{ port: 25565 }, { port: 25566 }] },
      { ...base, portChanges: [{ port: 25566 }, { port: 25565 }] },
    ).runtimeChanged,
    false,
  );
  assert.equal(
    presetEditDiff(base, { ...base, portChanges: [{ port: 25565, release: true }] }).runtimeChanged,
    true,
  );
});

test('预设提交值：未改选时省略（含原值为归档预设），清空提交空串', () => {
  assert.equal(presetBindingPayload('builtin:a', 'builtin:a'), undefined);
  assert.equal(presetBindingPayload('', ''), undefined);
  assert.equal(presetBindingPayload('builtin:a', ''), '');
  assert.equal(presetBindingPayload('', 'local:b'), 'local:b');
  // 实例原绑定的是已归档预设：编辑其他参数时不把它当新绑定提交
  assert.equal(presetBindingPayload('local:archived', 'local:archived'), undefined);
});

test('只改预设：局部合并回执元数据，保留实时字段且更新的 GET 优先', () => {
  const base = {
    id: 'inst-1',
    version: 7,
    state: 'running',
    runId: 'run-9',
    name: '帕鲁',
    nodeId: 'node-1',
    resources: true,
  };
  const preset = { id: 'builtin:x', source: 'builtin', typeName: 'X', displayName: 'X' };
  const merged = withPresetOverride(base, {
    instanceId: 'inst-1',
    version: 8,
    gamePresetId: 'builtin:x',
    gamePreset: preset,
    backupKind: 'directories',
    hasGameConfigFiles: false,
    hasDirectoryBackups: true,
  });
  assert.equal(merged.version, 8);
  assert.equal(merged.gamePresetId, 'builtin:x');
  assert.deepEqual(merged.gamePreset, preset);
  // 实时字段保留，且不修改传入对象
  assert.equal(merged.state, 'running');
  assert.equal(merged.runId, 'run-9');
  assert.equal(merged.resources, true);
  assert.equal(merged.backupKind, 'directories');
  assert.equal(merged.hasGameConfigFiles, false);
  assert.equal(merged.hasDirectoryBackups, true);
  assert.equal(base.version, 7);
  // 清空预设时移除摘要
  const cleared = withPresetOverride(merged, {
    instanceId: 'inst-1',
    version: 9,
    gamePresetId: '',
  });
  assert.equal(cleared.gamePresetId, '');
  assert.equal('gamePreset' in cleared, false);
  assert.equal('backupKind' in cleared, false);
  assert.equal('hasGameConfigFiles' in cleared, false);
  assert.equal('hasDirectoryBackups' in cleared, false);
  // 同版本或更新的 GET 结果以 GET 为准
  assert.equal(
    withPresetOverride({ ...base, version: 8 }, {
      instanceId: 'inst-1',
      version: 8,
      gamePresetId: 'builtin:y',
    }).gamePresetId,
    undefined,
  );
  assert.equal(
    withPresetOverride({ ...base, version: 9 }, {
      instanceId: 'inst-1',
      version: 8,
      gamePresetId: 'builtin:y',
    }).gamePresetId,
    undefined,
  );
  // 无版本可比时按覆盖生效
  assert.equal(
    withPresetOverride({ id: 'inst-1' }, {
      instanceId: 'inst-1',
      version: 3,
      gamePresetId: 'local:z',
    }).gamePresetId,
    'local:z',
  );
  // 实例不符/无详情/无覆盖
  assert.equal(
    withPresetOverride(base, { instanceId: 'other', version: 8, gamePresetId: 'z' }),
    base,
  );
  assert.equal(withPresetOverride(undefined, { instanceId: 'inst-1', version: 8 }), undefined);
  assert.equal(withPresetOverride(base, null), base);
});

test('创建载荷：预设只增加元数据字段，不改变运行方式与节点配置', () => {
  const draft = {
    ...newWizardDraft(),
    nodeId: 'node-1',
    mode: 'pty',
    name: '测试服',
    workDir: '/srv/gsm/a',
    workDirSource: 'manual',
    config: { ...newWizardDraft().config, startCommand: './run.sh' },
  };
  const options = {
    nodeId: 'node-1',
    nodeName: 'node',
    basePath: '/srv',
    suggestedPath: '/srv/gsm/a',
    modes: ['pty'],
    directoryPreview: true,
    directoryBinding: true,
    limits: [],
    udp: false,
    env: false,
    workingDir: false,
    gracefulStop: true,
    forceStop: true,
    stopOnStdinEof: false,
    images: [],
    reasons: [],
    os: 'linux',
    fileRoot: '/',
    byMode: { pty: { terminal: true, gracefulStop: true } },
  };
  const ctx = { options, nodeOs: 'linux', now: new Date() };
  const without = buildCreatePayload(draft, UUID, ctx);
  const withPreset = buildCreatePayload(draftWithGamePreset(draft, 'builtin:minecraft-java'), UUID, ctx);
  assert.equal(without.ok, true);
  assert.equal(withPreset.ok, true);
  assert.equal(without.payload.gamePresetId, undefined);
  assert.equal(withPreset.payload.gamePresetId, 'builtin:minecraft-java');
  assert.deepEqual(withPreset.payload.config, without.payload.config);
  assert.equal(withPreset.payload.mode, without.payload.mode);
  assert.equal(withPreset.payload.workDir, without.payload.workDir);
});

test('字段主次显示：字段说明优先作为主显示，字段名称作为次要显示且不重复', () => {
  // 内置预设风格：label 与字段名相同，help 为中文说明
  assert.deepEqual(
    resolveFieldDisplay('online-mode', {
      path: 'online-mode',
      label: 'online-mode',
      help: '在线（正版）验证',
      type: 'auto',
    }),
    { primaryText: '在线（正版）验证', secondaryText: 'online-mode' },
  );
  // 嵌套内置预设：label 为末段键名，次要显示保留完整路径
  assert.deepEqual(
    resolveFieldDisplay('settings.allow-end', {
      path: 'settings.allow-end',
      label: 'allow-end',
      help: '是否开启末地',
      type: 'auto',
    }),
    { primaryText: '是否开启末地', secondaryText: 'settings.allow-end' },
  );
  // 本地预设风格：label 为中文标题，help 为补充说明
  assert.deepEqual(
    resolveFieldDisplay('server-port', {
      path: 'server-port',
      label: '服务器端口',
      help: '默认 25565',
      type: 'number',
    }),
    { primaryText: '服务器端口', secondaryText: 'server-port', extraHelp: '默认 25565' },
  );
  // 无说明字段：顶层不重复次要显示，嵌套项次要显示完整路径
  assert.deepEqual(resolveFieldDisplay('custom-key'), { primaryText: 'custom-key' });
  assert.deepEqual(resolveFieldDisplay('world.custom-key'), {
    primaryText: 'custom-key',
    secondaryText: 'world.custom-key',
  });
});

test('键值格式（Properties/line-kv）自动映射 Semi 布尔开关与安全数字输入框', () => {
  const nodes = [
    { path: 'online-mode', value: 'true', type: 'text', editId: 'e-online' },
    { path: 'eula', value: 'false', type: 'text', editId: 'e-eula' },
    { path: 'server-port', value: '25565', type: 'text', editId: 'e-port' },
    { path: 'max-players', value: '20', type: 'text', editId: 'e-max' },
    { path: 'level-seed', value: '123456', type: 'text', editId: 'e-seed' },
    { path: 'rcon.password', value: '123456', type: 'text', editId: 'e-pass' },
    { path: 'difficulty', value: '1', type: 'text', editId: 'e-diff' },
    { path: 'huge-id', value: '9223372036854775807', type: 'text', editId: 'e-huge' },
    { path: 'code-zero', value: '007', type: 'text', editId: 'e-zero' },
  ];
  const fields = [
    { path: 'online-mode', label: 'online-mode', help: '在线（正版）验证', type: 'auto' },
    { path: 'eula', label: 'eula', help: '是否同意 EULA', type: 'auto' },
    { path: 'server-port', label: 'server-port', help: '服务器端口', type: 'auto' },
    { path: 'level-seed', label: 'level-seed', help: '地图种子', type: 'auto' },
    { path: 'rcon.password', label: 'rcon.password', help: 'RCON 密码', type: 'auto' },
    { path: 'difficulty', label: 'difficulty', help: '游戏难度', type: 'auto' },
  ];
  const rows = new Map(documentRows(nodes, fields, 'properties').map((row) => [row.path, row]));
  assert.equal(rows.get('online-mode').type, 'boolean');
  assert.equal(rows.get('online-mode').primaryText, '在线（正版）验证');
  assert.equal(rows.get('online-mode').secondaryText, 'online-mode');
  assert.equal(rows.get('eula').type, 'boolean');
  assert.equal(rows.get('server-port').type, 'number');
  assert.equal(rows.get('max-players').type, 'number');
  // 语义文本、凭据、枚举、超长整数与前导零保持文本输入框
  assert.equal(rows.get('level-seed').type, 'text');
  assert.equal(rows.get('rcon.password').type, 'text');
  assert.equal(rows.get('difficulty').type, 'text');
  assert.equal(rows.get('huge-id').type, 'text');
  assert.equal(rows.get('code-zero').type, 'text');
  // 校验口径与控件一致：Properties 布尔开关提交字符串 "true"/"false"
  assert.deepEqual(
    validateDocumentChanges(nodes, { 'e-online': 'false', 'e-port': '25566' }, fields, 'properties'),
    {},
  );
  assert.match(
    validateDocumentChanges(nodes, { 'e-online': false }, fields, 'properties')['e-online'],
    /字符串/,
  );
  // YAML/JSON 等自带原生类型的格式不把引号字符串 "true"/"25565" 误判成开关或数字
  assert.equal(
    effectiveControlType('text', 'true', { path: 'motd', label: 'motd', type: 'auto' }, 'yaml', 'motd'),
    'text',
  );
  assert.equal(
    effectiveControlType('text', '25565', { path: 'motd', label: 'motd', type: 'auto' }, 'json', 'motd'),
    'text',
  );
});

test('改回原值自动清除脏状态，InputNumber 精度与 TOML 浮点格式保持安全', () => {
  const s1 = applyFieldChange({}, 'e-1', 'false', 'true');
  assert.deepEqual(s1, { 'e-1': 'false' });
  const s2 = applyFieldChange(s1, 'e-1', 'true', 'true');
  assert.deepEqual(s2, {});
  assert.equal(applyFieldChange({}, 'e-1', 'true', 'true') !== undefined, true);

  assert.equal(isSafeInputNumber('25565'), true);
  assert.equal(isSafeInputNumber('-1.5'), true);
  assert.equal(isSafeInputNumber('9223372036854775807'), false);
  assert.equal(isSafeInputNumber('007'), false);
  assert.equal(formatInputNumberChange(25566, '25565', 'properties'), '25566');
  assert.equal(formatInputNumberChange('', '25565', 'properties'), '');
  // TOML 原始浮点即使调整到整数也保留 .0，防止后端 TOML 类型校验失败
  assert.equal(formatInputNumberChange(2, '1.0', 'toml'), '2.0');
  assert.equal(formatInputNumberChange(2.5, '1.0', 'toml'), '2.5');
  assert.equal(formatInputNumberChange(2, '1', 'toml'), '2');
});

test('仅看已修改筛选与分组修改计数保留祖先路径', () => {
  const nodes = documentNodes();
  const changed = { 'e-restart': 'false' };
  const visible = matchChangedPaths(nodes, changed);
  assert.equal(visible.has('settings'), true);
  assert.equal(visible.has('settings.restart-on-crash'), true);
  assert.equal(visible.has('server-port'), false);
  const settingsNode = nodes.find((node) => node.path === 'settings');
  assert.equal(countGroupChanges(settingsNode, changed), 1);
  assert.equal(countGroupChanges(settingsNode, {}), 0);
});
