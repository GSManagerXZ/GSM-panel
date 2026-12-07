import type { AuditSummary } from '../api/admin';

export type TagTone = 'green' | 'red' | 'grey' | 'blue';

/** 只翻译契约里写明的三种结果，其余原样显示并保持中性色 */
export function outcomeMeta(outcome: string): { label: string; tone: TagTone } {
  switch (outcome) {
    case 'success':
      return { label: '成功', tone: 'green' };
    case 'failure':
      return { label: '失败', tone: 'red' };
    case 'cancelled':
      return { label: '已取消', tone: 'grey' };
    default:
      return { label: outcome.trim() === '' ? '未返回' : outcome, tone: 'grey' };
  }
}

/** 未认证请求没有账号；有编号没用户名时显示编号，不猜测账号 */
export function auditActorLabel(record: AuditSummary): string {
  if (record.userId === undefined) {
    return '未认证';
  }
  if (record.username === undefined || record.username.trim() === '') {
    return `用户 #${record.userId}`;
  }
  return `${record.username}（#${record.userId}）`;
}

export function transportLabel(transport: string): string {
  if (transport === 'rest') {
    return 'REST';
  }
  if (transport === 'mcp') {
    return 'MCP';
  }
  return transport.trim() === '' ? '未返回' : transport;
}
