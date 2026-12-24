import type { SteamDeploymentCatalog } from '../api/gameDeployments';
import type { PluginConfigField } from '../api/nodes';

export const STEAM_DEPLOYMENT_PLUGIN_ID = 'steam.deployment';
export const STEAMCMD_DIRECTORY_KEY = 'steamcmdDirectory';
export const STEAM_SELF_UPDATE_KEY = 'disableSteamcmdSelfUpdate';
export const STEAM_SELF_UPDATE_UNSUPPORTED = 'steamcmdSelfUpdateUnsupported';

export function isSteamDeploymentPlugin(pluginId: string): boolean {
  return pluginId.trim() === STEAM_DEPLOYMENT_PLUGIN_ID;
}

/**
 * 仅检查路径形状：Windows 绝对路径（卷根、含上级段、常见斜杠、有效 UNC、
 * 扩展长度路径均按节点可接收的绝对路径处理）或 Linux 绝对路径，留空表示清空。
 * 不访问节点文件系统；目录存在、可执行与初始化状态由目标节点预检确认。
 */
export function validateSteamcmdDirectory(
  value: string,
  os: 'windows' | 'linux' = 'windows',
): string | undefined {
  const text = value.trim();
  if (text === '') {
    return undefined;
  }
  if (/[\u0000-\u001F\u007F-\u009F]/.test(text)) {
    return 'SteamCMD 安装目录不能包含控制字符';
  }
  if (os === 'linux') {
    return text.startsWith('/')
      ? undefined
      : '请填写 Linux 绝对路径（如 /opt/steamcmd）';
  }
  if (/^[A-Za-z]:[\\/]/.test(text)) {
    return undefined;
  }
  const normalized = text.replace(/\//g, '\\');
  if (!normalized.startsWith('\\\\')) {
    return '请填写 Windows 绝对路径（如 D:\\SteamCMD）或有效的 UNC 路径（如 \\\\server\\share\\SteamCMD）';
  }
  const rest = normalized.slice(2);
  if (rest.startsWith('?')) {
    const extended = rest.slice(1);
    if (extended.startsWith('\\UNC\\')) {
      const parts = extended.slice(5).split('\\');
      return parts[0] !== '' && parts[1] !== undefined && parts[1] !== ''
        ? undefined
        : 'UNC 路径必须包含主机名和共享名，例如 \\\\server\\share\\SteamCMD';
    }
    if (extended.startsWith('\\')) {
      return extended.length > 1
        ? undefined
        : '请填写完整的 Windows 扩展长度绝对路径，例如 \\\\?\\C:\\SteamCMD';
    }
  }
  const parts = rest.split('\\');
  if (
    parts[0] === '' ||
    parts[0] === '.' ||
    parts[0] === '?' ||
    parts[1] === undefined ||
    parts[1] === ''
  ) {
    return 'UNC 路径必须包含主机名和共享名，例如 \\\\server\\share\\SteamCMD';
  }
  return undefined;
}

export interface SteamConfigDraft {
  directory: string;
  directoryTouched: boolean;
  disableSelfUpdate: boolean;
  disableTouched: boolean;
}

export type SteamConfigErrors = Record<string, string>;

function parseField(field: PluginConfigField): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(field.jsonValue) };
  } catch {
    return { ok: false };
  }
}

/** 缺省字段按生效默认值显示；是否写回由 touched 决定，避免保存其他项时迁移缺省键。 */
export function steamConfigDraftFrom(fields: PluginConfigField[]): SteamConfigDraft {
  const directoryField = fields.find((field) => field.key === STEAMCMD_DIRECTORY_KEY);
  let directory = '';
  if (directoryField !== undefined) {
    const parsed = parseField(directoryField);
    if (parsed.ok && typeof parsed.value === 'string') {
      directory = parsed.value;
    }
  }
  const toggleField = fields.find((field) => field.key === STEAM_SELF_UPDATE_KEY);
  let disableSelfUpdate = true;
  if (toggleField !== undefined) {
    const parsed = parseField(toggleField);
    if (parsed.ok && typeof parsed.value === 'boolean') {
      disableSelfUpdate = parsed.value;
    }
  }
  return { directory, directoryTouched: false, disableSelfUpdate, disableTouched: false };
}

/** 只读已保存配置中的策略；缺键返回 undefined，不把界面默认值冒充已保存值。 */
export function storedSteamSelfUpdate(fields: PluginConfigField[]): boolean | undefined {
  const field = fields.find((item) => item.key === STEAM_SELF_UPDATE_KEY);
  if (field === undefined) {
    return undefined;
  }
  const parsed = parseField(field);
  return parsed.ok && typeof parsed.value === 'boolean' ? parsed.value : undefined;
}

/**
 * 只改本次明确编辑的已知键；未知键、未编辑值及原始数字文本保持原样。
 * 清空目录写入 `""` 表示明确停用，不回退节点旧值；关闭自更新写 `false`，缺失键默认不写 `true`。
 */
