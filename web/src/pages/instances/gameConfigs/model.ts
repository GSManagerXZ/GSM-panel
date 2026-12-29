/**
 * 游戏预设与实例「游戏配置」的纯逻辑：预设检索与命名、文件状态语义、结构化文档的归一/编辑/比较、
 * 保存请求与回执判定，以及「只改了预设」的编辑判定。
 *
 * 不依赖 React、不发请求，便于用 `node --test` 直接覆盖。
 * 约定：预设只是面板元数据；配置文件的读写继续使用实例文件的授权代次与文件版本，
 * 所以本模块只描述请求，不信任 HTTP 200 本身代表「已按结构化修改写回」。
 */
import type {
  GameConfigChange,
  GameConfigDocumentNode,
  GameConfigFileView,
  GameConfigSaveInput,
  GameConfigSaveResult,
  GamePreset,
  GamePresetField,
  GamePresetSummary,
} from '../../../api/gamePresets';
import type { InstanceConfig } from '../../../api/instances';

export type Tone = 'green' | 'amber' | 'grey' | 'blue' | 'red';

/** 与实例文件读取一致的上限；超过时后端不再返回文本 */
export const MAX_CONFIG_TEXT_BYTES = 256 * 1024;

const PARSER_LABELS: Record<string, string> = {
  properties: 'Properties',
  yaml: 'YAML',
  toml: 'TOML',
  json: 'JSON',
  'line-kv': '行式键值',
};

/** 解析格式的中文说明；未识别值原样返回，不猜测可编辑性 */
export function parserLabel(parser: string | undefined): string {
  const value = (parser ?? '').trim();
  if (value === '') {
    return '未声明格式';
  }
  return PARSER_LABELS[value] ?? value;
}

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 预设显示名：显示名（核心类型）+（本地）；已带括号时不重复追加 */
export function presetLabel(preset: {
  displayName?: string;
  typeName?: string;
  source?: string;
}): string {
  const display = cleanText(preset.displayName);
  const typeName = cleanText(preset.typeName);
  // 显示名本身已带「（本地）」时不再重复追加
  const displayAlreadyLocal = display.endsWith('（本地）');
  let label = display;
  if (label === '') {
    label = typeName === '' ? '未命名预设' : typeName;
  } else if (typeName !== '' && typeName !== display) {
    label = `${display}（${typeName}）`;
  }
  if (preset.source === 'local' && !displayAlreadyLocal && !label.endsWith('（本地）')) {
    label = `${label}（本地）`;
  }
  return label;
}

/** 新绑定只能选未归档预设；已归档的既有绑定仍按实例详情里的摘要展示 */
export function visiblePresets(presets: GamePreset[] | undefined): GamePreset[] {
  return (presets ?? []).filter((preset) => preset.archived !== true && cleanText(preset.id) !== '');
}

/**
 * 预设检索文本：游戏名、核心类型、预设版本、配置文件路径与说明。
 * 与「搜索游戏名、核心和配置文件名」一致；不做拼音或首字母匹配。
 */
export function presetSearchText(preset: GamePreset): string {
  const parts: string[] = [preset.displayName, preset.typeName, preset.version];
  for (const file of preset.files ?? []) {
    parts.push(file.path, file.id, file.group ?? '', file.description ?? '');
    for (const field of file.fields ?? []) {
      parts.push(field.label, field.path);
    }
  }
  for (const directory of presetBackupDirectories(preset)) {
    parts.push(directory);
  }
  return parts.filter((part) => typeof part === 'string' && part !== '').join(' ').toLowerCase();
}

/** 空白分隔的多个关键词需全部命中；空查询视为命中 */
export function matchesPresetQuery(searchText: string, query: string): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return true;
  }
  const haystack = searchText.toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

/** 空白分隔的多个关键词需全部命中；空查询返回原列表 */
export function filterGamePresets(presets: GamePreset[], query: string): GamePreset[] {
  if (query.trim() === '') {
    return presets;
  }
  return presets.filter((preset) => matchesPresetQuery(presetSearchText(preset), query));
}

export function presetFilePaths(preset: Pick<GamePreset, 'files'> | undefined): string[] {
  return (preset?.files ?? []).map((file) => file.path).filter((path) => path !== '');
}

/** 同一预设里重复的相对路径：后端会拒绝保存，界面提前提示，不静默去重 */
export function duplicatePresetFilePaths(preset: Pick<GamePreset, 'files'> | undefined): string[] {
  const seen = new Map<string, number>();
  for (const path of presetFilePaths(preset)) {
    seen.set(path, (seen.get(path) ?? 0) + 1);
  }
  return [...seen.entries()].filter(([, count]) => count > 1).map(([path]) => path);
}

export function presetDocumentCount(preset: Pick<GamePreset, 'files'> | undefined): number {
  return presetFilePaths(preset).length;
}

export function presetBackupDirectories(
  preset: Pick<GamePreset, 'backupDirectories'> | undefined,
): string[] {
  return (preset?.backupDirectories ?? []).filter(
    (path): path is string => typeof path === 'string' && path.trim() !== '',
  );
}

export function presetBackupDirectoryCount(
  preset: Pick<GamePreset, 'backupDirectories'> | undefined,
): number {
  return presetBackupDirectories(preset).length;
}

/**
 * 「游戏配置」入口：新后端按是否声明配置文件明确给出；旧后端缺字段时保留已绑定即显示。
 * 只声明备份目录的预设不应再进入空配置页。
 */
export function hasGameConfigEntry(
  instance:
    | {
        gamePresetId?: string;
        gamePreset?: GamePresetSummary;
        hasGameConfigFiles?: boolean;
      }
    | undefined,
): boolean {
  if (instance === undefined) {
    return false;
  }
  if (typeof instance.hasGameConfigFiles === 'boolean') {
    return instance.hasGameConfigFiles;
  }
  return (instance.gamePresetId ?? '') !== '' || instance.gamePreset !== undefined;
}

/** 实例详情里的预设绑定文案；没有 ID 与摘要都表示通用；已归档的既有绑定明确标注 */
export function presetBindingText(instance: {
  gamePresetId?: string;
  gamePreset?: GamePresetSummary;
}): string {
  if (instance.gamePreset !== undefined) {
    const label = presetLabel(instance.gamePreset);
    return instance.gamePreset.archived === true ? `${label}（已归档）` : label;
  }
  const id = cleanText(instance.gamePresetId);
  return id === '' ? '通用（未选择游戏预设）' : `预设 ${id}（未读取到摘要）`;
}

