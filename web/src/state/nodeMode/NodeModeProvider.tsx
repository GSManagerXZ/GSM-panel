import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { ApiError } from '../../api/http';
import { TASKS_RELEASED_EVENT } from '../../api/tasks';
import { nodeModeApi, type PanelNodeMode, type PanelNodeModeView } from '../../api/nodeMode';
import { nodesApi, type NodeRecord } from '../../api/nodes';
import { messageOf } from '../../lib/format';
import {
  inactivePreview,
  findRegisteredNode,
  resolveEffectiveTarget,
  resolvePreviewTarget,
  targetBlockers as blockersOf,
  targetSignature,
  type EffectiveNodeTarget,
  type NodePreviewState,
} from './model';

/** 模式保存后写入的本地标记：其他标签页据此重新读取正式模式，不共享预览状态 */
const NODE_MODE_SIGNAL_KEY = 'gsm:panel-node-mode';
/** 回到本标签页时，距上次读取超过该值则重读一次 */
const STALE_AFTER_MS = 15_000;

export type ResourcePhase = 'idle' | 'loading' | 'ready' | 'error';

export interface TargetContextCheck {
  ok: boolean;
  reason?: string;
}

interface NodeModeContextValue {
  role: string;
  view: PanelNodeModeView | undefined;
  viewPhase: ResourcePhase;
  viewError: string | undefined;
  nodes: NodeRecord[];
  nodesPhase: ResourcePhase;
  nodesError: string | undefined;
  preview: NodePreviewState;
  target: EffectiveNodeTarget;
  /** 目标撤销/缺失、或模式读取失败时的阻断说明；新的提交前必须为空 */
  targetBlockers: string[];
  /** 重新读取模式与名册；节点增删、模式保存后调用 */
  refresh: () => void;
  refreshNodes: () => void;
  /** 保存正式模式；失败按 ApiError 抛出，由页面显示原因 */
  setMode: (mode: PanelNodeMode) => Promise<PanelNodeModeView>;
  /** 经正常接口刷新并验证后进入本标签页预览；仅超级管理可用 */
  enterPreview: (nodeId?: string) => Promise<NodePreviewState>;
  exitPreview: () => void;
  /**
   * 生成当前模式/目标上下文指纹；提交前传入 verifyTargetContext 比较。
   * 只用于新的提交，不用于已受理或回执不明的恢复查询。
   */
  contextSignature: () => string;
  /** 提交前经正常接口刷新并比较上下文；不相等时返回原因，调用方不得提交 */
  verifyTargetContext: (expectedSignature: string) => Promise<TargetContextCheck>;
}

const NodeModeContext = createContext<NodeModeContextValue | null>(null);

function writeModeSignal(): void {
  try {
    window.localStorage.setItem(
      NODE_MODE_SIGNAL_KEY,
      JSON.stringify({ at: Date.now(), nonce: Math.random().toString(36).slice(2) }),
    );
  } catch {
    // 隐私模式或禁用存储时不影响正式模式；其他标签页仍会在切回时重读
  }
}

function previewFromResolution(resolved: ReturnType<typeof resolvePreviewTarget>): NodePreviewState {
  if (!resolved.active) {
    return resolved.reason === undefined
      ? inactivePreview()
      : { active: false, reason: resolved.reason };
  }
  return {
    active: true,
    nodeId: resolved.nodeId,
    ...(resolved.source === undefined ? {} : { source: resolved.source }),
  };
}

function isForbidden(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403;
}

/**
 * 节点模式共享上下文：正式模式、节点名册与本标签页临时预览。
 * 只有超级管理会发请求；预览只存在内存中，刷新、关闭、登出或失去权限即消失。
 * 模式变更会通过本地标记通知其他标签页重读，但绝不会把预览带到其他标签页。
 *
 * 竞态约束：
 * - enter/exit 用独立世代隔离，迟到的 enter 结果不得重新打开或覆盖预览；
 * - 保存模式会使在飞的旧读取失效，避免旧 GET 覆盖新模式；
 * - 读取模式 403 时退出预览并暂停新的隐式目标提交；401 仍由 requestJson 的会话事件统一处理。
 */
