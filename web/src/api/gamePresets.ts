/**
 * 游戏预设与实例游戏配置文件的接口封装。
 *
 * 预设是 Panel 侧元数据（内置 `builtin:<id>` 与本地 `local:<uuid>`），不写入 Agent 的实例配置；
 * 配置文件的读取与写回沿用现有实例文件授权、工作目录范围与文件版本，这里只声明请求形状，
 * 不推断解析结果，也不把 HTTP 200 当成「已按结构化修改写回」（以返回的 revision 为准）。
 */
import { requestJson, type RequestOptions } from './http';
import { INSTANCE_READ_TIMEOUT_MS, instancePath } from './instances';

export const GAME_PRESETS_PATH = '/api/v1/game-presets';
/** 预设文件的结构化保存可能涉及重新解析与写回，单独放宽浏览器本地等待上限 */
export const GAME_CONFIG_SAVE_TIMEOUT_MS = 60_000;

export type GamePresetSource = 'builtin' | 'local';

/** 字段类型：与后端声明式定义一致；未识别类型原样展示并按当前值推断控件 */
export type GamePresetFieldType = 'text' | 'boolean' | 'number' | 'select' | 'array' | 'object';

export interface GamePresetField {
  /** 文档内的路径，例如 `server-port` 或 `settings.restart-on-crash` */
  path: string;
  label: string;
  help?: string;
  /** auto 表示按节点 type 推断；select 对文本节点提供枚举选项 */
  type: GamePresetFieldType | 'auto' | string;
  options?: string[];
  /** 数值边界：只用于表单校验与提示，最终以后端校验为准 */
  minimum?: number;
  maximum?: number;
}

export interface GamePresetFile {
  /** 预设内稳定的文件 ID；实例配置接口的 fileId 就是它 */
  id: string;
  /** 实例工作目录内的相对路径 */
  path: string;
  /** properties | yaml | toml | json | line-kv；未识别值原样展示 */
  parser: string;
  group?: string;
  description?: string;
  fields?: GamePresetField[];
}

export interface GamePreset {
  id: string;
  source: GamePresetSource | string;
  /** 游戏或核心类型名，例如 Minecraft Java、Paper */
  typeName: string;
  displayName: string;
  version: string;
  /** 本地预设的版本号；内置预设可能缺失 */
  revision?: number;
  archived?: boolean;
  files: GamePresetFile[];
  /** 预设声明可备份的相对目录；缺省兼容未带此字段的旧后端/旧预设 */
  backupDirectories?: string[];
}

/** 实例列表与详情里的预设摘要：只保证标识与名称，不保证带文件定义 */
export interface GamePresetSummary {
  id: string;
  source: GamePresetSource | string;
  typeName: string;
  displayName: string;
  version?: string;
  archived?: boolean;
  backupDirectories?: string[];
}

export type GameConfigFileStatus =
  | 'present'
  | 'missing'
  | 'unreadable'
  | 'parseError'
  | 'duplicate'
  | 'unsupported';

export type GameConfigNodeType = 'text' | 'boolean' | 'number' | 'null' | 'object' | 'array';

/**
 * 结构化文档节点（后端稳定契约）：
 * - `path` 只用于字段说明匹配与显示，不用于写回定位；
 * - `value` 只出现在标量上；`number` 用十进制文本字符串，避免浏览器精度损失；
 * - `editId` 存在且是标量时才允许改；对象/数组通过 `children` 展开；
 * - 没有 `editId` 的片段是只读，界面原样展示。
 */
export interface GameConfigDocumentNode {
  path: string;
  value?: string | boolean | null;
  type: GameConfigNodeType | string;
  children?: GameConfigDocumentNode[];
  editId?: string;
}

export interface GameConfigFileView {
  fileId: string;
  path: string;
  parser: string;
  description?: string;
  /** 未识别状态原样展示，不按「可编辑」处理 */
  status: GameConfigFileStatus | string;
  /** 后端给出的状态原因（不可读、解析失败等），有就原样展示 */
  message?: string;
  /** 读取时的授权代次；保存必须回送 */
  scopeVersion?: string;
  /** 读取时的文件版本；保存必须回送，冲突时后端返回 409 */
  revision?: string;
  /** 原始文本；不可读或超过 256 KiB 时可能缺失 */
  text?: string;
  /** 结构化文档；解析失败或格式不支持时可能缺失 */
  document?: unknown;
}