export interface InstancePresetCarrier {
  id: string;
  version?: number;
  gamePresetId?: string;
  gamePreset?: GamePresetSummary;
  backupKind?: 'directories' | 'minecraft';
  hasGameConfigFiles?: boolean;
  hasDirectoryBackups?: boolean;
}

/** 只改预设后的局部覆盖：带实例 ID 与 PUT 回执版本，避免整份替换实时详情 */
export interface PresetOverride {
  instanceId: string;
  version?: number;
  gamePresetId?: string;
  gamePreset?: GamePresetSummary;
  backupKind?: 'directories' | 'minecraft';
  hasGameConfigFiles?: boolean;
  hasDirectoryBackups?: boolean;
}

/**
 * 合并「只改游戏预设」的 PUT 回执。
 *
 * 该回执只带元数据，不含节点运行状态；因此只覆盖 gamePresetId / gamePreset / version，
 * 其余实时字段（状态、运行代次、资源、终端等）保留当前详情。
 * 实例 ID 不同、或当前 GET 详情的版本已不低于覆盖版本时以 GET 为准，
 * 避免覆盖之后到达的、更新的详情读取结果。
 */
export function withPresetOverride<T extends InstancePresetCarrier>(
  base: T | undefined,
  override: PresetOverride | null,
): T | undefined {
  if (base === undefined || override === null || override.instanceId !== base.id) {
    return base;
  }
  if (
    typeof base.version === 'number' &&
    typeof override.version === 'number' &&
    base.version >= override.version
  ) {
    return base;
  }
  const merged: T = {
    ...base,
    version: override.version ?? base.version,
    gamePresetId: override.gamePresetId,
  };
  if (override.gamePreset === undefined) {
    delete merged.gamePreset;
  } else {
    merged.gamePreset = override.gamePreset;
  }
  if (override.backupKind === undefined) {
    delete merged.backupKind;
  } else {
    merged.backupKind = override.backupKind;
  }
  if (override.hasGameConfigFiles === undefined) {
    delete merged.hasGameConfigFiles;
  } else {
    merged.hasGameConfigFiles = override.hasGameConfigFiles;
  }
  if (override.hasDirectoryBackups === undefined) {
    delete merged.hasDirectoryBackups;
  } else {
    merged.hasDirectoryBackups = override.hasDirectoryBackups;
  }
  return merged;
}

export interface ConfigStatusMeta {
  label: string;
  tone: Tone;
  /** 给用户的状态说明：为什么显示不了、下一步能做什么 */
  description: string;
  known: boolean;
  /** 存在且读到文件内容（结构化或原文至少其一） */
  readable: boolean;
}

const STATUS_META: Record<string, Omit<ConfigStatusMeta, 'known'>> = {
  present: {
    label: '存在',
    tone: 'green',
    readable: true,
    description:
      '已读取到文件内容；可按结构化字段（只提交改动字段）或原始文本编辑，写回与格式保留由后端处理。',
  },
  missing: {
    label: '缺失',
    tone: 'grey',
    readable: false,
    description:
      '实例工作目录内没有这个文件。面板需手动创建，也不会补写模板默认值；需要时请在「文件管理」中手动创建后再刷新。',
  },
  unreadable: {
    label: '不可读',
    tone: 'amber',
    readable: false,
    description:
      '文件不能按 UTF-8 文本读取，或超过 256 KiB 上限；请用「文件管理」下载后处理，网页端不提供保存。',
  },
  parseError: {
    label: '解析失败',
    tone: 'amber',
    readable: false,
    description:
      '文件内容无法按该格式解析，已切换为原始文本；请检查后手动保存。',
  },
  duplicate: {
    label: '路径重复',
    tone: 'red',
    readable: false,
    description:
      '同一预设里有多条定义指向同一个相对路径。为避免同时写入，面板不提供保存；请修正预设定义后重新绑定。',
  },
  unsupported: {
    label: '格式不支持',
    tone: 'grey',
    readable: false,
    description:
      '该文件使用的解析格式暂不支持结构化编辑；如返回了原始文本，可按原文编辑，面板不会猜测结构。',
  },
};

export function normalizeConfigStatus(status: string | undefined): string {
  return cleanText(status);
}

export function configStatusMeta(status: string | undefined): ConfigStatusMeta {
  const value = normalizeConfigStatus(status);
  const known = STATUS_META[value];
  if (known !== undefined) {
    return { ...known, known: true };
  }
  return {
    label: value === '' ? '未返回状态' : value,
    tone: 'grey',
    readable: false,
    known: false,
    description: '未识别的文件状态；按后端返回值展示，不提供保存。',
  };
}

/** 结构化编辑的前提：文件存在且后端给出了文档；文档里是否有可写字段由 editId 决定 */
export function structuredViewable(file: GameConfigFileView): boolean {
  return file.status === 'present' && file.document !== undefined && file.document !== null;
}

/** 原文可读（含解析失败/不支持时的只读查看） */
export function rawViewable(file: GameConfigFileView): boolean {
  return typeof file.text === 'string';
}

/** 原文可保存：重复路径与不可读文件不允许写回，避免同时写入或覆盖未知内容 */
export function rawEditable(file: GameConfigFileView): boolean {
  const status = normalizeConfigStatus(file.status);
  if (status === 'missing' || status === 'unreadable' || status === 'duplicate') {
    return false;
  }
  return rawViewable(file);
}

export type EditorMode = 'structured' | 'raw';

/** 打开文件时默认进入的编辑方式：有可写字段用结构化，否则原文可写用原文，最后才只读查看 */
export function preferredEditorMode(file: GameConfigFileView): EditorMode | undefined {
  const normalized = file.status === 'present' ? normalizeDocument(file.document) : undefined;
  if (normalized !== undefined && editableNodeCount(normalized.nodes) > 0) {
    return 'structured';
  }
  if (rawEditable(file)) {
    return 'raw';
  }
  return structuredViewable(file) ? 'structured' : undefined;
}

export function textByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export type TextEol = 'lf' | 'crlf' | 'mixed';

/** 原文件的行尾风格；混合与单独 CR 都归为 mixed，由界面明确提示可能被统一 */
export function textEolKind(text: string): TextEol {
  const crlf = /\r\n/.test(text);
  const lf = /(^|[^\r])\n/.test(text);
  const bareCr = /\r(?!\n)/.test(text);
  if (bareCr || (crlf && lf)) {
    return 'mixed';
  }
  return crlf ? 'crlf' : 'lf';
}

