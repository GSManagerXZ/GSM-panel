/**
 * 节点页的纯逻辑：状态/标签映射、插件动作可用性、配置编辑与表单校验。
 * 不依赖 React，也不做任何网络请求，便于用 `node --test` 直接覆盖；
 * 所有代次、revision、摘要都按字符串处理，避免 uint64 与长数字丢精度。
 */
import type {
  InstalledPlugin,
  NodePluginActionRequest,
  NodePluginConfig,
  NodePluginInventory,
  PluginCandidate,
  PluginConfigField,
  PluginMetadata,
  PluginProblem,
  PluginTarget,
} from '../../api/nodes';

export type Tone = 'green' | 'amber' | 'grey' | 'blue' | 'red';

export interface ToneMeta {
  label: string;
  tone: Tone;
}

/** online/offline/maintenance 之外的取值原样显示，不猜测语义 */
export function nodeStatusMeta(status: string): ToneMeta & { known: boolean } {  switch (status.trim()) {
    case 'online':
      return { label: '在线', tone: 'green', known: true };
    case 'offline':
      return { label: '离线', tone: 'red', known: true };
    case 'maintenance':
      return { label: '维护下线', tone: 'amber', known: true };
    default: {
      const raw = status.trim();
      return { label: raw === '' ? '未识别状态' : raw, tone: 'grey', known: false };
    }
  }
}

/** 只有在线节点接受插件写操作；维护意图与离线都先恢复连接 */
export function nodeInteractive(status: string): boolean {
  return status === 'online';
}

/**
 * 节点接口的结果不确定状态：502 是节点回执未确认，500 是未知结果，0 是网络中断/超时。
 * 503（连接失败）、409（身份/版本/前置条件）、400/404 都是后端明确未执行，不能当成"未知"重发。
 */
export function isUncertainNodeStatus(status: number): boolean {
  return status === 0 || status === 500 || status === 502;
}

export interface TransportMeta {
  scheme: 'https' | 'http' | 'unknown';
  label: string;
  /** 显式 http:// 才会是 true；面板不自动降级协议，这里只做事实展示 */
  plaintext: boolean;
}

export function transportOf(endpoint: string): TransportMeta {
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(endpoint.trim());
  const scheme = (match?.[1] ?? '').toLowerCase();
  if (scheme === 'https') {
    return { scheme: 'https', label: 'TLS', plaintext: false };
  }
  if (scheme === 'http') {
    return { scheme: 'http', label: '明文 h2c', plaintext: true };
  }
  return { scheme: 'unknown', label: '地址未识别', plaintext: false };
}

export function apiVersionText(apiMajor?: number, apiMinor?: number): string {
  if (typeof apiMajor !== 'number' || typeof apiMinor !== 'number') {
    return '未读取';
  }
  return `API ${apiMajor}.${apiMinor}`;
}

export function locationText(node: { os?: string; arch?: string }): string {
  const os = (node.os ?? '').trim();
  const arch = (node.arch ?? '').trim();
  if (os !== '' && arch !== '') {
    return `${os}/${arch}`;
  }
  return os !== '' ? os : arch !== '' ? arch : '—';
}

/** 只有节点实际报告 Windows 时才展示/接受 SteamCMD 目录 */
export function isWindowsNodeOs(os?: string): boolean {
  return /^win/i.test((os ?? '').trim());
}

export function steamcmdDirectoryText(value?: string): string {
  const text = (value ?? '').trim();
  return text === '' ? '未配置' : text;
}

const STEAMCMD_DIRECTORY_MAX = 512;

/**
 * SteamCMD 安装目录：目录内应有 steamcmd.exe。
 * 只校验形状（Windows 绝对路径、非根目录），保存路径不等于远端已验证；
 * 可执行文件是否存在与平台是否匹配由目标节点的部署预检确认。
 */
export function validateSteamcmdDirectory(value: string): string | undefined {
  const text = value.trim();
  if (text === '') {
    return undefined;
  }
  if (/[\u0000-\u001F\u007F-\u009F]/.test(text)) {
    return 'SteamCMD 目录不能包含控制字符';
  }
  if (text.length > STEAMCMD_DIRECTORY_MAX) {
    return `SteamCMD 目录过长（最多 ${STEAMCMD_DIRECTORY_MAX} 个字符）`;
  }
  if (!/^[A-Za-z]:[\\/]/.test(text) && !/^\\\\[^\\]/.test(text)) {
    return '请填写 Windows 绝对路径，例如 D:\\SteamCMD';
  }
  if (/^[A-Za-z]:[\\/]$/.test(text)) {
    return '不要把盘符根目录作为 SteamCMD 目录';
  }
  if (text.split(/[\\/]+/).some((segment) => segment === '..')) {
    return 'SteamCMD 目录不能包含上级目录（..）';
  }
  return undefined;
}

