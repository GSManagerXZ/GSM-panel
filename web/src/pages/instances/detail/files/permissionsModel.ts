/**
 * 文件权限编辑的纯规则：九项 rwx 位、三位八进制、递归分类型与请求组装。
 * 不读取页面状态，不发请求；页面与局部测试共用这里的判断。
 */
import type { FileEntry } from './model';

export type PermissionTargetKind = 'file' | 'directory';
export type PermissionIssueField = 'target' | 'file' | 'recursive';

/** 打开弹窗时从列表条目固定下来的目标身份与版本，提交前不随列表刷新改写。 */
export interface PermissionEntry {
  name: string;
  path: string;
  kind: PermissionTargetKind;
  revision: string;
  mode: string;
}

export interface PermissionDraft {
  target: PermissionEntry;
  /** 当前目标的编辑值：文件用 fileMode，目录用 directoryMode。 */
  targetMode: string;
  /** 递归开启时是否修改目录（含当前目录与所有子目录）；关闭递归或文件目标时恒为 true。 */
  targetIncluded: boolean;
  /** 目录显式递归开关，默认关闭。 */
  recursive: boolean;
  /** 递归开启时是否修改子项中的普通文件。 */
  fileIncluded: boolean;
  /** 子项中文件的编辑值；启用后才参与校验与提交。 */
  fileMode: string;
}

export type PermissionOperation = {
  action: 'setPermissions';
  path: string;
  kind: PermissionTargetKind;
  revision: string;
  fileMode?: string;
  directoryMode?: string;
  recursive?: true;
};

export type PermissionBuildResult =
  | { ok: true; body: PermissionOperation }
  | { ok: false; field: PermissionIssueField; message: string };

const MODE_PATTERN = /^[0-7]{3}$/;

export const PERMISSION_ROLE_LABELS = ['属主', '所属组', '其他用户'] as const;

export const PERMISSION_BITS = [
  { key: 'read', label: '读', letter: 'r', value: 4 },
  { key: 'write', label: '写', letter: 'w', value: 2 },
  { key: 'execute', label: '执行', letter: 'x', value: 1 },
] as const;

export type PermissionBit = (typeof PERMISSION_BITS)[number]['value'];
export type PermissionRow = 0 | 1 | 2;

export function isPermissionMode(value: unknown): value is string {
  return typeof value === 'string' && MODE_PATTERN.test(value);
}

/** 只接受能力版本 1；旧节点、Windows 节点和未知版本都不开放权限编辑。 */
export function permissionsCapable(page: { permissionsVersion?: unknown }): boolean {
  return page.permissionsVersion === 1;
}

/** 普通文件/目录同时带三位八进制 mode 与非空 revision 才可编辑。 */
export function permissionEditable(
  entry: Pick<FileEntry, 'kind' | 'mode' | 'revision'>,
  supported: boolean,
): boolean {
  return (
    supported &&
    (entry.kind === 'file' || entry.kind === 'directory') &&
    isPermissionMode(entry.mode) &&
    typeof entry.revision === 'string' &&
    entry.revision.trim() !== ''
  );
}

/** 回填当前权限，目录默认不递归，文件类型默认不启用。 */
export function openPermissionDraft(path: string, entry: FileEntry): PermissionDraft | null {
  if (path === '' || !permissionEditable(entry, true)) return null;
  const kind = entry.kind as PermissionTargetKind;
  const mode = entry.mode as string;
  return {
    target: {
      name: entry.name,
      path,
      kind,
      revision: entry.revision as string,
      mode,
    },
    targetMode: mode,
    targetIncluded: true,
    recursive: false,
    fileIncluded: false,
    fileMode: '',
  };
}

/** 位状态只读取完整的三位权限值；不完整或不合法时全部按未勾选展示。 */
export function permissionBit(mode: string, row: PermissionRow, bit: PermissionBit): boolean {
  if (!isPermissionMode(mode)) return false;
  return (Number(mode[row]) & bit) === bit;
}

/** 只有空输入或完整合法的三位八进制才允许用勾选设置；未校验输入保持原样。 */
export function permissionToggleEnabled(value: string): boolean {
  return value === '' || isPermissionMode(value);
}

/**
 * 切换某位：空输入以 000 为底，再应用本次勾选。
 * 非空但未通过校验的输入原样返回，不静默删字符、前导位或截断。
 */