/**
 * 按原文件的行尾统一编辑后的文本。
 * 统一为 CRLF 的文件在原文编辑器里可能被浏览器/编辑器换成 LF，保存前必须换回来，
 * 否则会悄悄改写整个文件的换行；其它情况原样返回。
 */
export function unifyTextEol(text: string, eol: TextEol): string {
  return eol === 'crlf' ? text.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n') : text;
}

/* -------------------------------------------------------------------------- */
/* 结构化文档                                                                  */
/* -------------------------------------------------------------------------- */

export type DocumentShape = 'nodes' | 'plain';

export interface NormalizedDocument {
  nodes: GameConfigDocumentNode[];
  /** 后端原始形状：`nodes` 为节点树，`plain` 为纯对象/数组；保存时按原形状回送 */
  shape: DocumentShape;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNodeObject(value: unknown): value is GameConfigDocumentNode {
  return isRecord(value) && typeof (value as { path?: unknown }).path === 'string';
}

export type GameConfigNodeType = 'text' | 'boolean' | 'number' | 'null' | 'object' | 'array';

function valueNodeType(value: unknown): GameConfigNodeType | 'unknown' {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  switch (typeof value) {
    case 'object':
      return 'object';
    case 'boolean':
      return 'boolean';
    case 'number':
      return 'number';
    case 'string':
      return 'text';
    default:
      return 'unknown';
  }
}

function joinPlainPath(prefix: string, key: string, index: boolean): string {
  if (index) {
    return `${prefix}[${key}]`;
  }
  return prefix === '' ? key : `${prefix}.${key}`;
}

/** 兼容路径：后端只回纯对象/数组时转成节点树。这类文档没有 editId，因此结构化保存不可用 */
function plainNode(path: string, value: unknown): GameConfigDocumentNode {
  const type = valueNodeType(value);
  if (type === 'object' || type === 'array') {
    return { path, type, children: plainChildren(value, path) };
  }
  // 合同约定 number 用十进制文本，避免浏览器精度损失
  const scalar =
    typeof value === 'number'
      ? String(value)
      : typeof value === 'string' || typeof value === 'boolean' || value === null
        ? value
        : null;
  return { path, type: type === 'unknown' ? 'null' : type, value: scalar };
}

function plainChildren(value: unknown, prefix: string): GameConfigDocumentNode[] {
  if (Array.isArray(value)) {
    return value.map((item, index) => plainNode(joinPlainPath(prefix, String(index), true), item));
  }
  if (isRecord(value)) {
    return Object.entries(value).map(([key, item]) => plainNode(joinPlainPath(prefix, key, false), item));
  }
  return [plainNode(prefix, value)];
}

function nestedPath(parent: string, child: string): string {
  if (child === '') {
    return parent;
  }
  if (parent === '') {
    return child;
  }
  if (child === parent || child.startsWith(`${parent}.`) || child.startsWith(`${parent}[`)) {
    return child;
  }
  return child.startsWith('[') ? `${parent}${child}` : `${parent}.${child}`;
}

function scalarValue(type: string, value: unknown): string | boolean | null {
  if (type === 'boolean') {
    if (typeof value === 'boolean') return value;
    if (value === 'true') return true;
    if (value === 'false') return false;
    return false;
  }
  if (type === 'number' || type === 'text') {
    if (typeof value === 'number') return String(value);
    if (typeof value === 'string') return value;
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    return '';
  }
  return typeof value === 'string' || typeof value === 'boolean' || value === null ? value : null;
}

function normalizeNode(node: GameConfigDocumentNode, parentPath: string): GameConfigDocumentNode {
  const path = nestedPath(parentPath, cleanText(node.path));
  const type = cleanText(node.type) || valueNodeType(node.value);
  const editId = cleanText(node.editId);
  const children = node.children;
  if (Array.isArray(children)) {
    return {
      path,
      type: type === 'unknown' ? 'object' : type,
      children: children.filter(isNodeObject).map((child) => normalizeNode(child, path)),
      ...(editId === '' ? {} : { editId }),
    };
  }
  if (type === 'object' || type === 'array') {
    return {
      path,
      type,
      children: isRecord(node.value) || Array.isArray(node.value) ? plainChildren(node.value, path) : [],
      ...(editId === '' ? {} : { editId }),
    };
  }
  return {
    path,
    type: type === 'unknown' ? 'null' : type,
    value: scalarValue(type, node.value),
    ...(editId === '' ? {} : { editId }),
  };
}

/**
 * 归一结构化文档。稳定契约是 `{path,type,value?,children?,editId?}[]`：
 * path 只用于显示与字段说明匹配，写回只认 editId。
 * 为兼容只返回纯对象/数组的旧版本，这里也能转成同一套节点树；那种文档没有 editId，只读。
 */
export function normalizeDocument(raw: unknown): NormalizedDocument | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      return { nodes: [], shape: 'nodes' };
    }
    if (raw.every(isNodeObject)) {
      return { nodes: raw.map((node) => normalizeNode(node, '')), shape: 'nodes' };
    }
    return { nodes: plainChildren(raw, ''), shape: 'plain' };
  }
  if (isRecord(raw)) {
    return { nodes: plainChildren(raw, ''), shape: 'plain' };
  }
  return { nodes: [plainNode('', raw)], shape: 'plain' };
}

export interface FieldDisplay {
  /** 主要显示：优先展示字段说明（人类可读描述），无说明时回退到字段名 */
  primaryText: string;
  /** 次要显示：字段名称或路径；与主要显示完全相同时省略，避免重复 */
  secondaryText?: string;
  /** 补充说明：当字段 label 已是中文标题且 help 另外提供补充描述时展示 */
  extraHelp?: string;
}

export interface FieldRow {
  key: string;
  path: string;
  depth: number;
  label: string;
  help?: string;
  /** 主要显示文案（字段说明优先） */
  primaryText: string;
  /** 次要显示文案（字段名称/路径） */
  secondaryText?: string;
  /** 除主要显示外的补充帮助文案 */
  extraHelp?: string;
  /** 控件类型：由节点 type 与格式决定；text 节点可按元数据或键值格式映射为开关/数字/选择 */
  type: 'group' | 'text' | 'boolean' | 'number' | 'select' | 'readonly' | string;
  options?: string[];
  value: string | boolean | null | undefined;
  nodeType: string;
  isGroup: boolean;
  childCount: number;
  /** 是否有预设字段说明；未知字段仍显示并保留 */
  known: boolean;
  /** 后端给出的可写标识；只有标量且存在 editId 时才允许修改 */
  editId?: string;
  editable: boolean;
  /** 字段说明给出的数值边界（可选） */
  minimum?: number;
  maximum?: number;
}