export function fingerprintText(fingerprint?: string): string {
  const value = (fingerprint ?? '').trim();
  return value === '' ? '未指定（校验系统信任）' : value;
}

/** 十进制代次按原样展示；缺省与空串都不当作 0 */
export function generationText(generation?: string): string {
  const value = (generation ?? '').trim();
  return value === '' ? '—' : value;
}

export function stoppingGenerationsText(generations?: string[]): string | undefined {
  const values = (generations ?? []).map((item) => item.trim()).filter((item) => item !== '');
  return values.length === 0 ? undefined : `停止中 Worker 代次：${values.join('、')}`;
}

/** 摘要只在行内显示前缀；完整值放在可展开的摘要区，不用悬停代替 */
export function shortDigest(value: string, size = 12): string {
  const text = value.trim();
  if (text === '') {
    return '—';
  }
  return text.length <= size ? text : `${text.slice(0, size)}…`;
}

export function pluginDisplayName(metadata: PluginMetadata): string {
  const name = (metadata.name ?? '').trim();
  if (name !== '') {
    return name;
  }
  const pluginId = (metadata.pluginId ?? '').trim();
  return pluginId === '' ? '未命名插件' : pluginId;
}

export function targetText(target?: PluginTarget): string | undefined {
  if (target === undefined) {
    return undefined;
  }
  const os = (target.os ?? '').trim();
  const arch = (target.arch ?? '').trim();
  if (os === '' && arch === '') {
    return undefined;
  }
  return os !== '' && arch !== '' ? `${os}/${arch}` : os !== '' ? os : arch;
}

export function installedStateTags(installed: InstalledPlugin): ToneMeta[] {
  const tags: ToneMeta[] = [installed.enabled ? { label: '已启用', tone: 'green' } : { label: '已禁用', tone: 'grey' }];
  if (installed.problem !== undefined) {
    tags.push({ label: '有故障', tone: 'red' });
  }
  if (installed.uninstallPending) {
    tags.push({ label: '卸载未完成', tone: 'amber' });
  }
  if (installed.customReload && installed.enabled) {
    tags.push({ label: '支持原位重载', tone: 'blue' });
  }
  return tags;
}

/** 失败原因保留代码与相关插件；message 为空时也不隐藏问题 */
const PROBLEM_CODE_LABELS: Record<string, string> = {
  UNSPECIFIED: '未说明',
  PLATFORMMISMATCH: '平台不匹配',
  MISSINGPLATFORMBUILD: '缺少该平台构建',
  AGENTVERSIONMISMATCH: 'Agent 版本不兼容',
  IPCMISMATCH: '插件 IPC 版本不兼容',
  INVALIDPACKAGE: '插件包无效',
  DEPENDENCY: '依赖不满足',
  CANDIDATECHANGED: '候选包已变化',
  LIFECYCLEFAILURE: '生命周期操作失败',
  CATALOGUNAVAILABLE: '插件目录不可读',
};

function enumToken(value: string, prefix: string): string {
  const normalized = value.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  return normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
}

/** problem.code 是 PLUGIN_PROBLEM_CODE_*；已知码给中文名，未知码原样展示 */
export function problemCodeLabel(code: string): string {
  const raw = code.trim();
  if (raw === '') {
    return '';
  }
  const token = enumToken(raw, 'pluginproblemcode');
  const label = PROBLEM_CODE_LABELS[token.toUpperCase()];
  if (label === undefined) {
    return raw;
  }
  return label;
}

export function problemSummary(problem?: PluginProblem): string {
  if (problem === undefined) {
    return '';
  }
  const code = (problem.code ?? '').trim();
  const message = (problem.message ?? '').trim();
  const related = (problem.relatedPluginIds ?? [])
    .map((item) => item.trim())
    .filter((item) => item !== '');
  const label = problemCodeLabel(code);
  const codeText = label === '' ? '' : label === code ? code : `${label} · ${code}`;
  const described =
    message !== ''
      ? message
      : codeText !== ''
        ? '节点返回失败码，但没有给出原因说明'
        : '节点没有给出失败原因';
  const withCode = codeText === '' ? described : `${described}（${codeText}）`;
  return related.length === 0 ? withCode : `${withCode}；相关插件：${related.join('、')}`;
}

