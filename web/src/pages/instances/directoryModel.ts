/**
 * 实例与部署共用的目录路径规则。
 *
 * Linux 节点核实文件授权后，日常输入使用文件视图路径（以 `/` 为授权根起点），
 * 由面板后端解析为真实宿主目录再交给 Runner / Docker / Steam。
 * 授权根外的合法目录仍以显式宿主绝对路径输入；两套命名空间不能靠文本猜测互相转换。
 *
 * 这里只做确定性的路径分段映射和输入校验，不解析符号链接，也不假造授权根。仅当 Options
 * 已核实 fileRoot 为 `/`、hostBasePath、directoryGeneration 且具备目录绑定时才允许文件视图；
 * basePath/suggestedPath 保留后端旧宿主语义，不能当作 / 路径建议。
 */
import type { InstanceNodeOptions } from '../../api/instances';

export type DirectoryViewMode = 'file' | 'host';

export interface DirectoryRoot {
  /** 文件视图起点；Linux 核实成功时为 `/` */
  virtualRoot: string;
  /** 授权根对应的真实宿主路径 */
  hostRoot: string;
  /** 本次文件授权的代次 */
  generation: string;
}

function isLinuxOs(os: string | undefined): boolean {
  return /^linux/i.test((os ?? '').trim());
}

/** 只去掉目录根末尾的分隔符；不 trim，也不改写目录名中的空白。 */
function stripRootTrailingSlashes(value: string): string | undefined {
  if (
    value === '' ||
    value !== value.trim() ||
    !value.startsWith('/') ||
    value.includes('\\') ||
    /[\u0000-\u001F\u007F-\u009F]/.test(value)
  ) {
    return undefined;
  }
  if (value === '/') {
    return '/';
  }
  const stripped = value.replace(/\/+$/, '');
  return stripped === '' ? undefined : stripped;
}

/**
 * 严格规范的授权根内路径分段：不 trim、不折叠 `//`、不把 `.` 当等价路径。
 * 无法无损表达时返回 undefined，调用方必须保留原宿主路径或要求重新选择。
 */
function canonicalSegments(value: string): string[] | undefined {
  if (
    value === '' ||
    value !== value.trim() ||
    !value.startsWith('/') ||
    value.includes('\\') ||
    /[\u0000-\u001F\u007F-\u009F]/.test(value)
  ) {
    return undefined;
  }
  if (value === '/') {
    return [];
  }
  if (value.endsWith('/')) {
    return undefined;
  }
  const parts = value.slice(1).split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    return undefined;
  }
  return parts;
}

function segmentsToPath(segments: string[]): string {
  return segments.length === 0 ? '/' : `/${segments.join('/')}`;
}

/** 严格规范的授权根内路径；输入保持原样，不做 trim 或路径折叠。 */
export function canonicalVirtualDirectory(value: string): string | undefined {
  const segments = canonicalSegments(value);
  return segments === undefined ? undefined : segmentsToPath(segments);
}

/**
 * 该节点的 Linux 授权根上下文；Windows、未核实授权根或缺少代次/绑定时返回 undefined。
 * 只有这里返回上下文时，界面才提供 `/` 路径输入并提交 file 视图。
 */
export function directoryRootOf(options: InstanceNodeOptions | undefined): DirectoryRoot | undefined {
  if (options === undefined || !isLinuxOs(options.os)) {
    return undefined;
  }
  if (options.directoryPreview !== true || options.directoryBinding !== true) {
    return undefined;
  }
  const virtualRoot = options.fileRoot;
  const hostRoot = stripRootTrailingSlashes(options.hostBasePath ?? '');
  const generation = (options.directoryGeneration ?? '').trim();
  if (virtualRoot !== '/' || generation === '' || hostRoot === undefined || hostRoot === '') {
    return undefined;
  }
  return { virtualRoot, hostRoot, generation };
}

/**
 * Options 新增的 / 建议路径；只接受严格规范的 / 路径。
 * 后端旧字段 suggestedPath 仍是宿主路径，任何时候都不能传给这里。
 */
export function suggestedFilePathOf(options: InstanceNodeOptions | undefined): string | undefined {
  const value = options?.suggestedFilePath ?? '';
  if (value === '' || value === '/') {
    return undefined;
  }
  return canonicalVirtualDirectory(value);
}

/**
 * 把授权根内的宿主路径确定性映射为文件视图路径。按完整路径分段比较，避免
 * `/srv/gsm` 与 `/srv/gsm2` 这类前缀误判；越界或无法规范化时返回 undefined。
 */
export function virtualPathFromHost(hostPath: string, hostRoot: string): string | undefined {
  const host = canonicalSegments(hostPath);
  const root = canonicalSegments(stripRootTrailingSlashes(hostRoot) ?? '');
  if (host === undefined || root === undefined || host.length < root.length) {
    return undefined;
  }
  for (let index = 0; index < root.length; index += 1) {
    if (host[index] !== root[index]) {
      return undefined;
    }
  }
  return segmentsToPath(host.slice(root.length));
}

