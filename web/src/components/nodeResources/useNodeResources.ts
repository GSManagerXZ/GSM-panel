import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../../api/http';
import { nodeResourcesApi, type NodeResourceHistory, type NodeResourceView } from '../../api/nodeResources';
import { messageOf } from '../../lib/format';
import {
  HISTORY_REFRESH_MS,
  historyRefreshDelay,
  livePollDelay,
  liveRetryDelay,
  readNodeResourceHistory,
  readNodeResourceView,
  shouldApplyResourceResponse,
} from './model';

export type NodeResourcePhase = 'idle' | 'loading' | 'ready' | 'error';

interface UseNodeResourcesOptions {
  /** 只有超级管理的单节点/所选节点详情才允许为 true；false 时不发任何请求 */
  enabled: boolean;
  nodeId?: string;
}

export interface UseNodeResourcesResult {
  live: NodeResourceView | undefined;
  livePhase: NodeResourcePhase;
  liveError: string | undefined;
  history: NodeResourceHistory | undefined;
  historyPhase: NodeResourcePhase;
  historyError: string | undefined;
  /** 403/401 后停止自动轮询并清空宿主指标；手动刷新才重新尝试 */
  forbidden: boolean;
  /** 最近一次成功实时快照的浏览器接收时间，仅用于页面提示 */
  updatedAt: number | undefined;
  refresh: () => void;
}

/**
 * 节点资源轮询：
 * - 实时约 5s、历史初读后每分钟；页面隐藏、离开、切节点或失权立即停表并中止在飞请求；
 * - 单飞，迟到响应经代次/节点/可见性三重闸门丢弃；
 * - 403/401/404 停止自动轮询并清空宿主指标；5xx 保留旧数据并按退避重试。
 */