function lastSegment(path: string): string {
  const indexMatch = /\[(\d+)\]$/.exec(path);
  if (indexMatch !== null) {
    return `第 ${Number(indexMatch[1]) + 1} 项`;
  }
  const index = path.lastIndexOf('.');
  return index < 0 ? path : path.slice(index + 1);
}

/**
 * 解析字段的主次显示文案：
 * - 内置预设常见形状为 `label === 字段名`、`help === 中文说明`：以 `help` 为主要显示，`path` 为次要显示；
 * - 本地自定义预设常见形状为 `label === 中文标题`（与字段名不同）：以 `label` 为主要显示，`path` 为次要显示，`help` 作补充说明；
 * - 无说明的未知字段：以字段段名为主要显示，有完整层级路径时以完整 `path` 为次要显示。
 */
export function resolveFieldDisplay(path: string, field?: GamePresetField): FieldDisplay {
  const shortName = lastSegment(path);
  const rawLabel = cleanText(field?.label);
  const rawHelp = cleanText(field?.help);
  const labelIsKey = rawLabel === '' || rawLabel === path || rawLabel === shortName;

  if (!labelIsKey) {
    const secondary = path !== '' && path !== rawLabel ? path : undefined;
    const extra = rawHelp !== '' && rawHelp !== rawLabel ? rawHelp : undefined;
    return {
      primaryText: rawLabel,
      ...(secondary === undefined ? {} : { secondaryText: secondary }),
      ...(extra === undefined ? {} : { extraHelp: extra }),
    };
  }

  if (rawHelp !== '') {
    const secondary =
      path !== '' && path !== rawHelp
        ? path
        : rawLabel !== '' && rawLabel !== rawHelp
          ? rawLabel
          : undefined;
    return {
      primaryText: rawHelp,
      ...(secondary === undefined ? {} : { secondaryText: secondary }),
    };
  }

  const primary = shortName || path || '（根）';
  const secondary = path !== '' && path !== primary ? path : undefined;
  return {
    primaryText: primary,
    ...(secondary === undefined ? {} : { secondaryText: secondary }),
  };
}

function isEditableType(type: string): boolean {
  return type === 'text' || type === 'boolean' || type === 'number' || type === 'null';
}

const TEXT_ONLY_PARSERS = new Set(['properties', 'line-kv']);

/**
 * 键值文本格式（Properties / line-kv）中语义属于文本、种子、凭据或枚举的键名：
 * 即使当前值碰巧全为数字，也不自动切换为纯数字步进框，避免限制用户输入非数字内容。
 */
const NON_NUMERIC_TEXT_KEYS = new Set([
  'level-seed',
  'level-name',
  'level-type',
  'server-name',
  'server-ip',
  'motd',
  'rcon.password',
  'difficulty',
  'gamemode',
  'texture-pack',
  'resource-pack',
  'resource-pack-sha1',
  'resource-pack-prompt',
  'generator-settings',
  'password',
  'worldname',
  'seed',
]);

function isTextSemanticKey(path: string): boolean {
  const lower = path.toLowerCase();
  const tail = lastSegment(path).toLowerCase();
  if (NON_NUMERIC_TEXT_KEYS.has(lower) || NON_NUMERIC_TEXT_KEYS.has(tail)) {
    return true;
  }
  return /(?:password|secret|token|seed|sha1|hash|motd)$/.test(tail);
}

/** 是否可安全交给 JS number / Semi InputNumber 而不丢失精度（例如避开超长 64 位整数） */
export function isSafeInputNumber(value: unknown): boolean {
  if (typeof value === 'number') {
    return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
  }
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  if (trimmed === '' || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    return false;
  }
  const digits = trimmed.replace(/[^0-9]/g, '');
  if (digits.length > 15) {
    return false;
  }
  const numeric = Number(trimmed);
  return Number.isFinite(numeric) && Math.abs(numeric) <= Number.MAX_SAFE_INTEGER;
}

/** 将 Semi InputNumber 的回调值转回后端要求的十进制文本（TOML 浮点保持小数位） */
export function formatInputNumberChange(
  next: number | string | null | undefined,
  originalValue: unknown,
  parser?: string,
): string {
  if (next === '' || next === null || next === undefined) {
    return '';
  }
  if (typeof next === 'number') {
    if (!Number.isFinite(next)) {
      return '';
    }
    const text = String(next);
    if (
      cleanText(parser) === 'toml' &&
      typeof originalValue === 'string' &&
      /[.eE]/.test(originalValue) &&
      Number.isInteger(next) &&
      !text.includes('.')
    ) {
      return `${text}.0`;
    }
    return text;
  }
  return next;
}

/**
 * 更新结构化改动映射：当新值与读取时的原值完全一致时移除该键，
 * 避免「改了又改回去」仍被当作脏草稿导致提交空改动。
 */
export function applyFieldChange(
  previous: Record<string, string | boolean | null>,
  editId: string,
  value: string | boolean | null,
  originalValue: string | boolean | null | undefined,
): Record<string, string | boolean | null> {
  if (value === originalValue) {
    if (!(editId in previous)) {
      return previous;
    }
    const next = { ...previous };
    delete next[editId];
    return next;
  }
  if (previous[editId] === value) {
    return previous;
  }
  return { ...previous, [editId]: value };
}

/**
 * 有效控件类型。
 *
 * 节点 type 优先；文本标量在兼容原值类型的前提下按字段元数据或键值格式选择 Semi 控件：
 * - 元数据 select 且有选项：枚举下拉；
 * - 元数据 boolean 且旧值恰为 "true"/"false"：开关，提交仍写回字符串；
 * - 元数据 number 且旧值是十进制文本：数字输入，提交仍是字符串；
 * - Properties / line-kv 格式且字段类型为 auto 或未声明时：
 *   - 旧值为 "true"/"false" 时使用开关（提交仍为字符串）；
 *   - 旧值为安全十进制数字且键名非凭据/种子/枚举时使用数字输入框（提交仍为字符串）；
 * 其它情况保留文本控件，避免静默改写文件原有数据类型。
 */
