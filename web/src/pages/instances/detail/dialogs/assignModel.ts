/**
 * 分配实例弹窗的纯逻辑：普通用户分页合并、可输入多选下拉候选项构造、
 * 搜索过滤与已分配列表解析。不依赖 React，便于直接用 `node --test` 覆盖。
 */

export interface AssignableUserSummary {
  id: number;
  username: string;
  banned: boolean;
}

export interface AssignableSelectOption {
  value: string;
  label: string;
  username: string;
  banned: boolean;
  missing: boolean;
  disabled: boolean;
}

export interface AssignedMemberItem {
  id: string;
  displayName: string;
  banned: boolean;
  missing: boolean;
}

/** 合并分页拉取的普通用户列表并按账号 ID 去重 */
export function mergeUsersById<T extends { id: number }>(
  previous: T[],
  incoming: T[],
  reset: boolean,
): T[] {
  const merged = reset ? incoming : [...previous, ...incoming];
  const seen = new Set<string>();
  return merged.filter((user) => {
    const key = String(user.id);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

/**
 * 规范化 Semi Select 多选 onChange 返回值，保证输出无重复的字符串 ID 数组。
 */
export function normalizeSelectedMemberIds(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const value = String(item).trim();
    if (value === '' || seen.has(value)) {
      continue;
    }
    seen.add(value);
    out.push(value);
  }
  return out;
}

/**
 * 构造可输入多选下拉框的候选项：
 * - 已封禁账号禁止新选（disabled=true），但保留在列表里以便核对原因；
 * - 已分配却尚未出现在已加载用户中的账号（可能已删除或位于后续页）保留为可撤销项，避免静默丢失。
 */
export function buildAssignableOptions(
  users: AssignableUserSummary[],
  selectedIds: string[],
): AssignableSelectOption[] {
  const known: AssignableSelectOption[] = users.map((user) => ({
    value: String(user.id),
    label: user.banned ? `${user.username}（已封禁）` : user.username,
    username: user.username,
    banned: user.banned,
    missing: false,
    disabled: user.banned,
  }));
  const knownIds = new Set(known.map((item) => item.value));
  const missing: AssignableSelectOption[] = [];
  for (const id of selectedIds) {
    if (knownIds.has(id) || missing.some((item) => item.value === id)) {
      continue;
    }
    missing.push({
      value: id,
      label: `未核实账号 #${id}`,
      username: '',
      banned: false,
      missing: true,
      disabled: false,
    });
  }
  return [...known, ...missing];
}

/** 下拉输入筛选：按用户名或展示标签不区分大小写匹配，同时兼容精确匹配账号 ID */
export function filterAssignableOption(
  inputValue: string,
  option: { value?: unknown; label?: unknown; username?: unknown },
): boolean {
  const keyword = inputValue.trim().toLowerCase();
  if (keyword === '') {
    return true;
  }
  const username = typeof option.username === 'string' ? option.username.toLowerCase() : '';
  const label = typeof option.label === 'string' ? option.label.toLowerCase() : '';
  const value = option.value === undefined || option.value === null ? '' : String(option.value).toLowerCase();
  return username.includes(keyword) || label.includes(keyword) || value === keyword || `#${value}` === keyword;
}

/**
 * 仅解析已选择的成员用于「已分配列表」展示；未选择时返回空数组。
 */
export function resolveAssignedMembers(
  users: AssignableUserSummary[],
  selectedIds: string[],
): AssignedMemberItem[] {
  if (selectedIds.length === 0) {
    return [];
  }
  const byId = new Map<string, AssignableUserSummary>();
  for (const user of users) {
    byId.set(String(user.id), user);
  }
  const result: AssignedMemberItem[] = [];
  const seen = new Set<string>();
  for (const id of selectedIds) {
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    const user = byId.get(id);
    if (user !== undefined) {
      result.push({
        id,
        displayName: user.username,
        banned: user.banned,
        missing: false,
      });
    } else {
      result.push({
        id,
        displayName: `未核实账号 #${id}`,
        banned: false,
        missing: true,
      });
    }
  }
  return result;
}

/** 从已分配列表中移除单个成员 */
export function removeAssignedMember(selectedIds: string[], targetId: string): string[] {
  return selectedIds.filter((id) => id !== targetId);
}
