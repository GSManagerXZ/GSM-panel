import { useCallback, useEffect, useRef, useState } from 'react';
import { gameDeploymentsApi, type MinecraftEnvironment } from '../../api/gameDeployments';
import { messageOf } from '../../lib/format';

export type MinecraftEnvironmentPhase = 'idle' | 'loading' | 'ready' | 'error';

export interface MinecraftEnvironmentState {
  environment: MinecraftEnvironment | undefined;
  phase: MinecraftEnvironmentPhase;
  error: string | undefined;
  reload: () => void;
}

interface KeyedEnvironment {
  phase: MinecraftEnvironmentPhase;
  data?: MinecraftEnvironment;
  dataKey?: string;
  error?: string;
}

const IDLE: KeyedEnvironment = { phase: 'idle' };

/**
 * 目标节点的 Minecraft 部署环境：按 nodeId 与读取代次隔离。
 * 未选节点时不发请求；切换节点当帧清空视图，迟到的旧节点响应一律丢弃，
 * 也不复用 Steam 预检结果冒充 Minecraft 环境。
 */
export function useMinecraftEnvironment(nodeId: string, reloadSignal = 0): MinecraftEnvironmentState {
  const [state, setState] = useState<KeyedEnvironment>(IDLE);
  const generationRef = useRef(0);
  const lastSignalRef = useRef(reloadSignal);

  const load = useCallback((targetNodeId: string) => {
    const generation = ++generationRef.current;
    if (targetNodeId === '') {
      setState(IDLE);
      return;
    }
    setState((previous) =>
      previous.dataKey === targetNodeId
        ? { phase: 'loading', data: previous.data, dataKey: previous.dataKey }
        : { phase: 'loading' },
    );
    gameDeploymentsApi
      .minecraftEnvironment(targetNodeId)
      .then((data) => {
        if (generationRef.current !== generation) {
          return;
        }
        // 回执必须属于本次目标节点；编号不符说明读到了别的节点结果，不能当就绪依据
        if ((data.nodeId ?? '').trim() !== targetNodeId) {
          setState((previous) =>
            previous.dataKey === targetNodeId
              ? {
                  phase: 'error',
                  data: previous.data,
                  dataKey: targetNodeId,
                  error: '节点返回的环境编号与目标节点不一致，已忽略这次结果；请重新检测。',
                }
              : {
                  phase: 'error',
                  error: '节点返回的环境编号与目标节点不一致，已忽略这次结果；请重新检测。',
                },
          );
          return;
        }
        setState({ phase: 'ready', data, dataKey: targetNodeId });
      })
      .catch((error: unknown) => {
        if (generationRef.current !== generation) {
          return;
        }
        setState((previous) =>
          previous.dataKey === targetNodeId
            ? { phase: 'error', data: previous.data, dataKey: previous.dataKey, error: messageOf(error) }
            : { phase: 'error', error: messageOf(error) },
        );
      });
  }, []);

  useEffect(() => {
    load(nodeId);
    return () => {
      generationRef.current += 1;
    };
  }, [nodeId, load]);

  useEffect(() => {
    if (reloadSignal === lastSignalRef.current) {
      return;
    }
    lastSignalRef.current = reloadSignal;
    if (nodeId !== '') {
      load(nodeId);
    }
  }, [reloadSignal, nodeId, load]);

  const reload = useCallback(() => {
    load(nodeId);
  }, [load, nodeId]);

  const environment = nodeId !== '' && state.dataKey === nodeId ? state.data : undefined;
  return {
    environment,
    phase: nodeId === '' ? 'idle' : state.phase,
    error: nodeId === '' ? undefined : state.error,
    reload,
  };
}
