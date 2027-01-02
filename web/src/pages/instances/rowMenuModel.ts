/**
 * 实例列表单行管理菜单（右键 + 触屏「更多」）的纯逻辑：
 * 超管的四个菜单项及禁用规则、普通用户完全隐藏、菜单坐标的视口收敛。
 * 不依赖 React、不发请求，便于用 `node --test` 直接覆盖。
 */

export type RowMenuAction = 'ask' | 'edit' | 'clone' | 'cloneToTemplate' | 'assign' | 'delete';

export interface RowMenuItem {
  action: RowMenuAction;
  label: string;
  disabled: boolean;
  /** 禁用原因；可用时为空串 */
  reason: string;
}

/**
 * 行内管理菜单的可用性：
 * - 离线与删除中禁用克隆（读不到能力、不能在删除流程中再派生实例）；
 * - 删除中默认禁用再次删除；只有后端明确标记 canResumeDeletion 的已知中断候选
 *   才开放「继续清理」；其余入口保持可用，错误由各弹窗按后端回执说明；
 * - 「询问 AI」对有权限看到该实例的两种角色都可用，且不依赖节点在线、删除中等等待状态；
 * - 普通用户只返回「询问 AI」，不返回任何管理项。
 */
export function rowMenuItems(instance: {
  status?: string;
  deleting?: boolean;
  canResumeDeletion?: boolean;
}, role: 'admin' | 'user' = 'admin'): RowMenuItem[] {
  const ask: RowMenuItem = { action: 'ask', label: '询问 AI', disabled: false, reason: '' };
  if (role !== 'admin') {
    return [ask];
  }
  const status = (instance.status ?? '').trim().toLowerCase();
  const deleting = status === 'deleting' || instance.deleting === true;
  const offline = status === 'nodeoffline';
  const resumable = instance.canResumeDeletion === true;
  const cloneReason = deleting
    ? '实例正在删除流程中，不能克隆。'
    : offline
      ? '节点离线，不能读取目录能力或派发克隆。'
      : '';
  return [
    ask,
    { action: 'edit', label: '编辑', disabled: false, reason: '' },
    { action: 'clone', label: '克隆', disabled: cloneReason !== '', reason: cloneReason },
    { action: 'assign', label: '分配', disabled: false, reason: '' },
    {
      action: 'delete',
      label: resumable ? '继续清理' : '删除',
      disabled: deleting && !resumable,
      reason: deleting && !resumable ? '实例正在删除流程中，不能重复发起删除。' : '',
    },
  ];
}

/**
 * 菜单锚点坐标收敛：把右键点收进视口，给菜单留出宽度与高度，
 * 任何方向都不溢出（边界处贴边显示）。坐标非法时返回 (0, 0)。
 */
export function clampMenuPosition(
  x: number,
  y: number,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
): { x: number; y: number } {
  const width = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 0;
  const height = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 0;
  const maxX = Math.max(0, width - Math.max(0, menuWidth));
  const maxY = Math.max(0, height - Math.max(0, menuHeight));
  const safeX = Number.isFinite(x) ? x : 0;
  const safeY = Number.isFinite(y) ? y : 0;
  return {
    x: Math.min(Math.max(0, safeX), maxX),
    y: Math.min(Math.max(0, safeY), maxY),
  };
}

/**
 * 实例模板只在正式多节点出现；不改单节点/预览的固定菜单。
 * 插在「克隆」之后，继续由右键与触屏「更多」共用。
 */
export function withCloneTemplate(
  items: RowMenuItem[],
  instance: { status?: string; deleting?: boolean },
  visible: boolean,
): RowMenuItem[] {
  if (!visible) return items;
  const status = (instance.status ?? '').trim().toLowerCase();
  const deleting = status === 'deleting' || instance.deleting === true;
  const reason = deleting
    ? '实例正在删除流程中，不能克隆为模板。'
    : status === 'nodeoffline'
      ? '节点离线，不能读取目录或创建模板。'
      : status === 'deploying'
        ? '实例正在部署或维护，请等待结束后再克隆为模板。'
        : '';
  const item: RowMenuItem = {
    action: 'cloneToTemplate',
    label: '克隆为模板',
    disabled: reason !== '',
    reason,
  };
  const index = items.findIndex((entry) => entry.action === 'clone');
  return index < 0 ? [...items, item] : [...items.slice(0, index + 1), item, ...items.slice(index + 1)];
}
