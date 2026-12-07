/**
 * 任务列表的展示规则：状态词、进度值、创建者与缺失字段的文案。
 * 只翻译契约里写明的状态；其余原样展示并保持中性色，不猜语义。
 */
import type { TaskSummary } from '../api/tasks';

export type TaskTone = 'green' | 'red' | 'grey' | 'blue' | 'amber';

export interface TaskStatusMeta {
  label: string;
  tone: TaskTone;
}

/** 排队中只是等待，不需要注意；已中断没有跑完，用琥珀色提示可能需要核对 */
export function taskStatusMeta(status: string): TaskStatusMeta {
  switch (status) {
    case 'queued':
      return { label: '排队中', tone: 'grey' };
    case 'running':
      return { label: '运行中', tone: 'blue' };
    case 'succeeded':
      return { label: '已完成', tone: 'green' };
    case 'failed':
      return { label: '失败', tone: 'red' };
    case 'interrupted':
      return { label: '已中断', tone: 'amber' };
    default: {
      const trimmed = status.trim();
      return { label: trimmed === '' ? '未返回' : trimmed, tone: 'grey' };
    }
  }
}

/** 接口约定 progress 是 0-100；异常值按 0 处理，不替后台补完成度 */
export function taskProgressPercent(task: TaskSummary): number {
  if (!Number.isFinite(task.progress)) {
    return 0;
  }
  return Math.min(100, Math.max(0, Math.round(task.progress)));
}

/** 条状进度条只承担状态语义；未知状态用中性色，不提前判定成功或失败 */
export function taskProgressStroke(status: string): string {
  switch (status) {
    case 'succeeded':
      return 'var(--semi-color-success)';
    case 'failed':
      return 'var(--semi-color-danger)';
    case 'running':
      return 'var(--semi-color-primary)';
    case 'interrupted':
      return 'var(--semi-color-warning)';
    default:
      return 'var(--semi-color-text-3)';
  }
}

/** 有用户名时带上编号；只有编号时如实显示编号，不猜账号 */
export function taskOwnerLabel(task: TaskSummary): string {
  const username = task.username.trim();
  return username === '' ? `用户 #${task.ownerId}` : `${username}（#${task.ownerId}）`;
}

/**
 * error 字段同时承载失败与中断摘要：失败用「失败原因」，面板重启后的
 * 不确定结果用「中断说明」并配警告色，其余情况按通用错误信息处理。
 */
export function taskErrorMeta(status: string): { title: string; warning: boolean } {
  if (status === 'interrupted') {
    return { title: '中断说明', warning: true };
  }
  if (status === 'failed') {
    return { title: '失败原因', warning: false };
  }
  return { title: '错误信息', warning: false };
}

/** 标题是任务的主要标识；后台没给标题时退回编号，避免空行 */
export function taskTitleText(task: TaskSummary): string {
  const title = task.title.trim();
  return title === '' ? `任务 #${task.id}` : title;
}

export function taskTypeText(task: TaskSummary): string {
  const type = task.type.trim();
  return type === '' ? '未返回类型' : type;
}
