import { useCallback, useEffect, useRef, useState } from 'react';
import { instancesApi, type InstanceNodeOptions } from '../../api/instances';
import { messageOf } from '../../lib/format';

export type OptionsPhase = 'idle' | 'loading' | 'ready' | 'error';

export interface NodeOptionsState {
  phase: OptionsPhase;
  data?: InstanceNodeOptions;
  error?: string;
  /** 本次状态对应的请求节点；切换节点后的渲染间隙不接纳旧节点的回执 */
  nodeId?: string;
}

/**
 * 读取节点实例能力。节点切换、手动重试与保存起点都会重新读取；
 * 旧代次响应直接丢弃。PUT 返回同一形状，保存后原地替换数据，不另存第二份能力。
 */
export function useInstanceOptions(nodeId: string) {
  const [state, setState] = useState<NodeOptionsState>({
    phase: nodeId === '' ? 'idle' : 'loading',
  });
  const generation = useRef(0);

  const run = useCallback(() => {
    if (nodeId === '') {
      generation.current += 1;
      setState({ phase: 'idle' });
      return;
    }
    const current = ++generation.current;
    setState({ phase: 'loading', nodeId });
    instancesApi
      .options(nodeId)
      .then((data) => {
        if (generation.current !== current) {
          return;
        }
        setState({ phase: 'ready', data, nodeId });
      })
      .catch((error: unknown) => {
        if (generation.current !== current) {
          return;
        }
        setState({ phase: 'error', error: messageOf(error), nodeId });
      });
  }, [nodeId]);

  useEffect(() => {
    run();
    return () => {
      generation.current += 1;
    };
  }, [run]);

  const apply = useCallback((data: InstanceNodeOptions) => {
    setState({ phase: 'ready', data, nodeId });
  }, [nodeId]);

  return { ...state, reload: run, apply };
}
