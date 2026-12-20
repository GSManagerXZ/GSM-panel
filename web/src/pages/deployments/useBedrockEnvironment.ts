import { useCallback, useEffect, useRef, useState } from 'react';
import { gameDeploymentsApi, type MinecraftBedrockEnvironment } from '../../api/gameDeployments';
import { messageOf } from '../../lib/format';
import {
  IDLE_BEDROCK_ENVIRONMENT_STATE,
  bedrockEnvironmentErrorState,
  bedrockEnvironmentLoadingState,
  bedrockEnvironmentVisibleState,
  type BedrockEnvironmentLoadState,
} from './bedrockModel';

export type BedrockEnvironmentPhase = 'idle' | 'loading' | 'ready' | 'error';

export interface BedrockEnvironmentState {
  environment: MinecraftBedrockEnvironment | undefined;
  phase: BedrockEnvironmentPhase;
  error: string | undefined;
  reload: () => void;
}

/**
 * Bedrock 目标节点环境：按 nodeId 与读取代次隔离，并中止旧请求。
 * 切换节点当帧不再返回旧节点数据；迟到的旧节点响应不得写入或用于放行下一步。
 */
export function useBedrockEnvironment(nodeId: string, reloadSignal = 0): BedrockEnvironmentState {
  const [state, setState] = useState<BedrockEnvironmentLoadState>(IDLE_BEDROCK_ENVIRONMENT_STATE);
  const generationRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const lastSignalRef = useRef(reloadSignal);

  const load = useCallback((targetNodeId: string) => {
    const generation = ++generationRef.current;
    abortRef.current?.abort();
    abortRef.current = null;
    if (targetNodeId === '') {
      setState(IDLE_BEDROCK_ENVIRONMENT_STATE);
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setState((previous) => bedrockEnvironmentLoadingState(previous, targetNodeId));
    gameDeploymentsApi
      .minecraftBedrockEnvironment(targetNodeId, controller.signal)
      .then((data) => {
        if (generationRef.current !== generation) {
          return;
        }
        if ((data.nodeId ?? '').trim() !== targetNodeId) {
          setState((previous) =>
            bedrockEnvironmentErrorState(
              previous,
              targetNodeId,
              '节点返回的 Bedrock 环境编号与目标节点不一致，已忽略这次结果；请重新检测。',
            ),
          );
          return;
        }
        setState({ phase: 'ready', data, dataKey: targetNodeId });
      })
      .catch((error: unknown) => {
        if (generationRef.current !== generation || controller.signal.aborted) {
          return;
        }
        setState((previous) =>
          bedrockEnvironmentErrorState(previous, targetNodeId, messageOf(error)),
        );
      });
  }, []);

  useEffect(() => {
    load(nodeId);
    return () => {
      generationRef.current += 1;
      abortRef.current?.abort();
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

  const visible = bedrockEnvironmentVisibleState(state, nodeId);
  return {
    environment: visible.environment,
    phase: visible.phase,
    error: visible.error,
    reload,
  };
}