export function effectiveControlType(
  nodeType: string,
  value: string | boolean | null | undefined,
  field: GamePresetField | undefined,
  parser?: string,
  path?: string,
): 'boolean' | 'number' | 'select' | 'text' | 'readonly' {
  if (nodeType === 'boolean') return 'boolean';
  if (nodeType === 'number') return 'number';
  if (nodeType === 'text') {
    const options = field?.options ?? [];
    if (field?.type === 'select' && options.length > 0) {
      return 'select';
    }
    if (field?.type === 'boolean' && (value === 'true' || value === 'false')) {
      return 'boolean';
    }
    if (field?.type === 'number' && typeof value === 'string' && decimalText(value)) {
      return 'number';
    }
    if (field?.type === 'text') {
      return 'text';
    }
    const autoType = field === undefined || field.type === '' || field.type === 'auto';
    if (autoType && TEXT_ONLY_PARSERS.has(cleanText(parser))) {
      if (value === 'true' || value === 'false') {
        return 'boolean';
      }
      const key = path ?? field?.path ?? '';
      if (typeof value === 'string' && isSafeInputNumber(value) && !isTextSemanticKey(key)) {
        return 'number';
      }
    }
    return 'text';
  }
  if (nodeType === 'null') return 'text';
  return 'readonly';
}

function controlType(
  field: GamePresetField | undefined,
  node: GameConfigDocumentNode,
  parser?: string,
): string {
  if (Array.isArray(node.children) || node.type === 'object' || node.type === 'array') {
    return 'group';
  }
  return effectiveControlType(node.type, node.value, field, parser, node.path);
}

/** 文档树展开成可渲染行；字段说明按 path 精确匹配，写回按 editId */
export function documentRows(
  nodes: GameConfigDocumentNode[],
  fields: GamePresetField[] | undefined,
  parser?: string,
): FieldRow[] {
  const fieldMap = new Map<string, GamePresetField>();
  for (const field of fields ?? []) {
    fieldMap.set(field.path, field);
  }
  const rows: FieldRow[] = [];
  const walk = (list: GameConfigDocumentNode[], depth: number): void => {
    for (const node of list) {
      const field = fieldMap.get(node.path);
      const children = Array.isArray(node.children) ? node.children : undefined;
      const isGroup = children !== undefined || node.type === 'object' || node.type === 'array';
      const type = controlType(field, node, parser);
      const editId = cleanText(node.editId);
      const display = resolveFieldDisplay(node.path, field);
      rows.push({
        key: editId === '' ? (node.path === '' ? '@root' : node.path) : `edit:${editId}`,
        path: node.path,
        depth,
        label: cleanText(field?.label) || lastSegment(node.path) || '（根）',
        ...(cleanText(field?.help) === '' ? {} : { help: field?.help }),
        primaryText: display.primaryText,
        ...(display.secondaryText === undefined ? {} : { secondaryText: display.secondaryText }),
        ...(display.extraHelp === undefined ? {} : { extraHelp: display.extraHelp }),
        type: isGroup ? 'group' : type,
        ...(field?.options === undefined || field.options.length === 0 ? {} : { options: field.options }),
        value: node.value,
        nodeType: node.type,
        isGroup,
        childCount: children?.length ?? 0,
        known: field !== undefined,
        ...(editId === '' ? {} : { editId }),
        editable: !isGroup && editId !== '' && isEditableType(node.type),
        ...(typeof field?.minimum === 'number' && Number.isFinite(field.minimum)
          ? { minimum: field.minimum }
          : {}),
        ...(typeof field?.maximum === 'number' && Number.isFinite(field.maximum)
          ? { maximum: field.maximum }
          : {}),
      });
      if (children !== undefined && children.length > 0) {
        walk(children, depth + 1);
      }
    }
  };
  walk(nodes, 0);
  return rows;
}

export interface DocumentEditEntry {
  editId: string;
  path: string;
  type: string;
  value: string | boolean | null | undefined;
}

/** 本次文档里所有可写标量的 editId 索引；保存前用它校验改动归属与值类型 */
export function documentEditIndex(nodes: GameConfigDocumentNode[]): Map<string, DocumentEditEntry> {
  const index = new Map<string, DocumentEditEntry>();
  const walk = (list: GameConfigDocumentNode[]): void => {
    for (const node of list) {
      if (Array.isArray(node.children)) {
        walk(node.children);
        continue;
      }
      const editId = cleanText(node.editId);
      if (editId !== '' && isEditableType(node.type)) {
        index.set(editId, { editId, path: node.path, type: node.type, value: node.value });
      }
    }
  };
  walk(nodes);
  return index;
}

export function editableNodeCount(nodes: GameConfigDocumentNode[]): number {
  return documentEditIndex(nodes).size;
}

function decimalText(value: unknown): boolean {
  return typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim());
}

/**
 * 保存前按有效控件校验改动值：
 * - boolean：布尔节点提交布尔值；文本标量按元数据布尔编辑时提交 "true"/"false" 字符串；
 * - number：提交十进制文本（文本标量也保持字符串），并检查字段说明的 minimum/maximum；
 * - text/select：提交字符串；
 * - 未知 editId 或只读片段一律拒绝。
 */
export function validateDocumentChanges(
  nodes: GameConfigDocumentNode[],
  changed: Record<string, string | boolean | null>,
  fields?: GamePresetField[],
  parser?: string,
): Record<string, string> {
  const index = documentEditIndex(nodes);
  const fieldMap = new Map<string, GamePresetField>();
  for (const field of fields ?? []) {
    fieldMap.set(field.path, field);
  }
  const errors: Record<string, string> = {};
  for (const [editId, value] of Object.entries(changed)) {
    const entry = index.get(editId);
    if (entry === undefined) {
      errors[editId] = '这个字段不在本次读取的文档里，可能是文件已被修改；请重新读取后再改。';
      continue;
    }
    const field = fieldMap.get(entry.path);
    const control = effectiveControlType(entry.type, entry.value, field, parser, entry.path);
    if (control === 'readonly') {
      errors[editId] = '这个字段当前不可编辑；请重新读取后再改。';
      continue;
    }
    if (control === 'boolean') {
      const ok =
        entry.type === 'boolean'
          ? typeof value === 'boolean'
          : value === 'true' || value === 'false';
      if (!ok) {
        errors[editId] =
          entry.type === 'boolean'
            ? '布尔字段需要提交 true 或 false。'
            : '该字段按布尔编辑，需要提交字符串 "true" 或 "false"。';
      }
      continue;
    }
    if (control === 'number') {
      if (!decimalText(value)) {
        errors[editId] = '数字字段需要提交十进制数字文本，例如 25565 或 1.5。';
        continue;
      }
      const numeric = Number(value);
      if (Number.isFinite(numeric)) {
        if (typeof field?.minimum === 'number' && numeric < field.minimum) {
          errors[editId] = `不能小于 ${field.minimum}。`;
        } else if (typeof field?.maximum === 'number' && numeric > field.maximum) {
          errors[editId] = `不能大于 ${field.maximum}。`;
        }
      }
      continue;
    }
    if (typeof value !== 'string') {
      errors[editId] = '文本字段需要提交字符串。';
    }
  }
  return errors;
}

