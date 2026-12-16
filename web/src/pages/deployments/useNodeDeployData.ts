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
  /** 只重读当前节点的 Steam 预检与游戏清单；目录选项不动，避免影响已打开草稿的授权代次 */
  reloadCatalog: () => void;
  reloadAccounts: () => void;
  reloadAll: () => void;
}

const IDLE_STATE = { phase: 'idle' as const };

/**
 * 节点绑定的部署预检、目录选项与 Steam 账号资源。
 * 严格按 nodeId 与请求代次隔离：未选节点时不发请求；切换节点当帧同步清空视图，
 * 迟到的旧节点响应一律丢弃，绝不冒充新节点预检或把 A 节点账号带到 B 节点。
 * `steamEnabled=false`（例如当前选择 Minecraft 部署）时不读取 Steam 预检与账号，
 * 两个部署类型不会互相触发探测；目录选项仍共用同一份节点设置。
 */
export function useNodeDeployData(
  nodeId: string,
  reloadSignal: number,
  steamEnabled = true,
): NodeDeployData {
  const [catalogState, setCatalogState] = useState<KeyedResource<SteamDeploymentCatalog>>(IDLE_STATE);
  const [optionsState, setOptionsState] = useState<KeyedResource<InstanceNodeOptions>>(IDLE_STATE);
  const [accountsState, setAccountsState] = useState<KeyedResource<SteamAccounts>>(IDLE_STATE);

  const catalogGenRef = useRef(0);
  const optionsGenRef = useRef(0);
  const accountsGenRef = useRef(0);
  const lastSignalRef = useRef(reloadSignal);
  // 供刷新入口读取最新目标：异步回调在换节点后才执行时不会去读旧节点
  const nodeIdRef = useRef(nodeId);
  nodeIdRef.current = nodeId;
  const steamEnabledRef = useRef(steamEnabled);
  steamEnabledRef.current = steamEnabled;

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
    loadOptions(nodeId);
    if (!steamEnabled) {
      catalogGenRef.current += 1;
      accountsGenRef.current += 1;
      setCatalogState(IDLE_STATE);
      setAccountsState(IDLE_STATE);
      return () => {
        catalogGenRef.current += 1;
        optionsGenRef.current += 1;
        accountsGenRef.current += 1;
      };
    }
    loadCatalog(nodeId);
    loadAccounts(nodeId);
    return () => {
      catalogGenRef.current += 1;
      optionsGenRef.current += 1;
      accountsGenRef.current += 1;
    };
  }, [nodeId, steamEnabled, loadCatalog, loadOptions, loadAccounts]);

  useEffect(() => {
    if (reloadSignal === lastSignalRef.current) {
      return;
    }
    lastSignalRef.current = reloadSignal;
    if (nodeId !== '') {
      loadOptions(nodeId);
      if (steamEnabled) {
        loadCatalog(nodeId);
      }
    }
  }, [reloadSignal, nodeId, steamEnabled, loadCatalog, loadOptions]);

  // 刷新入口一律读最新渲染的 nodeId/steamEnabled：清单更新、探测完成等异步回调可能
  // 在换节点之后才执行，若沿用旧闭包会去读旧节点，还会让当前节点正在进行的预检换代失效。
  const reloadCatalogAndOptions = useCallback(() => {
    const target = nodeIdRef.current;
    if (steamEnabledRef.current) {
      loadCatalog(target);
    }
    loadOptions(target);
  }, [loadCatalog, loadOptions]);

  // 面板级清单更新后只刷新当前节点的清单；迟到的旧节点响应仍由各资源代次丢弃
  const reloadCatalog = useCallback(() => {
    if (!steamEnabledRef.current) {
      return;
    }
    const target = nodeIdRef.current;
    if (target === '') {
      return;
    }
    loadCatalog(target);
  }, [loadCatalog]);

  const reloadAccounts = useCallback(() => {
    if (!steamEnabledRef.current) {
      return;
    }
    loadAccounts(nodeIdRef.current);
  }, [loadAccounts]);

  const reloadAll = useCallback(() => {
    const target = nodeIdRef.current;
    if (steamEnabledRef.current) {
      loadCatalog(target);
      loadAccounts(target);
    }
    loadOptions(target);
  }, [loadCatalog, loadOptions, loadAccounts]);

  const catalog = steamEnabled && nodeId !== '' && catalogState.dataKey === nodeId ? catalogState.data : undefined;
  const options = nodeId !== '' && optionsState.dataKey === nodeId ? optionsState.data : undefined;
  const accounts = steamEnabled && nodeId !== '' && accountsState.dataKey === nodeId ? accountsState.data : undefined;

  return {
    catalog,
    catalogPhase: steamEnabled && nodeId !== '' ? catalogState.phase : 'idle',
    catalogError: steamEnabled && nodeId !== '' ? catalogState.error : undefined,
    options,
    optionsPhase: nodeId === '' ? 'idle' : optionsState.phase,
    accounts,
    accountsPhase: steamEnabled && nodeId !== '' ? accountsState.phase : 'idle',
    accountsError: steamEnabled && nodeId !== '' ? accountsState.error : undefined,
    reloadCatalogAndOptions,
    reloadCatalog,
    reloadAccounts,
    reloadAll,
  };
}
