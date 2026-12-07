/**
 * 把后端返回的状态字符串映射成 Semi 的颜色与时间轴类型。
 * 只翻译明确认识的词；其余一律灰色原样展示，不猜语义。
 */

export type StatusTone = 'green' | 'amber' | 'red' | 'grey';

export type TimelineTone = 'success' | 'warning' | 'error' | 'default' | 'ongoing';

const POSITIVE = new Set(['ok', 'ready', 'healthy', 'up', 'connected', 'running', 'initialized', 'available', 'active']);

const CAUTION = new Set(['degraded', 'warning', 'initializing', 'starting', 'pending', 'draining']);

const NEGATIVE = new Set(['error', 'failed', 'failure', 'down', 'unavailable', 'offline', 'unhealthy']);

function normalize(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

export function statusTone(value: string | undefined): StatusTone {
  const normalized = normalize(value);
  if (POSITIVE.has(normalized)) {
    return 'green';
  }
  if (CAUTION.has(normalized)) {
    return 'amber';
  }
  if (NEGATIVE.has(normalized)) {
    return 'red';
  }
  return 'grey';
}

export function timelineTone(value: string | undefined): TimelineTone {
  switch (statusTone(value)) {
    case 'green':
      return 'success';
    case 'amber':
      return 'warning';
    case 'red':
      return 'error';
    default:
      return 'default';
  }
}

/** 界面只认识契约里的两个角色，其余原样显示 */
export function roleLabel(role: string): string {
  if (role === 'admin') {
    return '超级管理';
  }
  if (role === 'user') {
    return '普通用户';
  }
  return role;
}

/** 展示用的状态文本：后端没给就明确写「未返回」，不用替代值 */
export function statusText(value: string | undefined): string {
  const trimmed = (value ?? '').trim();
  return trimmed === '' ? '未返回' : trimmed;
}