export function useNodeResources({
  enabled,
  nodeId,
}: UseNodeResourcesOptions): UseNodeResourcesResult {
  const [live, setLive] = useState<NodeResourceView | undefined>(undefined);
  const [livePhase, setLivePhase] = useState<NodeResourcePhase>('idle');
  const [liveError, setLiveError] = useState<string | undefined>(undefined);
  const [history, setHistory] = useState<NodeResourceHistory | undefined>(undefined);
  const [historyPhase, setHistoryPhase] = useState<NodeResourcePhase>('idle');
  const [historyError, setHistoryError] = useState<string | undefined>(undefined);
  const [forbidden, setForbidden] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<number | undefined>(undefined);
  const [dataNodeId, setDataNodeId] = useState<string | undefined>(undefined);
  const [visible, setVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  );
  const [refreshToken, setRefreshToken] = useState(0);

  const generation = useRef(0);
  const lastNodeId = useRef<string | undefined>(undefined);
  const blocked = useRef(false);
  const visibleRef = useRef(visible);
  const nodeIdRef = useRef(nodeId);
  visibleRef.current = visible;
  nodeIdRef.current = nodeId;

  useEffect(() => {
    if (typeof document === 'undefined') {
      return;
    }
    const onChange = () => {
      setVisible(document.visibilityState !== 'hidden');
    };
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);

  useEffect(() => {
    const currentGeneration = ++generation.current;
    const currentNodeId = nodeId ?? '';
    const enabledNow = enabled && currentNodeId !== '';

    if (!enabledNow) {
      lastNodeId.current = undefined;
      blocked.current = false;
      setDataNodeId(undefined);
      setLive(undefined);
      setHistory(undefined);
      setLiveError(undefined);
      setHistoryError(undefined);
      setLivePhase('idle');
      setHistoryPhase('idle');
      setForbidden(false);
      setUpdatedAt(undefined);
      return;
    }

    const nodeChanged = lastNodeId.current !== currentNodeId;
    lastNodeId.current = currentNodeId;
    if (nodeChanged) {
      blocked.current = false;
      setDataNodeId(undefined);
      setLive(undefined);
      setHistory(undefined);
      setLiveError(undefined);
      setHistoryError(undefined);
      setLivePhase('loading');
      setHistoryPhase('loading');
      setForbidden(false);
      setUpdatedAt(undefined);
    } else {
      setLivePhase((phase) => (phase === 'ready' ? phase : 'loading'));
      setHistoryPhase((phase) => (phase === 'ready' ? phase : 'loading'));
    }

    if (!visible || blocked.current) {
      return;
    }

    let cancelled = false;
    let liveTimer: ReturnType<typeof setTimeout> | null = null;
    let historyTimer: ReturnType<typeof setTimeout> | null = null;
    let liveController: AbortController | null = null;
    let historyController: AbortController | null = null;
    let liveInFlight = false;
    let historyInFlight = false;
    let liveFailures = 0;
    let historyFailures = 0;

    const clearLiveTimer = () => {
      if (liveTimer !== null) {
        clearTimeout(liveTimer);
        liveTimer = null;
      }
    };
    const clearHistoryTimer = () => {
      if (historyTimer !== null) {
        clearTimeout(historyTimer);
        historyTimer = null;
      }
    };

    const isCurrent = () => {
      // 直接读浏览器可见性，不等 React 把 visibilitychange 的回执渲染进 state；
      // 否则标签页刚隐藏时到达的旧响应仍可能通过闸门。
      const documentVisible =
        typeof document === 'undefined' || document.visibilityState !== 'hidden';
      return (
        documentVisible &&
        !blocked.current &&
        shouldApplyResourceResponse({
          requestGeneration: currentGeneration,
          currentGeneration: generation.current,
          requestNodeId: currentNodeId,
          currentNodeId: nodeIdRef.current ?? '',
          visible: visibleRef.current && documentVisible,
        })
      );
    };

    const abortInFlight = () => {
      liveController?.abort();
      historyController?.abort();
    };

    const stopForAuth = () => {
      blocked.current = true;
      clearLiveTimer();
      clearHistoryTimer();
      abortInFlight();
      setDataNodeId(undefined);
      setLive(undefined);
      setHistory(undefined);
      setLiveError(undefined);
      setHistoryError(undefined);
      setLivePhase('error');
      setHistoryPhase('error');
      setForbidden(true);
      setUpdatedAt(undefined);
    };

    const stopForMissingNode = () => {
      blocked.current = true;
      clearLiveTimer();
      clearHistoryTimer();
      abortInFlight();
      setDataNodeId(undefined);
      setLive(undefined);
      setHistory(undefined);
      setLiveError('节点不在当前登记名册中，已停止读取宿主指标；请返回节点管理核对。');
      setHistoryError(undefined);
      setLivePhase('error');
      setHistoryPhase('error');
      setForbidden(false);
      setUpdatedAt(undefined);
    };

    const scheduleLive = (delay: number | null) => {
      if (delay === null || cancelled || blocked.current || !isCurrent()) {
        return;
      }
      clearLiveTimer();
      liveTimer = setTimeout(() => {
        void loadLive();
      }, delay);
    };

    const scheduleHistory = (delay: number) => {
      if (cancelled || blocked.current || !isCurrent()) {
        return;
      }
      clearHistoryTimer();
      historyTimer = setTimeout(() => {
        void loadHistory();
      }, delay);
    };

    const loadLive = async () => {
      if (cancelled || liveInFlight || blocked.current || !isCurrent()) {
        return;
      }
      liveInFlight = true;
      const controller = new AbortController();
      liveController = controller;
      let nextDelay: number | null = liveRetryDelay(liveFailures);
      try {
        const raw = await nodeResourcesApi.get(currentNodeId, controller.signal);
        if (cancelled || controller.signal.aborted || !isCurrent()) {
          return;
        }
        const parsed = readNodeResourceView(raw);
        if (parsed === null) {
          throw new Error('节点资源接口返回的内容无法识别');
        }
        setLive(parsed);
        setDataNodeId(currentNodeId);
        setLiveError(undefined);
        setLivePhase('ready');
        setUpdatedAt(Date.now());
        setForbidden(false);
        liveFailures = 0;
        nextDelay = livePollDelay(parsed.state);
      } catch (error: unknown) {
        if (cancelled || controller.signal.aborted || !isCurrent()) {
          return;
        }
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          stopForAuth();
          nextDelay = null;
        } else if (error instanceof ApiError && error.status === 404) {
          stopForMissingNode();
          nextDelay = null;
        } else {
          liveFailures += 1;
          setLiveError(messageOf(error));
          setLivePhase('error');
          nextDelay = liveRetryDelay(liveFailures);
        }
      } finally {
        liveInFlight = false;
        if (liveController === controller) {
          liveController = null;
        }
        if (!cancelled && !blocked.current && isCurrent()) {
          scheduleLive(nextDelay);
        }
      }
    };

    const loadHistory = async () => {
      if (cancelled || historyInFlight || blocked.current || !isCurrent()) {
        return;
      }
      historyInFlight = true;
      const controller = new AbortController();
      historyController = controller;
      let nextDelay: number | null = historyRefreshDelay(historyFailures);
      try {
        const raw = await nodeResourcesApi.history(currentNodeId, controller.signal);
        if (cancelled || controller.signal.aborted || !isCurrent()) {
          return;
        }
        const parsed = readNodeResourceHistory(raw);
        if (parsed === null) {
          throw new Error('节点历史资源接口返回的内容无法识别');
        }
        setHistory(parsed);
        setDataNodeId(currentNodeId);
        setHistoryError(undefined);
        setHistoryPhase('ready');
        historyFailures = 0;
        nextDelay = HISTORY_REFRESH_MS;
      } catch (error: unknown) {
        if (cancelled || controller.signal.aborted || !isCurrent()) {
          return;
        }
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          stopForAuth();
          nextDelay = null;
        } else if (error instanceof ApiError && error.status === 404) {
          stopForMissingNode();
          nextDelay = null;
        } else {
          historyFailures += 1;
          setHistoryError(messageOf(error));
          setHistoryPhase('error');
          nextDelay = historyRefreshDelay(historyFailures);
        }
      } finally {
        historyInFlight = false;
        if (historyController === controller) {
          historyController = null;
        }
        if (!cancelled && !blocked.current && isCurrent() && nextDelay !== null) {
          scheduleHistory(nextDelay);
        }
      }
    };

    void loadLive();
    void loadHistory();

    return () => {
      cancelled = true;
      generation.current += 1;
      clearLiveTimer();
      clearHistoryTimer();
      liveController?.abort();
      historyController?.abort();
    };
  }, [enabled, nodeId, refreshToken, visible]);

  const refresh = useCallback(() => {
    blocked.current = false;
    setForbidden(false);
    setRefreshToken((value) => value + 1);
  }, []);

  // 切换 nodeId 时在状态重置 effect 之前先按数据归属过滤，首帧不得把上一节点指标当成新节点。
  const sameNode = dataNodeId !== undefined && nodeId !== undefined && dataNodeId === nodeId;
  const switchingNode = dataNodeId !== undefined && !sameNode;
  return {
    live: sameNode ? live : undefined,
    livePhase: switchingNode ? 'loading' : livePhase,
    liveError: switchingNode ? undefined : liveError,
    history: sameNode ? history : undefined,
    historyPhase: switchingNode ? 'loading' : historyPhase,
    historyError: switchingNode ? undefined : historyError,
    forbidden: switchingNode ? false : forbidden,
    updatedAt: switchingNode ? undefined : updatedAt,
    refresh,
  };
}