/** 把文件视图路径确定性映射为宿主路径；输入不是严格规范形式时返回 undefined。 */
export function hostPathFromVirtual(virtualPath: string, hostRoot: string): string | undefined {
  const virtual = canonicalSegments(virtualPath);
  const root = canonicalSegments(stripRootTrailingSlashes(hostRoot) ?? '');
  if (virtual === undefined || root === undefined) {
    return undefined;
  }
  return segmentsToPath([...root, ...virtual]);
}

/** 文件视图路径的输入规则；不做 trim/折叠，无法无损表达时要求用户修正。 */
export function validateVirtualDirectory(value: string): string | undefined {
  const text = value;
  if (text === '') {
    return '请填写授权根内路径';
  }
  if (text !== text.trim()) {
    return '路径首尾不能有空格；目录名内部的空格请保留在路径内部';
  }
  if (text.includes('\\')) {
    return '授权根内路径使用 / 分隔，不能包含反斜杠';
  }
  if (/[\u0000-\u001F\u007F-\u009F]/.test(text)) {
    return '路径不能包含控制字符';
  }
  if (!text.startsWith('/')) {
    return '授权根内路径必须以 / 开头，例如 /instance-a1b2';
  }
  if (text === '/') {
    return '不要把授权根 / 直接作为实例或部署目录';
  }
  if (text.endsWith('/')) {
    return '路径不能以 / 结尾';
  }
  if (text.includes('//')) {
    return '路径不能包含重复的 /';
  }
  if (text.split('/').some((segment) => segment === '..')) {
    return '路径不能包含上级目录（..）';
  }
  if (text.split('/').some((segment) => segment === '.')) {
    return '路径不能包含 . 段';
  }
  if (canonicalVirtualDirectory(text) === undefined) {
    return '路径格式无法识别';
  }
  return undefined;
}

/** 默认视图：Linux 授权根可用时用文件视图，其余保持宿主路径。 */
export function defaultDirectoryView(options: InstanceNodeOptions | undefined): DirectoryViewMode {
  return directoryRootOf(options) === undefined ? 'host' : 'file';
}

/**
 * 输入看起来是授权根的宿主路径时给出切换提示。只用于界面提醒，
 * 不自动转换、不改变提交视图；真正解析仍由面板按显式视图和代次完成。
 */
export function looksLikeHostPath(value: string, hostRoot: string): boolean {
  const root = stripRootTrailingSlashes(hostRoot ?? '');
  // 授权根本身是 / 时所有路径都像宿主路径，提示没有区分度，直接跳过。
  if (value === '' || root === undefined || root === '/') {
    return false;
  }
  return value === root || value.startsWith(`${root}/`);
}

export type DirectorySwitchReason =
  | 'missing-root'
  | 'generation-changed'
  | 'unmapped'
  | 'outside-root'
  | 'root-path';

export interface DirectoryViewSwitchResult {
  path: string;
  view: DirectoryViewMode;
  generation?: string;
  /** 原路径未保留（清空或回退建议）；界面须提示并清除创建勾选 */
  reset: boolean;
  reason?: DirectorySwitchReason;
}

/**
 * 文件视图与宿主视图切换的唯一规则：
 * - file → host 只有在当前代次与 Options 已核实代次一致时才按宿主根确定性转换；
 *   缺授权根、代次未确认或已变化时一律清空，绝不把 / 路径静默当成宿主路径。
 * - host → file 按当前授权根映射；根外或授权根本身回退建议路径并标记 reset。
 * - 同一视图直接返回，不改值。
 */
export function switchDirectoryView(
  current: { path: string; view: DirectoryViewMode; generation?: string },
  next: DirectoryViewMode,
  options: InstanceNodeOptions | undefined,
): DirectoryViewSwitchResult {
  const value = current.path;
  const generation = (current.generation ?? '').trim();
  if (next === current.view) {
    return { path: value, view: current.view, generation: current.generation, reset: false };
  }
  const root = directoryRootOf(options);
  if (next === 'host') {
    if (value === '') {
      return { path: '', view: 'host', generation: undefined, reset: false };
    }
    if (root === undefined) {
      return { path: '', view: 'host', generation: undefined, reset: true, reason: 'missing-root' };
    }
    if (generation === '' || generation !== root.generation) {
      return {
        path: '',
        view: 'host',
        generation: undefined,
        reset: true,
        reason: 'generation-changed',
      };
    }
    if (value === '/') {
      return { path: '', view: 'host', generation: undefined, reset: true, reason: 'root-path' };
    }
    const host = hostPathFromVirtual(value, root.hostRoot);
    if (host === undefined) {
      return { path: '', view: 'host', generation: undefined, reset: true, reason: 'unmapped' };
    }
    return { path: host, view: 'host', generation: undefined, reset: false };
  }
  if (root === undefined) {
    // 当前节点没有可核实的 / 视图；保持原视图，避免把宿主路径伪装成 / 路径。
    return { path: value, view: current.view, generation: current.generation, reset: false };
  }
  // host → file 的回退只能使用新字段 suggestedFilePath；旧 suggestedPath 是宿主路径。
  const fallbackPath = suggestedFilePathOf(options) ?? '';
  if (value === '') {
    return { path: fallbackPath, view: 'file', generation: root.generation, reset: false };
  }
  const virtual = virtualPathFromHost(value, root.hostRoot);
  if (virtual !== undefined && virtual !== '/') {
    return { path: virtual, view: 'file', generation: root.generation, reset: false };
  }
  return {
    path: fallbackPath,
    view: 'file',
    generation: root.generation,
    reset: true,
    reason: virtual === '/' ? 'root-path' : 'outside-root',
  };
}