/** 改动按文档顺序整理成提交数组；只包含用户确实改过的 editId */
export function collectDocumentChanges(
  nodes: GameConfigDocumentNode[],
  changed: Record<string, string | boolean | null>,
): GameConfigChange[] {
  const changes: GameConfigChange[] = [];
  for (const entry of documentEditIndex(nodes).values()) {
    if (!(entry.editId in changed)) {
      continue;
    }
    const value = changed[entry.editId];
    if (value === entry.value) {
      continue;
    }
    changes.push({ id: entry.editId, value });
  }
  return changes;
}

/**
 * 字段筛选：按名称、路径与帮助文本匹配，并保留命中项的所有上级分组。
 * 返回可渲染节点的 path 集合；查询为空时返回空集合，由调用方按「全部显示」处理。
 */
export function matchDocumentPaths(
  nodes: GameConfigDocumentNode[],
  fields: GamePresetField[] | undefined,
  query: string,
): Set<string> {
  const visible = new Set<string>();
  if (query.trim() === '') {
    return visible;
  }
  const fieldMap = new Map<string, GamePresetField>();
  for (const field of fields ?? []) {
    fieldMap.set(field.path, field);
  }
  const matches = (node: GameConfigDocumentNode): boolean => {
    const field = fieldMap.get(node.path);
    const text = `${field?.label ?? ''} ${node.path} ${field?.help ?? ''}`;
    return matchesPresetQuery(text, query);
  };
  const walk = (list: GameConfigDocumentNode[]): boolean => {
    let any = false;
    for (const node of list) {
      const self = matches(node);
      const childHit = Array.isArray(node.children) ? walk(node.children) : false;
      if (self || childHit) {
        visible.add(node.path);
        any = true;
      }
    }
    return any;
  };
  walk(nodes);
  return visible;
}

/** 仅筛选存在未保存改动的字段，并保留其所有上级分组路径 */
export function matchChangedPaths(
  nodes: GameConfigDocumentNode[],
  changed: Record<string, string | boolean | null>,
): Set<string> {
  const visible = new Set<string>();
  const walk = (list: GameConfigDocumentNode[]): boolean => {
    let any = false;
    for (const node of list) {
      const editId = cleanText(node.editId);
      const self = editId !== '' && editId in changed;
      const childHit = Array.isArray(node.children) ? walk(node.children) : false;
      if (self || childHit) {
        visible.add(node.path);
        any = true;
      }
    }
    return any;
  };
  walk(nodes);
  return visible;
}

/** 统计某个分组子树下已修改的标量字段数量 */
export function countGroupChanges(
  node: GameConfigDocumentNode,
  changed: Record<string, string | boolean | null>,
): number {
  let count = 0;
  const walk = (list: GameConfigDocumentNode[] | undefined): void => {
    for (const child of list ?? []) {
      if (Array.isArray(child.children)) {
        walk(child.children);
      } else {
        const editId = cleanText(child.editId);
        if (editId !== '' && editId in changed) {
          count += 1;
        }
      }
    }
  };
  walk(node.children);
  return count;
}