export interface CandidateInstallState {
  ok: boolean;
  reason?: string;
}

export function candidateInstallState(candidate: PluginCandidate): CandidateInstallState {
  if (!candidate.selectable) {
    const reason = problemSummary(candidate.problem);
    return { ok: false, reason: reason === '' ? '节点判定此候选不可安装' : reason };
  }
  if (candidate.archiveSha256.trim() === '' || candidate.packageDigest.trim() === '') {
    return { ok: false, reason: '候选缺少归档摘要或包摘要，无法绑定安装目标' };
  }
  return { ok: true };
}

/** 安装必须绑定列表给出的双摘要；缺任一摘要就不发请求 */
export function installPayload(candidate: PluginCandidate): NodePluginActionRequest | undefined {
  if (!candidateInstallState(candidate).ok) {
    return undefined;
  }
  return {
    action: 'install',
    archiveSha256: candidate.archiveSha256.trim(),
    packageDigest: candidate.packageDigest.trim(),
  };
}

/**
 * 强停目标是当前存活 Worker 的代次。stoppingGenerations 是已退役代次，
 * 不拿来猜测；没有 Worker 代次时不提供强停。
 */
export function forceStopTarget(installed: InstalledPlugin): string | undefined {
  const value = (installed.workerGeneration ?? '').trim();
  return value === '' ? undefined : value;
}

export function forceStopPayload(
  bootId: string,
  installed: InstalledPlugin,
): NodePluginActionRequest | undefined {
  const generation = forceStopTarget(installed);
  const boot = bootId.trim();
  if (generation === undefined || boot === '') {
    return undefined;
  }
  return { action: 'forceStop', bootId: boot, generation };
}

export type PluginActionName = Exclude<NodePluginActionRequest['action'], 'install'>;

export interface PluginActionDescriptor {
  action: PluginActionName;
  label: string;
  /** 当前状态下是否展示该操作；隐藏的状态用文字说明，不用悬停代替 */
  visible: boolean;
  blockedReason?: string;
}

export function pluginActionDescriptors(
  installed: InstalledPlugin,
  inventory: NodePluginInventory,
): PluginActionDescriptor[] {
  const pending = installed.uninstallPending
    ? '卸载未完成，先刷新确认 Worker 已退出'
    : undefined;
  const descriptors: PluginActionDescriptor[] = [
    {
      action: 'enable',
      label: '启用',
      visible: !installed.enabled,
      blockedReason: pending,
    },
    {
      action: 'disable',
      label: '禁用',
      visible: installed.enabled,
      blockedReason: pending,
    },
    {
      action: 'reload',
      label: '重载',
      visible: true,
      // 节点清单声明 supportsReload 即支持；customReload=false 只是会等旧 Worker 退出后重新启用，
      // 不是禁用条件。禁用插件没有可重载的 Worker，卸载进行中也不重载。
      blockedReason: !inventory.supportsReload
        ? '节点不支持手动重载（旧节点）'
        : !installed.enabled
          ? '插件已禁用，先启用再重载'
          : pending,
    },
    {
      action: 'forceStop',
      label: '强停 Worker',
      visible: installed.enabled,
      blockedReason:
        forceStopTarget(installed) === undefined
          ? '清单没有给出运行中的 Worker 代次'
          : inventory.bootId.trim() === ''
            ? '清单没有返回节点启动标识，无法绑定强停目标'
            : undefined,
    },
    {
      action: 'uninstall',
      label: '卸载',
      visible: true,
      blockedReason: pending,
    },
  ];
  return descriptors;
}

export interface PluginConfigAccess {
  available: boolean;
  reason?: string;
}

export function pluginConfigDescriptor(
  inventory: NodePluginInventory,
  installed: InstalledPlugin,
): PluginConfigAccess {
  if (!inventory.supportsConfigEdit) {
    return { available: false, reason: '节点不支持插件配置编辑（旧节点）' };
  }
  if (!installed.hasEditableConfig) {
    return { available: false, reason: '该插件没有节点可发现的既有配置' };
  }
  if (installed.uninstallPending) {
    return { available: false, reason: '卸载未完成，暂不提供配置编辑' };
  }
  return { available: true };
}

