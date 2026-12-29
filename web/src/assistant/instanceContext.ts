/**
 * 实例详情页的 AI 默认上下文作用域（纯状态模型，不依赖 React、不发请求）。
 *
 * 只有当前仍占用作用域的详情页才能写入快照；后来者占用（切到 B 或离开再进入）会让旧令牌失效，
 * 旧页面的迟到响应、清理与发布一律被丢弃。作用域存在但没有已授权成功的快照时，
 * 普通聊天不附带任何实例（既不沿用 A，也不编造缺字段的上下文）。
 */
import { buildInstanceDetailMessage, compactInstanceRef, type ScenarioInstanceRef } from './scenario.ts';

export interface InstanceDetailScope {
  /** 占用令牌：每次占用递增，持有它的一方才可写入或释放 */
  token: number;
  /** 占用方声明的实例 ID（路由参数）；未核实成功前没有快照 */
  instanceId: string;
  snapshot: ScenarioInstanceRef | null;
}

export interface InstanceDetailScopeView {
  instanceId: string;
  snapshot: ScenarioInstanceRef | null;
}

export function openInstanceDetailScope(previous: InstanceDetailScope | null, token: number, instanceId: string): InstanceDetailScope {
  const id = instanceId.trim();
  if (previous !== null && previous.token === token && previous.instanceId === id) {
    return previous;
  }
  return { token, instanceId: id, snapshot: null };
}

/** 只接受当前令牌、且快照属于该作用域实例的写入；否则原样返回（旧请求迟到不生效） */
export function updateInstanceDetailScope(
  current: InstanceDetailScope | null,
  token: number,
  snapshot: ScenarioInstanceRef | null,
): InstanceDetailScope | null {
  if (current === null || current.token !== token) return current;
  if (snapshot === null) {
    return current.snapshot === null ? current : { ...current, snapshot: null };
  }
  if (current.instanceId === '' || snapshot.id !== current.instanceId || snapshot.nodeId.trim() === '') {
    return current;
  }
  const next = compactInstanceRef(snapshot);
  if (
    current.snapshot !== null &&
    JSON.stringify(current.snapshot) === JSON.stringify(next)
  ) {
    return current;
  }
  return { ...current, snapshot: next };
}

/** 只释放自己持有的令牌；已被后来者抢占的旧作用域释放时不影响新作用域 */
export function closeInstanceDetailScope(current: InstanceDetailScope | null, token: number): InstanceDetailScope | null {
  if (current === null || current.token !== token) return current;
  return null;
}

/** 从已授权成功的详情字段生成快照；实例或节点编号缺失时返回 null（绝不拼半个上下文） */
export function instanceDetailSnapshot(input: {
  id?: string;
  name?: string;
  nodeId?: string;
  nodeName?: string;
  mode?: string;
  state?: string;
  runMode?: string;
  runId?: string;
}): ScenarioInstanceRef | null {
  const id = (input.id ?? '').trim();
  const nodeId = (input.nodeId ?? '').trim();
  if (id === '' || nodeId === '') return null;
  return compactInstanceRef({
    id,
    name: input.name,
    nodeId,
    nodeName: input.nodeName,
    mode: input.mode,
    state: input.state,
    runMode: input.runMode,
    runId: input.runId,
  });
}

/**
 * 普通聊天在发送时读取当前作用域：只有仍被占用的详情页且有与之匹配的已核实快照时，
 * 才把本轮请求包装成 `kind:"instanceDetail"` 消息；否则返回 null，发送原文。
 */
export function activeInstanceDetailMessage(
  current: InstanceDetailScope | null,
  userText: string,
): string | null {
  if (current === null || current.snapshot === null) return null;
  const text = userText.trim();
  if (text === '') return null;
  if (current.snapshot.id !== current.instanceId) return null;
  return buildInstanceDetailMessage(current.snapshot, text);
}

/** 助手输入区展示用：仅暴露只读视图，令牌留在 Provider 内部 */
export function instanceDetailScopeView(current: InstanceDetailScope | null): InstanceDetailScopeView | null {
  if (current === null) return null;
  return { instanceId: current.instanceId, snapshot: current.snapshot };
}
