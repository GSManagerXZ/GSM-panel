import { useCallback, useEffect, useRef, useState } from 'react';
import { gameDeploymentsApi, type SteamDeploymentCatalog } from '../../api/gameDeployments';
import { instancesApi, type InstanceNodeOptions } from '../../api/instances';
import { steamAuthApi, type SteamAccounts } from '../../api/steamAuth';
import { messageOf } from '../../lib/format';
import { effectiveSteamNativeRuntime } from './model';

export type NodeResourcePhase = 'idle' | 'loading' | 'ready' | 'error';
export type ExplicitSteamRuntime = 'native';

export interface NativeConfirmResult {
  ok: boolean;
  /** 节点或模式已变化，迟到的复查结果被丢弃 */
  stale?: boolean;
  catalog?: SteamDeploymentCatalog;
  error?: string;
}

interface KeyedResource<T> {
  phase: NodeResourcePhase;
  data?: T;
  dataKey?: string;
  error?: string;
  runtime?: ExplicitSteamRuntime;
}

function catalogDataKey(nodeId: string, runtime: ExplicitSteamRuntime | undefined): string {
  return `${nodeId}|${runtime ?? ''}`;
}

export interface NodeDeployData {
  catalog: SteamDeploymentCatalog | undefined;
  catalogPhase: NodeResourcePhase;
  catalogError: string | undefined;
  /** 生效的 Linux 原生模式：节点预检直接返回 native，或本次已确认原生回落；其余省略 */
  runtime: ExplicitSteamRuntime | undefined;
  /** true 表示本次经确认切到原生；节点自身仅提供原生时为 false，不提供恢复默认入口 */
  runtimeConfirmed: boolean;
  /** 确认风险并对当前节点重新执行 runtime=native 预检；换节点/模式后的迟到结果会被丢弃 */
  confirmNative: () => Promise<NativeConfirmResult>;
  /** 显式退出原生确认并重新执行默认预检；普通重新检测不会调用此入口 */
  resetNative: () => void;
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
  scopeKey = '',
): NodeDeployData {
  const [catalogState, setCatalogState] = useState<KeyedResource<SteamDeploymentCatalog>>(IDLE_STATE);
  const [optionsState, setOptionsState] = useState<KeyedResource<InstanceNodeOptions>>(IDLE_STATE);
  const [accountsState, setAccountsState] = useState<KeyedResource<SteamAccounts>>(IDLE_STATE);
  const [nativeRuntime, setNativeRuntime] = useState<{
    scopeKey: string;
    nodeId: string;
    runtime: ExplicitSteamRuntime;
  } | null>(null);

  const catalogGenRef = useRef(0);
  const optionsGenRef = useRef(0);
  const accountsGenRef = useRef(0);
  const lastSignalRef = useRef(reloadSignal);
  const nativeRuntimeRef = useRef<{
    scopeKey: string;
    nodeId: string;
    runtime: ExplicitSteamRuntime;
  } | null>(null);
  // 供刷新入口读取最新目标：异步回调在换节点后才执行时不会去读旧节点
  const nodeIdRef = useRef(nodeId);
  nodeIdRef.current = nodeId;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const steamEnabledRef = useRef(steamEnabled);
  steamEnabledRef.current = steamEnabled;

  const runtimeFor = useCallback((targetNodeId: string): ExplicitSteamRuntime | undefined => {
    const saved = nativeRuntimeRef.current;
    if (saved === null || saved.nodeId !== targetNodeId || saved.scopeKey !== scopeKeyRef.current) {
      return undefined;
    }
    return saved.runtime;
  }, []);

  const loadCatalog = useCallback((targetNodeId: string, runtime?: ExplicitSteamRuntime) => {
    const gen = ++catalogGenRef.current;
    if (targetNodeId === '') {
      setCatalogState(IDLE_STATE);
      return;
    }
    const key = catalogDataKey(targetNodeId, runtime);
    setCatalogState((previous) =>
      previous.dataKey === key
        ? { phase: 'loading', data: previous.data, dataKey: previous.dataKey, runtime }
        : { phase: 'loading', dataKey: key, runtime },
    );
    gameDeploymentsApi
      .catalog(targetNodeId, runtime === 'native' ? { runtime } : {})
      .then((data) => {
        if (catalogGenRef.current !== gen) {
          return;
        }
        setCatalogState({ phase: 'ready', data, dataKey: key, runtime });
      })
      .catch((error: unknown) => {
        if (catalogGenRef.current !== gen) {
          return;
        }
        setCatalogState((previous) =>
          previous.dataKey === key
            ? {
                phase: 'error',
                data: previous.data,
                dataKey: previous.dataKey,
                runtime,
                error: messageOf(error),
              }
            : { phase: 'error', dataKey: key, runtime, error: messageOf(error) },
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
    // 换节点、换共享模式/目标语境或退出 Steam：清掉上次原生确认，运行新的一轮预检
    nativeRuntimeRef.current = null;
    setNativeRuntime(null);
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
    loadCatalog(nodeId, undefined);
    loadAccounts(nodeId);
    return () => {
      catalogGenRef.current += 1;
      optionsGenRef.current += 1;
      accountsGenRef.current += 1;
    };
  }, [nodeId, scopeKey, steamEnabled, loadCatalog, loadOptions, loadAccounts]);

  useEffect(() => {
    if (reloadSignal === lastSignalRef.current) {
      return;
    }
    lastSignalRef.current = reloadSignal;
    if (nodeId !== '') {
      loadOptions(nodeId);
      if (steamEnabled) {
        loadCatalog(nodeId, runtimeFor(nodeId));
      }
    }
  }, [reloadSignal, nodeId, steamEnabled, loadCatalog, loadOptions, runtimeFor]);

  // 刷新入口一律读最新渲染的 nodeId/steamEnabled：清单更新、探测完成等异步回调可能
  // 在换节点之后才执行，若沿用旧闭包会去读旧节点，还会让当前节点正在进行的预检换代失效。
  const reloadCatalogAndOptions = useCallback(() => {
    const target = nodeIdRef.current;
    if (steamEnabledRef.current) {
      loadCatalog(target, runtimeFor(target));
    }
    loadOptions(target);
  }, [loadCatalog, loadOptions, runtimeFor]);

  // 面板级清单更新后只刷新当前节点的清单；迟到的旧节点响应仍由各资源代次丢弃
  const reloadCatalog = useCallback(() => {
    if (!steamEnabledRef.current) {
      return;
    }
    const target = nodeIdRef.current;
    if (target === '') {
      return;
    }
    loadCatalog(target, runtimeFor(target));
  }, [loadCatalog, runtimeFor]);

  const reloadAccounts = useCallback(() => {
    if (!steamEnabledRef.current) {
      return;
    }
    loadAccounts(nodeIdRef.current);
  }, [loadAccounts]);

  const reloadAll = useCallback(() => {
    const target = nodeIdRef.current;
    if (steamEnabledRef.current) {
      loadCatalog(target, runtimeFor(target));
      loadAccounts(target);
    }
    loadOptions(target);
  }, [loadCatalog, loadOptions, loadAccounts, runtimeFor]);

  const confirmNative = useCallback(async (): Promise<NativeConfirmResult> => {
    const target = nodeIdRef.current;
    const scope = scopeKeyRef.current;
    if (target === '' || !steamEnabledRef.current) {
      return { ok: false, error: '当前没有可复查的目标节点。' };
    }
    const gen = ++catalogGenRef.current;
    try {
      const data = await gameDeploymentsApi.catalog(target, { runtime: 'native' });
      const stillCurrent =
        catalogGenRef.current === gen &&
        nodeIdRef.current === target &&
        scopeKeyRef.current === scope &&
        steamEnabledRef.current;
      if (!stillCurrent) {
        return { ok: false, stale: true, error: '节点或模式已变化，本次原生复查结果已丢弃。' };
      }
      if ((data.nodeId ?? '') !== '' && data.nodeId !== target) {
        return { ok: false, error: '节点返回的预检结果不属于当前节点，已丢弃。' };
      }
      if (data.runtime !== 'native' || (data.platform ?? '').trim().toLowerCase() !== 'linux') {
        setCatalogState((previous) =>
          previous.phase === 'loading'
            ? previous.data !== undefined
              ? {
                  phase: 'ready',
                  data: previous.data,
                  dataKey: previous.dataKey,
                  runtime: previous.runtime,
                }
              : IDLE_STATE
            : previous,
        );
        return { ok: false, error: '节点未确认 Linux 原生运行方式，本次未切换运行方式。' };
      }
      const saved = { scopeKey: scope, nodeId: target, runtime: 'native' as const };
      nativeRuntimeRef.current = saved;
      setNativeRuntime(saved);
      setCatalogState({
        phase: 'ready',
        data,
        dataKey: catalogDataKey(target, 'native'),
        runtime: 'native',
      });
      return { ok: true, catalog: data };
    } catch (error: unknown) {
      const stillCurrent =
        catalogGenRef.current === gen &&
        nodeIdRef.current === target &&
        scopeKeyRef.current === scope &&
        steamEnabledRef.current;
      if (!stillCurrent) {
        return { ok: false, stale: true, error: '节点或模式已变化，本次原生复查结果已丢弃。' };
      }
      setCatalogState((previous) =>
        previous.phase === 'loading'
          ? previous.data !== undefined
            ? {
                phase: 'ready',
                data: previous.data,
                dataKey: previous.dataKey,
                runtime: previous.runtime,
              }
            : IDLE_STATE
          : previous,
      );
      return { ok: false, error: messageOf(error) };
    }
  }, []);

  const resetNative = useCallback(() => {
    if (nativeRuntimeRef.current === null) {
      return;
    }
    nativeRuntimeRef.current = null;
    setNativeRuntime(null);
    const target = nodeIdRef.current;
    if (target !== '' && steamEnabledRef.current) {
      loadCatalog(target, undefined);
    }
  }, [loadCatalog]);

  const confirmedRuntime =
    steamEnabled &&
    nodeId !== '' &&
    nativeRuntime !== null &&
    nativeRuntime.scopeKey === scopeKey &&
    nativeRuntime.nodeId === nodeId
      ? nativeRuntime.runtime
      : undefined;
  const expectedCatalogKey = catalogDataKey(nodeId, confirmedRuntime);
  const catalogMatches = catalogState.dataKey === expectedCatalogKey;
  const catalog =
    steamEnabled && nodeId !== '' && catalogMatches ? catalogState.data : undefined;
  // 容器节点没有 Docker 时可由节点直接返回 runtime=native；仍只对 Linux 视作原生模式
  const runtime = effectiveSteamNativeRuntime(catalog, confirmedRuntime === 'native');
  const runtimeConfirmed = confirmedRuntime === 'native';
  const options = nodeId !== '' && optionsState.dataKey === nodeId ? optionsState.data : undefined;
  const accounts = steamEnabled && nodeId !== '' && accountsState.dataKey === nodeId ? accountsState.data : undefined;

  return {
    catalog,
    catalogPhase:
      steamEnabled && nodeId !== ''
        ? catalogMatches
          ? catalogState.phase
          : 'loading'
        : 'idle',
    catalogError: steamEnabled && nodeId !== '' && catalogMatches ? catalogState.error : undefined,
    runtime,
    runtimeConfirmed,
    confirmNative,
    resetNative,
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