export function NodeModeProvider({ role, children }: { role: string; children: ReactNode }) {
  const isAdmin = role === 'admin';
  const [view, setView] = useState<PanelNodeModeView | undefined>(undefined);
  const [viewPhase, setViewPhase] = useState<ResourcePhase>('idle');
  const [viewError, setViewError] = useState<string | undefined>(undefined);
  const [nodes, setNodes] = useState<NodeRecord[]>([]);
  const [nodesPhase, setNodesPhase] = useState<ResourcePhase>('idle');
  const [nodesError, setNodesError] = useState<string | undefined>(undefined);
  const [preview, setPreview] = useState<NodePreviewState>(inactivePreview);
  const viewGeneration = useRef(0);
  const nodesGeneration = useRef(0);
  const previewGeneration = useRef(0);
  const modeRequestToken = useRef(0);
  const lastLoadedAt = useRef(0);
  const previewRef = useRef(preview);
  previewRef.current = preview;

  const applyPreview = useCallback((next: NodePreviewState) => {
    previewRef.current = next;
    setPreview(next);
  }, []);

  /** 退出/作废预览：递增世代让在飞的 enter 结果失效，迟到的 Promise 不再写回 */
  const invalidatePreview = useCallback(
    (reason?: string) => {
      previewGeneration.current += 1;
      applyPreview(reason === undefined ? inactivePreview() : { active: false, reason });
    },
    [applyPreview],
  );

  const applyView = useCallback((next: PanelNodeModeView) => {
    viewGeneration.current += 1;
    setView(next);
    setViewPhase('ready');
    setViewError(undefined);
    lastLoadedAt.current = Date.now();
  }, []);

  const applyNodes = useCallback((list: NodeRecord[]) => {
    nodesGeneration.current += 1;
    setNodes(list);
    setNodesPhase('ready');
    setNodesError(undefined);
    lastLoadedAt.current = Date.now();
  }, []);

  const failView = useCallback(
    (error: unknown) => {
      setViewPhase('error');
      setViewError(messageOf(error));
      if (isForbidden(error)) {
        invalidatePreview('当前账号已无权读取节点模式，临时预览已退出；新的提交已暂停。');
      }
    },
    [invalidatePreview],
  );

  const loadView = useCallback(() => {
    const current = ++viewGeneration.current;
    setViewPhase((phase) => (phase === 'ready' ? phase : 'loading'));
    nodeModeApi
      .get()
      .then((next) => {
        if (viewGeneration.current !== current) {
          return;
        }
        setView(next);
        setViewPhase('ready');
        setViewError(undefined);
        lastLoadedAt.current = Date.now();
      })
      .catch((error: unknown) => {
        if (viewGeneration.current !== current) {
          return;
        }
        failView(error);
      });
  }, [failView]);

  const loadNodes = useCallback(() => {
    const current = ++nodesGeneration.current;
    setNodesPhase((phase) => (phase === 'ready' ? phase : 'loading'));
    nodesApi
      .list()
      .then((list) => {
        if (nodesGeneration.current !== current) {
          return;
        }
        setNodes(list.nodes);
        setNodesPhase('ready');
        setNodesError(undefined);
        lastLoadedAt.current = Date.now();
      })
      .catch((error: unknown) => {
        if (nodesGeneration.current !== current) {
          return;
        }
        setNodesPhase('error');
        setNodesError(messageOf(error));
      });
  }, []);

  const load = useCallback(() => {
    if (!isAdmin) {
      return;
    }
    loadView();
    loadNodes();
  }, [isAdmin, loadNodes, loadView]);

  useEffect(() => {
    if (!isAdmin) {
      viewGeneration.current += 1;
      nodesGeneration.current += 1;
      previewGeneration.current += 1;
      modeRequestToken.current += 1;
      setView(undefined);
      setNodes([]);
      setViewPhase('idle');
      setNodesPhase('idle');
      setViewError(undefined);
      setNodesError(undefined);
      applyPreview(inactivePreview());
      return;
    }
    load();
    return () => {
      viewGeneration.current += 1;
      nodesGeneration.current += 1;
      previewGeneration.current += 1;
      modeRequestToken.current += 1;
    };
  }, [isAdmin, load, applyPreview]);

  // 只在超级管理、且本标签页可见时重新读取；不受其他标签页预览影响
  useEffect(() => {
    if (!isAdmin || typeof window === 'undefined') {
      return;
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === NODE_MODE_SIGNAL_KEY) {
        load();
      }
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastLoadedAt.current > STALE_AFTER_MS) {
        load();
      }
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener(TASKS_RELEASED_EVENT, load);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(TASKS_RELEASED_EVENT, load);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [isAdmin, load]);

  const refresh = useCallback(() => load(), [load]);
  const refreshNodes = useCallback(() => {
    if (!isAdmin) {
      return;
    }
    loadNodes();
  }, [isAdmin, loadNodes]);

  const setMode = useCallback(
    async (mode: PanelNodeMode) => {
      const token = ++modeRequestToken.current;
      // 先作废在飞的旧读取，再提交；成功后再次作废，避免 PUT 期间启动的 GET 用旧值覆盖
      viewGeneration.current += 1;
      const saved = await nodeModeApi.set(mode);
      if (modeRequestToken.current !== token) {
        return saved;
      }
      applyView(saved);
      writeModeSignal();
      return saved;
    },
    [applyView],
  );

  const enterPreview = useCallback(
    async (nodeId?: string) => {
      if (!isAdmin) {
        return { active: false, reason: '只有超级管理员可以使用临时预览。' } satisfies NodePreviewState;
      }
      const generation = ++previewGeneration.current;
      const viewGen = viewGeneration.current;
      const nodesGen = nodesGeneration.current;
      try {
        const [nextView, roster] = await Promise.all([nodeModeApi.get(), nodesApi.list()]);
        // 等待期间用户可能已退出或再次进入：迟到的结果不得写回
        if (previewGeneration.current !== generation) {
          return previewRef.current;
        }
        // 读取期间模式保存或名册刷新更新：放弃旧结果，不覆盖较新的正式状态
        if (viewGeneration.current !== viewGen || nodesGeneration.current !== nodesGen) {
          return {
            active: false,
            reason: '节点模式或节点名册在读取期间已更新；已停止进入预览，请重试。',
          } satisfies NodePreviewState;
        }
        applyView(nextView);
        applyNodes(roster.nodes);
        const resolved = resolvePreviewTarget(nextView, roster.nodes, nodeId);
        const next = previewFromResolution(resolved);
        if (previewGeneration.current !== generation) {
          return previewRef.current;
        }
        applyPreview(next);
        return resolved.reason === undefined ? next : { ...next, reason: resolved.reason };
      } catch (error: unknown) {
        if (previewGeneration.current !== generation) {
          return previewRef.current;
        }
        if (viewGeneration.current !== viewGen || nodesGeneration.current !== nodesGen) {
          return {
            active: false,
            reason: `节点模式或节点名册在读取期间已更新；已停止进入预览。读取失败原因：${messageOf(error)}。`,
          } satisfies NodePreviewState;
        }
        const reason = `读取节点模式或节点名册失败：${messageOf(error)}；已停止进入预览。`;
        applyPreview({ active: false, reason });
        if (isForbidden(error)) {
          setViewPhase('error');
          setViewError(messageOf(error));
        }
        return { active: false, reason } satisfies NodePreviewState;
      }
    },
    [applyNodes, applyPreview, applyView, isAdmin],
  );

  const exitPreview = useCallback(() => {
    invalidatePreview();
  }, [invalidatePreview]);

  const target = useMemo(() => resolveEffectiveTarget(view, nodes, preview), [view, nodes, preview]);

  const contextSignature = useCallback(
    () => targetSignature(view, previewRef.current, target),
    [target, view],
  );

  const verifyTargetContext = useCallback(
    async (expectedSignature: string): Promise<TargetContextCheck> => {
      const viewGen = viewGeneration.current;
      const nodesGen = nodesGeneration.current;
      const previewGen = previewGeneration.current;
      const previewAtStart = previewRef.current;
      const previewChanged = () =>
        previewGeneration.current !== previewGen ||
        previewRef.current.active !== previewAtStart.active ||
        previewRef.current.nodeId !== previewAtStart.nodeId;
      try {
        const [nextView, roster] = await Promise.all([nodeModeApi.get(), nodesApi.list()]);
        if (previewChanged()) {
          return {
            ok: false,
            reason: '临时预览状态在核对期间已变化；本次没有提交，请重新确认目标后再试。',
          };
        }
        if (viewGeneration.current !== viewGen || nodesGeneration.current !== nodesGen) {
          return {
            ok: false,
            reason: '节点模式或节点名册在核对期间已更新；本次没有提交，请刷新确认后再试。',
          };
        }
        applyView(nextView);
        applyNodes(roster.nodes);
        // 明确目标撤销：保留预览与已提交回执，但停止提交且请手动切换目标
        if (
          previewAtStart.active &&
          (previewAtStart.nodeId ?? '').trim() !== '' &&
          findRegisteredNode(roster.nodes, previewAtStart.nodeId) === undefined
        ) {
          applyPreview({
            ...previewAtStart,
            reason: '临时预览的目标节点已不在登记名册中；已停止提交，且请手动切换目标。',
          });
          return {
            ok: false,
            reason: '临时预览的目标节点已不在登记名册中；本次没有提交，也请手动切换目标。',
          };
        }
        const nextTarget = resolveEffectiveTarget(nextView, roster.nodes, previewRef.current);
        if (nextTarget.missing) {
          return {
            ok: false,
            reason: `目标节点 ${
              (nextTarget.nodeId ?? '').trim() || '（未返回编号）'
            } 不在当前登记名册中；本次没有提交，也请手动切换目标。`,
          };
        }
        const nextSignature = targetSignature(nextView, previewRef.current, nextTarget);
        if (nextSignature !== expectedSignature) {
          return {
            ok: false,
            reason:
              '节点模式或目标在提交前已变化（可能由其他标签页、设备或管理员操作引起）。本页没有提交任何内容；请复核目标与草稿后重新提交。',
          };
        }
        return { ok: true };
      } catch (error: unknown) {
        if (previewChanged()) {
          return {
            ok: false,
            reason: '临时预览状态在核对期间已变化；本次没有提交，请重新确认目标后再试。',
          };
        }
        if (viewGeneration.current !== viewGen || nodesGeneration.current !== nodesGen) {
          return {
            ok: false,
            reason: '节点模式或节点名册在核对期间已更新；本次没有提交，请刷新确认后再试。',
          };
        }
        if (isForbidden(error)) {
          invalidatePreview('当前账号已无权读取节点模式，临时预览已退出；新的提交已暂停。');
        }
        failView(error);
        return {
          ok: false,
          reason: `提交前核对节点模式失败：${messageOf(error)}。本页没有提交任何内容；请刷新确认模式后重试。`,
        };
      }
    },
    [applyNodes, applyPreview, applyView, failView, invalidatePreview],
  );

  // 控制台入口仅在本提供者挂载期间存在；卸载（退出登录、刷新、角色变化）即移除
  useEffect(() => {
    if (typeof window === 'undefined' || !isAdmin) {
      return;
    }
    const api = {
      enter: enterPreview,
      exit: exitPreview,
      status: () => previewRef.current,
    };
    window.gsmNodePreview = api;
    return () => {
      if (window.gsmNodePreview === api) {
        delete window.gsmNodePreview;
      }
    };
  }, [isAdmin, enterPreview, exitPreview]);

  // 目标撤销/缺失、模式读取失败时保留上次成功结果与已提交回执，只暂停新的隐式目标提交
  const targetBlockers = useMemo(() => {
    const blockers = blockersOf(target);
    if (target.source !== undefined && (viewPhase === 'error' || nodesPhase === 'error')) {
      const reason = viewPhase === 'error' ? viewError : nodesError;
      blockers.push(
        `节点模式或节点名册最近一次读取失败${reason === undefined ? '' : `：${reason}`}。已提交的任务回执仍按原编号保留；仅暂停依赖该目标的新提交，请刷新确认后再试。`,
      );
    }
    return blockers;
  }, [nodesError, nodesPhase, target, viewError, viewPhase]);

  const value = useMemo<NodeModeContextValue>(
    () => ({
      role,
      view,
      viewPhase,
      viewError,
      nodes,
      nodesPhase,
      nodesError,
      preview,
      target,
      targetBlockers,
      refresh,
      refreshNodes,
      setMode,
      enterPreview,
      exitPreview,
      contextSignature,
      verifyTargetContext,
    }),
    [
      role,
      view,
      viewPhase,
      viewError,
      nodes,
      nodesPhase,
      nodesError,
      preview,
      target,
      targetBlockers,
      refresh,
      refreshNodes,
      setMode,
      enterPreview,
      exitPreview,
      contextSignature,
      verifyTargetContext,
    ],
  );

  return <NodeModeContext.Provider value={value}>{children}</NodeModeContext.Provider>;
}

export function useNodeMode(): NodeModeContextValue {
  const context = useContext(NodeModeContext);
  if (context === null) {
    throw new Error('useNodeMode 必须在 NodeModeProvider 内使用');
  }
  return context;
}
