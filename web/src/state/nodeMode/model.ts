/**
 * 节点模式与临时预览的纯逻辑：目标解析、预览进入校验、模式切换前置条件与向导步骤映射。
 * 不依赖 React、不发请求，便于 `node --test` 直接覆盖。
 *
 * 关键约束：预览只在本标签页生效；默认只信任安装器核实的本机节点 ID，不按名称、地址、
 * 在线情况或列表位置猜目标；目标被撤销时保留原编号并暂停提交，切换目标需手动操作。
 */
import type { PanelNodeMode, PanelNodeModeView } from '../../api/nodeMode';
import type { NodeRecord } from '../../api/nodes';

/** 预览目标来源：本机记录或显式指定；未进入预览时缺省 */
export type PreviewTargetSource = 'local' | 'explicit';

export interface NodePreviewState {
  active: boolean;
  /** 预览目标 ID；进入失败或目标被撤销时仍保留，用于说明，不自动替换 */
  nodeId?: string;
  source?: PreviewTargetSource;
  /** 未能进入预览的原因；成功时缺省 */
  reason?: string;
}

export function inactivePreview(): NodePreviewState {
  return { active: false };
}

export type NodeTargetSource = 'preview' | 'formalSingle';

export interface EffectiveNodeTarget {
  /** 当前页面应当使用的目标节点 ID；多节点且未预览时缺省 */
  nodeId?: string;
  /** 名册里的当前快照；目标已撤销时缺省 */
  node?: NodeRecord;
  source?: NodeTargetSource;
  /** 目标 ID 有值但已不在名册中 */
  missing: boolean;
  /** 预览目标被撤销：页面保留原目标并暂停提交，请手动切换目标 */
  revoked: boolean;
}

/** 找到目标在名册中的记录；只按稳定 ID 匹配，不按名称或地址 */
export function findRegisteredNode(
  nodes: NodeRecord[] | undefined,
  nodeId: string | undefined,
): NodeRecord | undefined {
  const id = (nodeId ?? '').trim();
  if (id === '') {
    return undefined;
  }
  return (nodes ?? []).find((node) => node.id === id);
}

/**
 * 当前标签页的有效目标：预览优先于正式单节点；多节点正式模式没有隐式目标。
 * 目标撤销时仍返回原 ID 并标记 missing/revoked，供页面说明和暂停提交。
 */
export function resolveEffectiveTarget(
  view: PanelNodeModeView | undefined,
  nodes: NodeRecord[] | undefined,
  preview: NodePreviewState,
): EffectiveNodeTarget {
  if (preview.active && (preview.nodeId ?? '').trim() !== '') {
    const nodeId = (preview.nodeId ?? '').trim();
    const node = findRegisteredNode(nodes, nodeId);
    return {
      nodeId,
      ...(node === undefined ? {} : { node }),
      source: 'preview',
      missing: node === undefined,
      revoked: node === undefined,
    };
  }
  const singleId = (view?.singleNodeId ?? '').trim();
  if (view?.mode === 'single' && singleId !== '') {
    const node = findRegisteredNode(nodes, singleId);
    return {
      nodeId: singleId,
      ...(node === undefined ? {} : { node }),
      source: 'formalSingle',
      missing: node === undefined,
      revoked: false,
    };
  }
  return { missing: false, revoked: false };
}

/** 单节点语境（正式单节点或预览）下，向导省略独立节点步骤并自动绑定目标 */
export function hasBoundTarget(target: EffectiveNodeTarget): boolean {
  return target.source !== undefined;
}

export function targetDisplayName(target: EffectiveNodeTarget): string {
  if (target.node !== undefined) {
    return target.node.name;
  }
  const id = (target.nodeId ?? '').trim();
  return id === '' ? '未确定' : id;
}

export function targetSourceLabel(source: NodeTargetSource | undefined): string {
  switch (source) {
    case 'preview':
      return '临时预览目标';
    case 'formalSingle':
      return '单节点目标';
    default:
      return '多节点（逐项选择）';
  }
}

/** 预览目标被撤销或缺失时，所有提交必须先通过的阻断说明 */
export function targetBlockers(target: EffectiveNodeTarget): string[] {
  if (target.revoked) {
    return [
      '临时预览的目标节点已不在登记名册中；本页请手动切换目标，所有提交已暂停。请退出预览或重新登记该节点。',
    ];
  }
  if (target.missing) {
    return [
      `目标节点 ${(target.nodeId ?? '').trim() || '（未返回编号）'} 不在当前登记名册中；本页请手动切换目标，所有提交已暂停。请刷新节点名册或重新选择目标。`,
    ];
  }
  return [];
}

export interface PreviewResolution extends NodePreviewState {
  /** 本次进入预览使用的方式：默认本机记录或显式指定 */
  requestedBy: 'default' | 'explicit';
}

export function previewFailure(
  reason: string,
  requestedBy: 'default' | 'explicit',
): PreviewResolution {
  return { active: false, reason, requestedBy };
}

/**
 * 进入预览前的校验：必须已读到节点模式与登记名册。
 * 未显式指定时只使用安装器核实的 localNodeId；没有本机记录时说明原因，不按名称/地址/顺序猜。
 */