export function stableJson(value: unknown): string {
  if (value === undefined) {
    return 'null';
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`;
}

/* -------------------------------------------------------------------------- */
/* 保存请求与回执                                                              */
/* -------------------------------------------------------------------------- */

export type FieldErrors = Record<string, string>;

/** 保存一次游戏配置文件必须回送的归属与版本；缺一项都不提交 */
export interface GameConfigSaveIds {
  /** 本次保存的请求编号（UUID v4）；同一份内容与版本的重试沿用原值 */
  requestId: string;
  /** 实例当前绑定的预设 ID */
  presetId: string;
  /** 预设定义的数值版本（与定义串 version 是两个字段） */
  presetRevision: number;
}

/** 后端要求 UUID v4；生成后在这里再核对一次，避免把不合法编号发出去 */
export function isUuidV4(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value.trim(),
  );
}

/** 保存草稿：原文提交整段文本；结构化只提交有 editId 的标量改动 */
export type SaveDraft =
  | { mode: 'raw'; text: string }
  | { mode: 'structured'; changes: GameConfigChange[] };

export interface BuildSaveSuccess {
  ok: true;
  body: GameConfigSaveInput;
}

export interface BuildSaveFailure {
  ok: false;
  errors: FieldErrors;
}

/**
 * 组装保存请求（两种模式共用版本与归属字段）。
 *
 * - raw：只传用户改过的完整文本，面板不做格式重建；
 * - structured：不传 text，只传 `changes:[{id: editId, value}]`，
 *   由后端按 editId 无损改写；面板不重建 YAML/TOML/Properties。
 */
export function buildGameConfigSave(
  file: GameConfigFileView,
  draft: SaveDraft,
  ids: GameConfigSaveIds,
): BuildSaveSuccess | BuildSaveFailure {
  const errors: FieldErrors = {};
  const requestId = cleanText(ids.requestId);
  const presetId = cleanText(ids.presetId);
  const scopeVersion = cleanText(file.scopeVersion);
  const revision = cleanText(file.revision);
  if (requestId === '') {
    errors.requestId = '缺少请求编号，不能保存；请重新打开面板。';
  } else if (!isUuidV4(requestId)) {
    errors.requestId = '请求编号不是 UUID v4，不能保存；请重新打开面板。';
  }
  if (presetId === '') {
    errors.presetId = '实例没有可用的游戏预设，不能按预设保存配置文件。';
  }
  if (!Number.isSafeInteger(ids.presetRevision) || ids.presetRevision <= 0) {
    errors.presetRevision = '读取结果没有可用的预设版本号，不能按契约提交保存；请刷新后重试。';
  }
  if (scopeVersion === '') {
    errors.scopeVersion = '读取结果没有工作目录版本，不能保存；请重新读取。';
  }
  if (revision === '') {
    errors.revision = '读取结果没有文件版本，不能保存；请重新读取文件后再改。';
  }

  if (draft.mode === 'raw') {
    if (draft.text.includes('\0')) {
      errors.text = '文件内容包含空字符，不能保存。';
    }
    if (textByteLength(draft.text) > MAX_CONFIG_TEXT_BYTES) {
      errors.text = '文件内容超过 256 KiB，不能保存。';
    }
    if (Object.keys(errors).length === 0 && draft.text === (file.text ?? '')) {
      errors.unchanged = '没有需要保存的修改。';
    }
    if (Object.keys(errors).length > 0) {
      return { ok: false, errors };
    }
    return {
      ok: true,
      body: {
        requestId,
        presetId,
        presetRevision: ids.presetRevision,
        scopeVersion,
        revision,
        text: draft.text,
      },
    };
  }

  const changes = draft.changes;
  if (changes.length === 0) {
    errors.unchanged = '没有需要保存的字段修改。';
  }
  const seen = new Set<string>();
  for (const change of changes) {
    const id = cleanText(change.id);
    if (id === '') {
      errors.changes = '提交的字段缺少 editId，不能保存。';
      break;
    }
    if (seen.has(id)) {
      errors.changes = '同一个字段被提交了多次，不能保存。';
      break;
    }
    seen.add(id);
    const type = typeof change.value;
    if (type !== 'string' && type !== 'boolean' && change.value !== null) {
      errors.changes = '字段值类型不受支持，只能提交字符串、布尔值或空值。';
      break;
    }
  }
  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    body: {
      requestId,
      presetId,
      presetRevision: ids.presetRevision,
      scopeVersion,
      revision,
      changes: changes.map((change) => ({ id: cleanText(change.id), value: change.value })),
    },
  };
}

/** 同一份内容与版本的重试沿用同一请求编号；内容或版本变化就换新编号 */
export function saveRequestSignature(
  fileId: string,
  body: Omit<GameConfigSaveInput, 'requestId'>,
): string {
  return stableJson({ fileId, ...body });
}

export interface PresetSaveGateInput {
  /** 实例详情里的预设 ID；空串表示通用 */
  instancePresetId?: string;
  /** 本次读取 game-configs 返回的预设 ID */
  loadedPresetId?: string;
  /** 本次读取的预设数值版本 */
  presetRevision?: number;
}

export interface PresetSaveGate {
  blocked: boolean;
  reason: string;
}

/**
 * 保存前的归属核对：实例换过预设、读取到的预设与实例不一致、或没有预设版本时一律拒绝，
 * 避免把文件写到旧预设的路径上。预设自身是否被改过由后端按 presetRevision 再校验一次。
 */
export function presetSaveGate(input: PresetSaveGateInput): PresetSaveGate {
  const instanceId = cleanText(input.instancePresetId);
  const loadedId = cleanText(input.loadedPresetId);
  if (instanceId === '') {
    return {
      blocked: true,
      reason: '实例没有绑定游戏预设，不能按预设写入配置文件；可在「文件管理」中手动处理。',
    };
  }
  if (loadedId === '') {
    return {
      blocked: true,
      reason: '本次读取没有返回实例的游戏预设，无法确认写入归属；请重新读取或刷新实例详情。',
    };
  }
  if (loadedId !== instanceId) {
    return {
      blocked: true,
      reason: `实例的预设在面板打开后被改动（实例为 ${instanceId}，读取到 ${loadedId}）。为避免写错文件，请关闭面板并刷新详情后重试。`,
    };
  }
  if (
    typeof input.presetRevision !== 'number' ||
    !Number.isSafeInteger(input.presetRevision) ||
    input.presetRevision <= 0
  ) {
    return {
      blocked: true,
      reason: '读取结果没有可用的预设版本号（revision），无法按契约提交保存；请刷新后重试。',
    };
  }
  return { blocked: false, reason: '' };
}

export type SaveOutcomeKind = 'saved' | 'conflict' | 'failed' | 'unknown';

export interface SaveOutcome {
  kind: SaveOutcomeKind;
  label: string;
  message: string;
  /** 节点文件操作编号；结果不明时用于核对原操作 */
  operationId?: string;
}

/** 只有 completed 代表节点已确认写回；旧版结果词一并接受，但仍要求重新读取 */
const SAVE_CONFIRMED = new Set(['completed', 'ok', 'saved', 'success', 'written', 'applied']);
const SAVE_CONFLICT = new Set(['conflict', 'revisionconflict', 'revision_conflict', 'stale']);
const SAVE_FAILED = new Set(['failed', 'error', 'rejected']);
/** 已提交但未确认：需要人工核对，不能自动重试 */
const SAVE_REVIEW = new Set(['needsreview', 'needs_review']);
const SAVE_IN_FLIGHT = new Set(['pending', 'running']);

/**
 * 读取保存回执（沿用 FileOperationView：id/status/message）。
 *
 * - completed：节点已确认写回；回执不带新版本，必须重新读取文件才能拿到 revision。
 * - needsReview：结果待核查，界面重试需手动操作。
 * - pending/running：尚未确认完成，同样重试需手动操作。
 * - failed 与未识别状态分别按失败、未确认处理。
 */
export function readSaveResult(response: GameConfigSaveResult | undefined): SaveOutcome {
  const status = cleanText(response?.status).toLowerCase();
  const message = cleanText(response?.message);
  const operationId = cleanText(response?.id);
  const withId = (text: string): string =>
    operationId === '' ? text : `${text}（回执编号 ${operationId}）`;
  if (SAVE_CONFLICT.has(status)) {
    return {
      kind: 'conflict',
      label: '版本冲突',
      message: message === '' ? '文件或预设版本已变化，本次保存被拒绝；请重新读取后再改。' : message,
    };
  }
  if (SAVE_FAILED.has(status)) {
    return {
      kind: 'failed',
      label: '保存失败',
      message: message === '' ? '节点拒绝了本次保存，但没有给出原因。' : message,
    };
  }
  if (SAVE_REVIEW.has(status)) {
    return {
      kind: 'unknown',
      label: '结果待核查',
      message: withId(
        message === ''
          ? '保存结果需要人工核对；界面重试需手动操作。请点「重新读取」核对文件内容，再按原回执编号查节点任务。'
          : `${message}；界面重试需手动操作，请重新读取核对。`,
      ),
    };
  }
  if (SAVE_IN_FLIGHT.has(status)) {
    return {
      kind: 'unknown',
      label: '尚未确认完成',
      message: withId(
        message === ''
          ? '保存已提交，但节点还没有确认写回；界面重试需手动操作。请稍后重新读取核对。'
          : `${message}；界面重试需手动操作，请重新读取核对。`,
      ),
    };
  }
  if (SAVE_CONFIRMED.has(status)) {
    return {
      kind: 'saved',
      label: '节点已确认写回',
      message: withId(
        message === ''
          ? '节点已确认写入；回执不含新版本，正在重新读取文件版本与内容。'
          : `${message}；正在重新读取文件版本与内容。`,
      ),
    };
  }
  return {
    kind: 'unknown',
    label: '结果未确认',
    message: withId(
      message === ''
        ? `后端返回了未识别的保存结果${status === '' ? '' : `「${status}」`}；请重新读取文件核对后再决定是否再次保存。`
        : `${message}；未识别为完成状态，请重新读取核对。`,
    ),
  };
}

/** 写入仍在节点执行：只用于决定是否继续读取同一回执，绝不重发写入 */
export function saveReceiptInFlight(response: GameConfigSaveResult | undefined): boolean {
  const status = cleanText(response?.status).toLowerCase();
  return SAVE_IN_FLIGHT.has(status);
}

export interface SaveFailureMeta {
  kind: 'conflict' | 'denied' | 'missing' | 'unknown' | 'failed';
  label: string;
  message: string;
}

/** HTTP 层保存失败的统一中文说明；409 一律要求重新读取后覆盖 */
export function describeSaveFailure(status: number, reason: string): SaveFailureMeta {
  const detail = cleanText(reason);
  const suffix = detail === '' ? '' : `（${detail}）`;
  if (status === 409) {
    return {
      kind: 'conflict',
      label: '版本冲突',
      message: `文件或工作目录的版本已变化${suffix}，本次保存被拒绝。请重新读取后再修改，界面不会覆盖新版本。`,
    };
  }
  if (status === 401 || status === 403) {
    return {
      kind: 'denied',
      label: '没有权限',
      message: `当前账号已不能写这个实例的文件${suffix}；请确认实例分配或重新登录。`,
    };
  }
  if (status === 404) {
    return {
      kind: 'missing',
      label: '目标不存在',
      message: `实例或配置文件已不存在${suffix}；请返回实例列表核对。`,
    };
  }
  if (status === 0 || status >= 500) {
    return {
      kind: 'unknown',
      label: '结果未确认',
      message: `保存请求的结果未确认${suffix}。请重新读取文件并按文件版本核对，不要直接重复提交。`,
    };
  }
  return {
    kind: 'failed',
    label: '保存失败',
    message: `保存请求被拒绝${suffix}。`,
  };
}

/* -------------------------------------------------------------------------- */
/* 编辑实例：只改预设                                                          */
/* -------------------------------------------------------------------------- */

export interface InstanceEditSnapshot {
  gamePresetId?: string;
  name: string;
  /** 真实宿主目录；undefined 表示当前视图无法确认映射，按目录已变化处理 */
  workDir?: string;
  createDirectory: boolean;
  config?: InstanceConfig;
  stopInput?: string;
  portChanges?: unknown;
  /**
   * 运行环境提交意图：undefined=省略（保持原绑定）、null=显式清除、字符串=绑定。
   * 它不写在 config 里，必须单独比较，否则「只改预设 + 改 JDK」会误判成只改预设。
   */
  environmentBinding?: string | null;
}

/** 绑定意图的比较键：省略与「原值未变」等价，null 与 UUID 各自独立 */
function environmentBindingKey(value: string | null | undefined): string {
  if (value === undefined) {
    return '';
  }
  if (value === null) {
    return 'clear';
  }
  return `bind:${value.trim()}`;
}

export interface PresetEditDiff {
  presetChanged: boolean;
  /** 运行参数、名称、目录、停止命令或端口处置有变化 */
  runtimeChanged: boolean;
  /** 只改了预设：走原保存行为，但不改节点配置、不重启 */
  presetOnly: boolean;
}

function normalizedPortChanges(value: unknown): unknown {
  if (!Array.isArray(value)) {
    return [];
  }
  return [...value].sort((left, right) => {
    const a = isRecord(left) && typeof left.port === 'number' ? left.port : 0;
    const b = isRecord(right) && typeof right.port === 'number' ? right.port : 0;
    return a - b;
  });
}

export function presetEditDiff(
  initial: InstanceEditSnapshot,
  next: InstanceEditSnapshot,
): PresetEditDiff {
  const presetChanged = cleanText(initial.gamePresetId) !== cleanText(next.gamePresetId);
  const runtimeChanged =
    initial.name.trim() !== next.name.trim() ||
    // 目录用真实宿主路径精确比较：/ 路径已在调用方按同一代次映射；无法确认时按变化处理。
    initial.workDir !== next.workDir ||
    initial.createDirectory !== next.createDirectory ||
    (initial.stopInput ?? '') !== (next.stopInput ?? '') ||
    stableJson(initial.config) !== stableJson(next.config) ||
    environmentBindingKey(initial.environmentBinding) !== environmentBindingKey(next.environmentBinding) ||
    stableJson(normalizedPortChanges(initial.portChanges)) !==
      stableJson(normalizedPortChanges(next.portChanges));
  return { presetChanged, runtimeChanged, presetOnly: presetChanged && !runtimeChanged };
}

/**
 * 编辑实例时提交的预设绑定值：
 * - 值与打开表单时相同 → undefined，请求里完全不出现该字段；
 *   原值可能是已归档预设，未改选的归档 ID 不会被当成「新绑定」重新提交。
 * - 改成另一个预设 → 新 ID；
 * - 清空 → 空串（后端按「清除绑定」处理）。
 */
export function presetBindingPayload(
  initialPresetId: string | undefined,
  nextPresetId: string,
): string | undefined {
  const initial = cleanText(initialPresetId);
  const next = cleanText(nextPresetId);
  return next === initial ? undefined : next;
}