export interface PluginConfigModeMeta {
  label: string;
  effect: string;
  known: boolean;
}

/** 保存模式来自 proto 枚举字符串 PLUGIN_CONFIG_MODE_*，兼容短值与大小写 */
export function configModeMeta(mode: string): PluginConfigModeMeta {
  const token = enumToken(mode, 'pluginconfigmode');
  switch (token) {
    case 'inplace':
      return {
        label: '原位重载',
        effect: '保存后由插件就地重载配置，不重启 Worker。',
        known: true,
      };
    case 'restartworker':
      return {
        label: '重启 Worker',
        effect: '保存后重启插件 Worker；期间该插件的调用会短暂不可用。',
        known: true,
      };
    case 'saveonly':
      return {
        label: '仅保存',
        effect: '只写入配置文件，不主动重载；下次重载或启动时生效。',
        known: true,
      };
    case 'unspecified':
      return {
        label: '节点未返回保存模式',
        effect: '节点没有声明保存后的动作；请按保存回执核对实际结果。',
        known: false,
      };
    default:
      return {
        label: mode.trim() === '' ? '节点未返回保存模式' : mode.trim(),
        effect: '未识别的保存模式；请按保存回执核对实际结果。',
        known: false,
      };
  }
}

export interface PluginConfigOutcomeMeta extends ToneMeta {
  known: boolean;
}

/** 保存结果来自 proto 枚举字符串 PLUGIN_CONFIG_OUTCOME_*；RPC 成功不等于配置已生效 */
export function configOutcomeMeta(outcome: string): PluginConfigOutcomeMeta {
  const token = enumToken(outcome, 'pluginconfigoutcome');
  switch (token) {
    case 'reloaded':
      return { label: '已保存并重载', tone: 'green', known: true };
    case 'saved':
      return { label: '已保存', tone: 'green', known: true };
    case 'unchanged':
      return { label: '内容无变化', tone: 'grey', known: true };
    case 'restored':
      return { label: '保存失败，已恢复原配置', tone: 'amber', known: true };
    case 'needsreview':
      return { label: '需要人工核查', tone: 'red', known: true };
    case 'unspecified':
      return { label: '节点未给出保存结果类型', tone: 'grey', known: false };
    default: {
      const raw = outcome.trim();
      return { label: raw === '' ? '未识别保存结果' : raw, tone: 'grey', known: false };
    }
  }
}

/** 只有节点明确给出字段表单时才用字段编辑；空对象仍走原文 */
export function configFieldsFor(
  config: Pick<NodePluginConfig, 'formAvailable' | 'fields'>,
): PluginConfigField[] | undefined {
  if (!config.formAvailable) {
    return undefined;
  }
  const fields = config.fields ?? [];
  return fields.length === 0 ? undefined : fields;
}

export function validateConfigFields(fields: PluginConfigField[]): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of fields) {
    try {
      JSON.parse(field.jsonValue);
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      errors[field.key] = `不是合法 JSON：${reason}`;
    }
  }
  return errors;
}

/**
 * 用字段原文拼出完整 JSON。不能先 JSON.parse 再 stringify：
 * 大整数（超过 2^53）会因此改值，配置必须按原文逐字段保留。
 */
export function composeConfigText(
  fields: PluginConfigField[],
): { ok: true; text: string } | { ok: false; errors: Record<string, string> } {
  const errors = validateConfigFields(fields);
  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  const body = fields
    .map((field) => `  ${JSON.stringify(field.key)}: ${field.jsonValue}`)
    .join(',\n');
  return { ok: true, text: `{\n${body === '' ? '' : `${body}\n`}}` };
}

/** 原文保存前只做语法检查；空正文按契约原样提交用于修复 */
export function validateConfigText(text: string): { ok: true } | { ok: false; message: string } {
  if (text.trim() === '') {
    return { ok: true };
  }
  try {
    JSON.parse(text);
    return { ok: true };
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, message: `正文不是合法 JSON：${reason}` };
  }
}

