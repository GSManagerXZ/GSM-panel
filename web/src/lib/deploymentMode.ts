import type { PanelStatus } from '../federation/contract';
import type { NodePluginInventory } from '../api/nodes';

export const OFFLINE_UPDATE = '当前部署仅支持离线覆盖更新。请将新安装包与同批安装入口放在同一目录，通过安装入口更新。';
const NODE_UNKNOWN = '无法核实节点部署策略。请检查节点连接和插件清单后刷新页面。';

export function upgradeBlockReason(phase: string, mode: PanelStatus['deploymentMode'], offlineOnly?: boolean) {
  if (offlineOnly === true || (phase === 'ready' && mode === 'standard')) return OFFLINE_UPDATE;
  if (phase === 'loading') return '正在核实部署模式…';
  if (phase !== 'ready' || mode !== 'plugins') return '无法核实面板部署策略。请检查面板状态后刷新页面。';
  if (offlineOnly !== undefined && offlineOnly !== false) return NODE_UNKNOWN;
  return undefined;
}

/** 原批次不是当前许可。按目标分别核实，库存读取失败不影响其他节点。 */
export async function checkBatchPolicies(
  nodeIds: string[],
  readInventory: (nodeId: string) => Promise<NodePluginInventory>,
) {
  const checks = await Promise.all(nodeIds.map(async (id) => {
    try {
      const inventory = await readInventory(id);
      if (!Array.isArray(inventory.installed) || !inventory.bootId.trim()) return [id, NODE_UNKNOWN] as const;
      return [id, upgradeBlockReason('ready', 'plugins', inventory.offlineOnly)] as const;
    } catch {
      return [id, NODE_UNKNOWN] as const;
    }
  }));
  return new Map(checks);
}