export function togglePermissionMode(
  current: string,
  row: PermissionRow,
  bit: PermissionBit,
  checked: boolean,
): string {
  if (current !== '' && !isPermissionMode(current)) return current;
  const digits = isPermissionMode(current) ? current.split('').map(Number) : [0, 0, 0];
  const next = checked ? digits[row] | bit : digits[row] & ~bit;
  digits[row] = next & 7;
  return digits.join('');
}

/** 三位八进制的符号写法，如 755 → rwxr-xr-x；不完整时显示占位。 */
export function modeSymbolic(mode: string): string {
  if (!isPermissionMode(mode)) return '—';
  return mode
    .split('')
    .map((digit) => {
      const value = Number(digit);
      return `${value & 4 ? 'r' : '-'}${value & 2 ? 'w' : '-'}${value & 1 ? 'x' : '-'}`;
    })
    .join('');
}

/** 任一身份的目录执行位从有到无：撤销后对应身份可能无法进入目录。 */
export function revokesExecutePermission(from: string, to: string): boolean {
  if (!isPermissionMode(from) || !isPermissionMode(to)) return false;
  for (let row = 0; row < 3; row += 1) {
    if ((Number(from[row]) & 1) === 1 && (Number(to[row]) & 1) === 0) return true;
  }
  return false;
}

const INVALID_TARGET_MODE = '权限格式无效：请输入恰好三位八进制数（每位只能是 0–7，例如 755，不写前导 0）。';
const INVALID_FILE_MODE = '文件权限格式无效：请输入恰好三位八进制数（每位只能是 0–7，例如 644，不写前导 0）。';
const NO_RECURSIVE_TYPE = '请至少选择「目录权限」或「文件权限」中的一项；未选择的类型保持不变。';

export interface PermissionFieldIssues {
  target?: string;
  file?: string;
  recursive?: string;
}

/** 逐字段列出当前草稿的有效性问题；未启用或不参与提交的字段不报错。 */
export function permissionFieldIssues(draft: PermissionDraft): PermissionFieldIssues {
  const issues: PermissionFieldIssues = {};
  const { target } = draft;
  if (target.path === '' || target.revision.trim() === '' || !isPermissionMode(target.mode)) {
    issues.target = '目标信息不完整，请刷新目录后重新打开权限编辑。';
    return issues;
  }
  if (target.kind === 'file') {
    if (!isPermissionMode(draft.targetMode)) issues.target = INVALID_TARGET_MODE;
    return issues;
  }
  if (!draft.recursive) {
    if (!isPermissionMode(draft.targetMode)) issues.target = INVALID_TARGET_MODE;
    return issues;
  }
  if (!draft.targetIncluded && !draft.fileIncluded) issues.recursive = NO_RECURSIVE_TYPE;
  if (draft.targetIncluded && !isPermissionMode(draft.targetMode)) issues.target = INVALID_TARGET_MODE;
  if (draft.fileIncluded && !isPermissionMode(draft.fileMode)) issues.file = INVALID_FILE_MODE;
  return issues;
}

/**
 * 按契约组装 setPermissions 正文：
 * - 文件只带 fileMode，不允许递归；
 * - 目录非递归只带 directoryMode；
 * - 目录递归必须至少启用一种类型，未启用类型的编辑值即使残留也不会提交。
 */
export function buildPermissionRequest(draft: PermissionDraft): PermissionBuildResult {
  const issues = permissionFieldIssues(draft);
  if (issues.target) return { ok: false, field: 'target', message: issues.target };
  if (issues.file) return { ok: false, field: 'file', message: issues.file };
  if (issues.recursive) return { ok: false, field: 'recursive', message: issues.recursive };

  const { target } = draft;
  const base = {
    action: 'setPermissions' as const,
    path: target.path,
    kind: target.kind,
    revision: target.revision,
  };
  if (target.kind === 'file') {
    return { ok: true, body: { ...base, fileMode: draft.targetMode } };
  }
  if (!draft.recursive) {
    return { ok: true, body: { ...base, directoryMode: draft.targetMode } };
  }
  return {
    ok: true,
    body: {
      ...base,
      ...(draft.targetIncluded ? { directoryMode: draft.targetMode } : {}),
      ...(draft.fileIncluded ? { fileMode: draft.fileMode } : {}),
      recursive: true,
    },
  };
}