export interface NodeDraftInput {
  name: string;
  endpoint: string;
  token: string;
  fingerprint: string;
  /** 编辑时显式清除已有指纹，提交空串；不清除时空串表示保留 */
  clearFingerprint: boolean;
  /** Windows 节点 SteamCMD 安装目录；仅当 windowsNode 为真时提交，空串表示清除 */
  steamcmdDirectory?: string;
  /** 当前节点是已核实的 Windows 节点；非 Windows 不提交该字段 */
  windowsNode?: boolean;
}

export interface NodeDraftErrors {
  name?: string;
  endpoint?: string;
  token?: string;
  fingerprint?: string;
  steamcmdDirectory?: string;
}

const ENDPOINT_PATTERN = /^https?:\/\/\S+$/i;
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F-\u009F]/;
const NAME_MAX = 64;
const ENDPOINT_MAX = 2048;
const TOKEN_MAX = 8192;

export function validateNodeDraft(
  input: NodeDraftInput,
  mode: 'create' | 'edit',
): NodeDraftErrors {
  const errors: NodeDraftErrors = {};
  const name = input.name.trim();
  if (name === '') {
    errors.name = '请填写节点名称';
  } else if (Array.from(name).length > NAME_MAX) {
    errors.name = `节点名称最多 ${NAME_MAX} 个字符`;
  } else if (CONTROL_CHARACTERS.test(name)) {
    errors.name = '节点名称不能包含控制字符';
  }
  const endpoint = input.endpoint.trim();
  if (endpoint === '') {
    errors.endpoint = '请填写节点接入地址';
  } else if (endpoint.length > ENDPOINT_MAX) {
    errors.endpoint = `接入地址过长（最多 ${ENDPOINT_MAX} 个字符）`;
  } else if (!ENDPOINT_PATTERN.test(endpoint)) {
    errors.endpoint = '地址必须以 http:// 或 https:// 开头，且不能包含空格';
  }
  const token = input.token.trim();
  if (mode === 'create' && token === '') {
    errors.token = '请填写安装器提供的节点令牌';
  } else if (token.length > TOKEN_MAX) {
    errors.token = `接入令牌过长（最多 ${TOKEN_MAX} 个字符）`;
  }
  if (input.clearFingerprint && input.fingerprint.trim() !== '') {
    errors.fingerprint = '已选择清除指纹，不要再填写新指纹';
  }
  if (input.windowsNode === true) {
    const directoryError = validateSteamcmdDirectory(input.steamcmdDirectory ?? '');
    if (directoryError !== undefined) {
      errors.steamcmdDirectory = directoryError;
    }
  }
  return errors;
}

export interface NodePayload {
  name: string;
  endpoint: string;
  token?: string;
  /** 空串只在编辑时表示删除指纹 */
  fingerprint?: string;
  /** Windows 节点：省略保留，空串清除 */
  steamcmdDirectory?: string;
}

/**
 * 生成提交载荷：编辑时留空令牌表示保留；指纹留空保留，勾选清除才发空串。
 * 复制来的令牌常带首尾空白，提交前去掉，令牌本体不改写。
 */
export function buildNodePayload(
  input: NodeDraftInput,
  mode: 'create' | 'edit',
): { ok: true; payload: NodePayload } | { ok: false; errors: NodeDraftErrors } {
  const errors = validateNodeDraft(input, mode);
  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  const payload: NodePayload = {
    name: input.name.trim(),
    endpoint: input.endpoint.trim(),
  };
  const token = input.token.trim();
  if (token !== '') {
    payload.token = token;
  }
  if (input.clearFingerprint) {
    payload.fingerprint = '';
  } else {
    const fingerprint = input.fingerprint.trim();
    if (fingerprint !== '') {
      payload.fingerprint = fingerprint;
    }
  }
  // Windows 节点始终提交该字段：空串表示清除已保存目录，避免「留空保留」与「清除」混淆
  if (input.windowsNode === true) {
    payload.steamcmdDirectory = (input.steamcmdDirectory ?? '').trim();
  }
  return { ok: true, payload };
}

export interface ConnectionActionMeta {
  /** PUT /connection 的 maintenance 值 */
  maintenance: boolean;
  label: '恢复连接' | '下线（仅断开）';
}

/** maintenance 是面板持久保存的意图：维护下线时只能显式恢复 */
export function connectionActionMeta(status: string): ConnectionActionMeta {
  return status === 'maintenance'
    ? { maintenance: false, label: '恢复连接' }
    : { maintenance: true, label: '下线（仅断开）' };
}
