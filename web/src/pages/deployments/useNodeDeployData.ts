import { useCallback, useEffect, useRef, useState } from 'react';
import { gameDeploymentsApi, type SteamDeploymentCatalog } from '../../api/gameDeployments';
import { instancesApi, type InstanceNodeOptions } from '../../api/instances';
import { steamAuthApi, type SteamAccounts } from '../../api/steamAuth';
import { messageOf } from '../../lib/format';

export type NodeResourcePhase = 'idle' | 'loading' | 'ready' | 'error';

interface KeyedResource<T> {
  phase: NodeResourcePhase;
  data?: T;
  dataKey?: string;
  error?: string;
}

export interface NodeDeployData {
  catalog: SteamDeploymentCatalog | undefined;
  catalogPhase: NodeResourcePhase;
  catalogError: string | undefined;
  options: InstanceNodeOptions | undefined;
  optionsPhase: NodeResourcePhase;
  accounts: SteamAccounts | undefined;
  accountsPhase: NodeResourcePhase;
  accountsError: string | undefined;
  reloadCatalogAndOptions: () => void;
  reloadAccounts: () => void;
  reloadAll: () => void;
}

const IDLE_STATE = { phase: 'idle' as const };

/**
 * 节点绑定的部署预检、目录选项与 Steam 账号资源。
 * 严格按 nodeId 与请求代次隔离：未选节点时不发请求；切换节点当帧同步清空视图，
 * 迟到的旧节点响应一律丢弃，绝不冒充新节点预检或把 A 节点账号带到 B 节点。
 */
export function useNodeDeployData(nodeId: string, reloadSignal: number): NodeDeployData {
  const [catalogState, setCatalogState] = useState<KeyedResource<SteamDeploymentCatalog>>(IDLE_STATE);
  const [optionsState, setOptionsState] = useState<KeyedResource<InstanceNodeOptions>>(IDLE_STATE);
  const [accountsState, setAccountsState] = useState<KeyedResource<SteamAccounts>>(IDLE_STATE);

  const catalogGenRef = useRef(0);
  const optionsGenRef = useRef(0);
  const accountsGenRef = useRef(0);
  const lastSignalRef = useRef(reloadSignal);

  const loadCatalog = useCallback((targetNodeId: string) => {
    const gen = ++catalogGenRef.current;
    if (targetNodeId === '') {
      setCatalogState(IDLE_STATE);
      return;
    }
    setCatalogState((previous) =>
      previous.dataKey === targetNodeId
        ? { phase: 'loading', data: previous.data, dataKey: previous.dataKey }
        : { phase: 'loading' },
    );
    gameDeploymentsApi
      .catalog(targetNodeId)
      .then((data) => {
        if (catalogGenRef.current !== gen) {
          return;
        }
        setCatalogState({ phase: 'ready', data, dataKey: targetNodeId });
      })
      .catch((error: unknown) => {
        if (catalogGenRef.current !== gen) {
          return;
        }
        setCatalogState((previous) =>
          previous.dataKey === targetNodeId
            ? { phase: 'error', data: previous.data, dataKey: previous.dataKey, error: messageOf(error) }
            : { phase: 'error', error: messageOf(error) },
        );
      });
  }, []);

  const loadOptions = useCallback((targetNodeId: string) => {
    const gen = ++optionsGenRef.current;
    if (targetNodeId === '') {
      setOptionsState(IDLE_STATE);
      return;
    }
    setOptionsState((previous) =>
      previous.dataKey === targetNodeId
        ? { phase: 'loading', data: previous.data, dataKey: previous.dataKey }
        : { phase: 'loading' },
    );
    instancesApi
      .options(targetNodeId)
      .then((data) => {
        if (optionsGenRef.current !== gen) {
          return;
        }
        setOptionsState({ phase: 'ready', data, dataKey: targetNodeId });
      })
      .catch((error: unknown) => {
        if (optionsGenRef.current !== gen) {
          return;
        }
        setOptionsState((previous) =>
          previous.dataKey === targetNodeId
            ? { phase: 'error', data: previous.data, dataKey: previous.dataKey, error: messageOf(error) }
            : { phase: 'error', error: messageOf(error) },
        );
      });
  }, []);

  const loadAccounts = useCallback((targetNodeId: string) => {
    const gen = ++accountsGenRef.current;
    if (targetNodeId === '') {
      setAccountsState(IDLE_STATE);
      return;
    }
    setAccountsState((previous) =>
      previous.dataKey === targetNodeId
        ? { phase: 'loading', data: previous.data, dataKey: previous.dataKey }
        : { phase: 'loading' },
    );
    steamAuthApi
      .list(targetNodeId)
      .then((data) => {
        if (accountsGenRef.current !== gen) {
          return;
        }
        setAccountsState({ phase: 'ready', data, dataKey: targetNodeId });
      })
      .catch((error: unknown) => {
        if (accountsGenRef.current !== gen) {
          return;
        }
        setAccountsState((previous) =>
          previous.dataKey === targetNodeId
            ? { phase: 'error', data: previous.data, dataKey: previous.dataKey, error: messageOf(error) }
            : { phase: 'error', error: messageOf(error) },
        );
      });
  }, []);

  useEffect(() => {
    loadCatalog(nodeId);
    loadOptions(nodeId);
    loadAccounts(nodeId);
    return () => {
      catalogGenRef.current += 1;
      optionsGenRef.current += 1;
      accountsGenRef.current += 1;
    };
  }, [nodeId, loadCatalog, loadOptions, loadAccounts]);

  useEffect(() => {
    if (reloadSignal === lastSignalRef.current) {
      return;
    }
    lastSignalRef.current = reloadSignal;
    if (nodeId !== '') {
      loadCatalog(nodeId);
      loadOptions(nodeId);
    }
  }, [reloadSignal, nodeId, loadCatalog, loadOptions]);

  const reloadCatalogAndOptions = useCallback(() => {
    loadCatalog(nodeId);
    loadOptions(nodeId);
  }, [nodeId, loadCatalog, loadOptions]);

  const reloadAccounts = useCallback(() => {
    loadAccounts(nodeId);
  }, [nodeId, loadAccounts]);

  const reloadAll = useCallback(() => {
    loadCatalog(nodeId);
    loadOptions(nodeId);
    loadAccounts(nodeId);
  }, [nodeId, loadCatalog, loadOptions, loadAccounts]);

  const catalog = nodeId !== '' && catalogState.dataKey === nodeId ? catalogState.data : undefined;
  const options = nodeId !== '' && optionsState.dataKey === nodeId ? optionsState.data : undefined;
  const accounts = nodeId !== '' && accountsState.dataKey === nodeId ? accountsState.data : undefined;

  return {
    catalog,
    catalogPhase: nodeId === '' ? 'idle' : catalogState.phase,
    catalogError: nodeId === '' ? undefined : catalogState.error,
    options,
    optionsPhase: nodeId === '' ? 'idle' : optionsState.phase,
    accounts,
    accountsPhase: nodeId === '' ? 'idle' : accountsState.phase,
    accountsError: nodeId === '' ? undefined : accountsState.error,
    reloadCatalogAndOptions,
    reloadAccounts,
    reloadAll,
  };
}