export interface GameConfigList {
  /** 实例当前绑定的预设；实例没有预设或定义已不可解析时可能缺失 */
  preset?: GamePreset;
  files: GameConfigFileView[];
}

/**
 * 保存请求。
 *
 * 共用版本与归属字段；两种模式二选一：
 * - 原始文本模式：只传 `text`（用户完整文本），由后端按原文件写入；
 * - 结构化模式：不传 `text`，只传 `changes`（有 editId 的标量改动值）。
 * 面板不做格式重建；后端负责无损改写与校验。
 */
export interface GameConfigSaveInput {
  /** 本次保存的请求编号（UUID v4）；同一份内容与版本重试沿用原值 */
  requestId: string;
  /** 实例预设 ID */
  presetId: string;
  /** 预设定义的数值版本；与定义串 version 是两个字段 */
  presetRevision: number;
  scopeVersion: string;
  revision: string;
  /** 原始文本模式提交的完整文本 */
  text?: string;
  /** 结构化模式提交的标量改动；值类型按节点类型，数字用十进制文本 */
  changes?: GameConfigChange[];
}

export interface GameConfigChange {
  /** 文档节点的 editId，不是 path */
  id: string;
  value: string | boolean | null;
}

/**
 * 保存回执：沿用现有 FileOperationView 形状（id/status/message），不返回新的文件版本。
 * 只有 status=completed 才算节点确认写回；needsReview 需要人工核对，不能自动重试；
 * 完成后必须重新读取文件才能拿到新的 revision。
 */
export interface GameConfigSaveResult {
  /** 节点文件操作编号；结果不明时用于核对原操作 */
  id?: string;
  /** pending | running | completed | failed | needsReview | leftUnchanged 等，未识别值原样展示 */
  status: string;
  message?: string;
}

export function gameConfigListPath(instanceId: string): string {
  return `${instancePath(instanceId)}/game-configs`;
}

export function gameConfigFilePath(instanceId: string, fileId: string): string {
  return `${gameConfigListPath(instanceId)}/${encodeURIComponent(fileId)}`;
}

export function gamePresetsPath(presetId: string): string {
  return `${GAME_PRESETS_PATH}/${encodeURIComponent(presetId)}`;
}

export const gamePresetsApi = {
  /** 可选项只有未归档预设；绑定过已归档预设的实例仍从实例详情读摘要 */
  list: (options: RequestOptions = {}) =>
    requestJson<{ presets?: GamePreset[] }>(GAME_PRESETS_PATH, {
      timeoutMs: INSTANCE_READ_TIMEOUT_MS,
      ...options,
    }),

  get: (presetId: string, options: RequestOptions = {}) =>
    requestJson<GamePreset>(gamePresetsPath(presetId), {
      timeoutMs: INSTANCE_READ_TIMEOUT_MS,
      ...options,
    }),
};

export const gameConfigsApi = {
  list: (instanceId: string, options: RequestOptions = {}) =>
    requestJson<GameConfigList>(gameConfigListPath(instanceId), {
      timeoutMs: INSTANCE_READ_TIMEOUT_MS,
      ...options,
    }),

  /** 冲突返回 409；成功响应里的 revision 才代表写回后的新版本 */
  save: (instanceId: string, fileId: string, input: GameConfigSaveInput) =>
    requestJson<GameConfigSaveResult>(gameConfigFilePath(instanceId, fileId), {
      method: 'POST',
      body: JSON.stringify(input),
      timeoutMs: GAME_CONFIG_SAVE_TIMEOUT_MS,
    }),

  /** 复用实例文件操作查询，只读确认游戏配置写入是否完成；不会重发写入 */
  operation: (instanceId: string, operationId: string, options: RequestOptions = {}) =>
    requestJson<GameConfigSaveResult>(
      `${instancePath(instanceId)}/files/operations/${encodeURIComponent(operationId)}`,
      { timeoutMs: INSTANCE_READ_TIMEOUT_MS, ...options },
    ),
};