/** 切换视图后的固定中文提示；只在 reset 时返回，避免各页面各写一套。 */
export function directoryViewSwitchNotice(result: DirectoryViewSwitchResult): string | undefined {
  if (!result.reset) {
    return undefined;
  }
  switch (result.reason) {
    case 'missing-root':
      return '当前无法核实文件授权根与代次，不能把文件视图路径自动当作宿主路径；已清空，请自行填写宿主绝对路径。';
    case 'generation-changed':
      return '文件授权代次未确认或已变化，旧 / 路径不能映射到当前宿主根；已清空，请重新选择目录后再提交。';
    case 'outside-root':
      return '原宿主路径不在当前授权根内，无法作为 / 路径继续；已回退到建议路径或留空，请重新选择。';
    case 'root-path':
      return '授权根本身不能作为实例或部署目录；已回退到建议路径或留空，请重新选择。';
    default:
      return '当前路径无法可靠转换为另一种视图；已清空，请重新选择或填写。';
  }
}

/**
 * 当前编辑视图对应的真实宿主目录：
 * - host 视图保持原字符串（不 trim，保留既有路径的尾随空白）；
 * - file 视图只有代次与 Options 当前代次一致时才确定性映射，否则 undefined；
 * - undefined 表示无法确认，不能用于预设比较、挂载匹配或静默保存。
 */
export function effectiveHostDirectory(
  path: string,
  view: DirectoryViewMode,
  generation: string | undefined,
  options: InstanceNodeOptions | undefined,
): string | undefined {
  if (view === 'host') {
    return path;
  }
  const root = directoryRootOf(options);
  const current = (generation ?? '').trim();
  if (root === undefined || current === '' || current !== root.generation) {
    return undefined;
  }
  return hostPathFromVirtual(path, root.hostRoot);
}

export interface EditableDirectory {
  path: string;
  view: DirectoryViewMode;
  generation?: string;
}

/**
 * 编辑已有实例时的初始目录：授权根内路径确定性映射为 `/` 路径，根外保留宿主路径。
 * 旧实例回执只有宿主路径，这里不迁移任何目录，也不改写运行中的配置。
 */
export function editableInstanceDirectory(
  hostPath: string,
  options: InstanceNodeOptions | undefined,
): EditableDirectory {
  const root = directoryRootOf(options);
  const value = hostPath ?? '';
  if (root === undefined) {
    return { path: value, view: 'host' };
  }
  const virtual = value === '' ? undefined : virtualPathFromHost(value, root.hostRoot);
  if (virtual !== undefined && virtual !== '/') {
    return { path: virtual, view: 'file', generation: root.generation };
  }
  return { path: value, view: 'host' };
}

export interface InstanceDirectoryDisplay {
  /** 默认展示路径：授权根内为文件视图路径，否则为宿主路径 */
  path: string;
  /** 实际宿主路径；未读取时为空串 */
  hostPath: string;
  /** 是否已确定性映射为文件视图路径 */
  mapped: boolean;
  /** 授权根可用，但该实例路径在根外（只按宿主路径呈现） */
  outsideRoot: boolean;
}

/** 详情页等只读呈现：不改变实例保存的宿主路径，只决定显示哪一套命名空间。 */
export function instanceDirectoryDisplay(
  hostPath: string,
  options: InstanceNodeOptions | undefined,
): InstanceDirectoryDisplay {
  const value = hostPath ?? '';
  const root = directoryRootOf(options);
  if (value === '' || root === undefined) {
    return { path: value, hostPath: value, mapped: false, outsideRoot: false };
  }
  const virtual = virtualPathFromHost(value, root.hostRoot);
  if (virtual !== undefined && virtual !== '/') {
    return { path: virtual, hostPath: value, mapped: true, outsideRoot: false };
  }
  return { path: value, hostPath: value, mapped: false, outsideRoot: true };
}