export function resolvePreviewTarget(
  view: PanelNodeModeView | undefined,
  nodes: NodeRecord[] | undefined,
  requested?: string,
): PreviewResolution {
  const explicit = (requested ?? '').trim();
  const requestedBy: 'default' | 'explicit' = explicit === '' ? 'default' : 'explicit';
  if (view === undefined) {
    return previewFailure(
      '节点模式尚未读取成功；已停止进入预览，请先刷新面板节点状态后重试。',
      requestedBy,
    );
  }
  const roster = nodes ?? [];
  if (roster.length === 0) {
    return previewFailure('面板还没有登记节点，无法进入预览；请先登记节点。', requestedBy);
  }
  if (requestedBy === 'explicit') {
    if (findRegisteredNode(roster, explicit) === undefined) {
      return previewFailure(
        `节点 ${explicit} 不在已登记名册中，已停止进入预览；请核对节点 ID 或先登记该节点。`,
        requestedBy,
      );
    }
    return { active: true, nodeId: explicit, source: 'explicit', requestedBy };
  }
  const localId = (view.localNodeId ?? '').trim();
  if (localId === '') {
    return previewFailure(
      '面板没有记录本机 Agent 节点（旧库或安装器未核实），因此不能用默认预览；可执行 gsmNodePreview.enter(\'节点ID\') 显式指定一个已登记节点。',
      requestedBy,
    );
  }
  if (findRegisteredNode(roster, localId) === undefined) {
    return previewFailure(
      `面板记录的本机节点 ${localId} 不在已登记名册中，已停止进入预览；可退出后核对节点登记，或用 gsmNodePreview.enter(\'节点ID\') 显式指定已登记节点。`,
      requestedBy,
    );
  }
  return { active: true, nodeId: localId, source: 'local', requestedBy };
}

export interface ModeSwitchGate {
  allowed: boolean;
  reason?: string;
}

/**
 * 切到单节点要求恰好一个已登记节点；切到多节点总是允许。
 * 这是界面上的即时说明，最终仍以后端短事务与 409 为准。
 */
export function modeSwitchGate(
  view: PanelNodeModeView | undefined,
  next: PanelNodeMode,
): ModeSwitchGate {
  if (view === undefined) {
    return { allowed: false, reason: '节点模式尚未读取成功，请先刷新后再切换。' };
  }
  if (view.mode === next || next === 'multi') {
    return { allowed: true };
  }
  if (view.nodeCount === 1) {
    return { allowed: true };
  }
  return {
    allowed: false,
    reason:
      view.nodeCount === 0
        ? '还没有登记节点；先登记一个节点后才能切换为单节点。'
        : `当前登记了 ${view.nodeCount} 个节点；只有恰好一个节点时才能切换为单节点。`,
  };
}

export function nodeModeLabel(mode: PanelNodeMode | undefined): string {
  return mode === 'single' ? '单节点' : mode === 'multi' ? '多节点' : '未读取';
}

export function nodeModeSummary(view: PanelNodeModeView | undefined): string {
  if (view === undefined) {
    return '节点模式未读取';
  }
  const count = `${view.nodeCount} 个已登记节点`;
  return view.mode === 'single' ? `单节点 · ${count}` : `多节点 · ${count}`;
}

/** 目标或模式变化指纹：向导据此判断未提交草稿是否仍在同一目标上 */
export function targetSignature(
  view: PanelNodeModeView | undefined,
  preview: NodePreviewState,
  target: EffectiveNodeTarget,
): string {
  return JSON.stringify([
    view?.mode ?? '',
    preview.active ? 'preview' : 'formal',
    target.nodeId ?? '',
    target.missing,
  ]);
}

/** 创建向导内部步骤（1 基）：目标节点、运行方式、工作目录、内容与参数、权限与确认 */
export const CREATE_WIZARD_STEPS = [1, 2, 3, 4, 5] as const;
/** 游戏部署向导内部步骤（0 基）：类型、目标节点、Steam 账户、可部署游戏 */
export const DEPLOY_WIZARD_STEPS = [0, 1, 2, 3] as const;
/** Minecraft 部署向导内部步骤（0 基）：类型、目标节点、Minecraft 服务器与目录 */
export const MINECRAFT_WIZARD_STEPS = [0, 1, 3] as const;

/**
 * 单节点语境省略独立目标步骤后的可见步骤。
 * Semi Steps 的 current 按实际渲染的 children 计数，隐藏步骤后必须用这里的结果换算索引。
 */
export function createWizardSteps(bound: boolean): number[] {
  return bound ? [2, 3, 4, 5] : [...CREATE_WIZARD_STEPS];
}

export function deployWizardSteps(bound: boolean): number[] {
  return bound ? [0, 2, 3] : [...DEPLOY_WIZARD_STEPS];
}

/** Minecraft 没有 Steam 账户步骤；单节点同样省略独立目标节点步骤 */
export function minecraftWizardSteps(bound: boolean): number[] {
  return bound ? [0, 3] : [...MINECRAFT_WIZARD_STEPS];
}

/** 内部步骤号在可见步骤中的索引；找不到时返回 0，避免 current 越界 */
export function visibleStepIndex(sequence: readonly number[], step: number): number {
  const index = sequence.indexOf(step);
  return index < 0 ? 0 : index;
}

/** 在当前可见序列中前进/后退，返回内部步骤号；到达边界时保持原值 */
export function shiftVisibleStep(
  sequence: readonly number[],
  step: number,
  delta: number,
): number {
  const index = visibleStepIndex(sequence, step);
  const next = index + delta;
  if (next < 0 || next >= sequence.length) {
    return step;
  }
  return sequence[next];
}

/** 向导里的步骤序号文案：第 n 步 / 共 m 步，n 按可见步骤计算 */
export function visibleStepText(sequence: readonly number[], step: number): string {
  const index = visibleStepIndex(sequence, step);
  return `第 ${index + 1} 步 / 共 ${sequence.length} 步`;
}