export function composeSteamConfigText(
  fields: PluginConfigField[],
  draft: SteamConfigDraft,
  os: 'windows' | 'linux' = 'windows',
): { ok: true; text: string } | { ok: false; errors: SteamConfigErrors } {
  const errors: SteamConfigErrors = {};
  for (const field of fields) {
    if (!parseField(field).ok) {
      const repairedByDraft =
        (field.key === STEAMCMD_DIRECTORY_KEY && draft.directoryTouched) ||
        (field.key === STEAM_SELF_UPDATE_KEY && draft.disableTouched);
      if (!repairedByDraft) {
        errors[field.key] = `字段 ${field.key} 不是合法 JSON，请到原文修正。`;
      }
    }
  }

  const directoryFields = fields.filter((field) => field.key === STEAMCMD_DIRECTORY_KEY);
  if (directoryFields.length > 1) {
    errors[STEAMCMD_DIRECTORY_KEY] = '目录字段重复，请到 JSON 原文修正。';
  } else if (draft.directoryTouched) {
    const invalid = validateSteamcmdDirectory(draft.directory, os);
    if (invalid !== undefined) {
      errors[STEAMCMD_DIRECTORY_KEY] = invalid;
    }
  } else if (directoryFields.length === 1) {
    const parsed = parseField(directoryFields[0]);
    if (parsed.ok) {
      if (typeof parsed.value !== 'string') {
        errors[STEAMCMD_DIRECTORY_KEY] =
          'steamcmdDirectory 必须是 JSON 字符串；请到原文修正后再保存。';
      } else if (parsed.value !== '' && parsed.value.trim() === '') {
        errors[STEAMCMD_DIRECTORY_KEY] = 'SteamCMD 安装目录不能只包含空白字符；请填写路径或明确清空。';
      } else {
        const invalid = validateSteamcmdDirectory(parsed.value, os);
        if (invalid !== undefined) {
          errors[STEAMCMD_DIRECTORY_KEY] = invalid;
        }
      }
    }
  }

  const toggleFields = fields.filter((field) => field.key === STEAM_SELF_UPDATE_KEY);
  if (toggleFields.length > 1) {
    errors[STEAM_SELF_UPDATE_KEY] = '自更新开关字段重复，请到 JSON 原文修正。';
  } else if (!draft.disableTouched && toggleFields.length === 1) {
    const parsed = parseField(toggleFields[0]);
    if (parsed.ok && typeof parsed.value !== 'boolean') {
      errors[STEAM_SELF_UPDATE_KEY] =
        'disableSteamcmdSelfUpdate 必须是 true 或 false；请到 JSON 原文修正后再保存。';
    }
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }

  const nextFields = fields.map((field) => ({ ...field }));
  const upsert = (key: string, jsonValue: string) => {
    const index = nextFields.findIndex((field) => field.key === key);
    if (index >= 0) {
      nextFields[index] = { key, jsonValue };
    } else {
      nextFields.push({ key, jsonValue });
    }
  };

  if (draft.directoryTouched) {
    // 空串也是明确意图：写入 "" 阻止节点回退到旧字段，不省略该键。
    upsert(STEAMCMD_DIRECTORY_KEY, JSON.stringify(draft.directory.trim()));
  }

  if (draft.disableTouched) {
    const originallyPresent = toggleFields.length === 1;
    if (originallyPresent || !draft.disableSelfUpdate) {
      upsert(STEAM_SELF_UPDATE_KEY, draft.disableSelfUpdate ? 'true' : 'false');
    }
  }

  const body = nextFields
    .map((field) => `  ${JSON.stringify(field.key)}: ${field.jsonValue}`)
    .join(',\n');
  return { ok: true, text: `{\n${body === '' ? '' : `${body}\n`}}` };
}

export type SteamSelfUpdateSupport = 'supported' | 'unsupported' | 'unknown';

/**
 * Linux Docker helper 未确认支持时，不凭插件版本推断能力。
 * false 只表示管理员选择允许，不能证明新 helper 能执行禁用策略。
 */
export function steamSelfUpdateSupport(catalog: SteamDeploymentCatalog | undefined): SteamSelfUpdateSupport {
  if (catalog === undefined) {
    return 'unknown';
  }
  if ((catalog.blockers ?? []).some((blocker) => blocker.code === STEAM_SELF_UPDATE_UNSUPPORTED)) {
    return 'unsupported';
  }
  return catalog.disableSteamcmdSelfUpdate === true ? 'supported' : 'unknown';
}

export interface SteamCatalogValueView {
  text: string;
  path: string;
  configured: boolean;
}

/** 部署页只读预检当前节点的有效目录；缺省是未知，空串是预检明确回报的未配置。 */
export function steamcmdDirectoryView(catalog: SteamDeploymentCatalog | undefined): SteamCatalogValueView {
  if (catalog === undefined) {
    return { text: '未读取', path: '', configured: false };
  }
  if (typeof catalog.steamcmdDirectory !== 'string') {
    return { text: '预检未提供目录', path: '', configured: false };
  }
  const path = catalog.steamcmdDirectory.trim();
  return path === ''
    ? { text: '未配置（已明确清空）', path: '', configured: false }
    : { text: path, path, configured: true };
}

export interface SteamSelfUpdateView {
  text: string;
  tone: 'green' | 'amber' | 'grey';
}

/** 配置已保存与当前节点能否执行分别呈现；缺省不解释为关闭。 */
export function steamSelfUpdateView(catalog: SteamDeploymentCatalog | undefined): SteamSelfUpdateView {
  if (catalog === undefined) {
    return { text: '未读取', tone: 'grey' };
  }
  const flag = catalog.disableSteamcmdSelfUpdate;
  const support = steamSelfUpdateSupport(catalog);
  if (support === 'unsupported') {
    return flag === true
      ? { text: '配置已保存为禁用，但当前节点组合不支持', tone: 'amber' }
      : { text: '当前节点组合不支持禁用自身更新', tone: 'amber' };
  }
  if (typeof flag !== 'boolean') {
    return { text: '未提供（旧插件或尚未核实）', tone: 'amber' };
  }
  return flag
    ? { text: '配置为禁用自身更新', tone: 'green' }
    : { text: '配置为允许自身更新', tone: 'grey' };
}
