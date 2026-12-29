/**
 * 实例详情页向 AI 助手发布默认上下文的作用域钩子。
 * 只发布「当前仍在本详情页、且该实例详情确实授权读取成功」的快照；卸载、换实例、
 * 读取失败或权限撤销（快照为 null）都会让上下文失效，不沿用上一个实例。
 * 只有用户随后在助手输入框发送普通消息时才拼入消息，发布本身不触发任何对话请求。
 */
import { useEffect } from 'react';
import { useAssistant } from './context';
import type { ScenarioInstanceRef } from './scenario';

export function useInstanceDetailContext(instanceId: string, snapshot: ScenarioInstanceRef | null): void {
  const { openInstanceDetailScope, updateInstanceDetailScope, closeInstanceDetailScope } = useAssistant();
  useEffect(() => {
    const token = openInstanceDetailScope(instanceId);
    updateInstanceDetailScope(token, snapshot);
    return () => closeInstanceDetailScope(token);
  }, [instanceId, snapshot, openInstanceDetailScope, updateInstanceDetailScope, closeInstanceDetailScope]);
}
