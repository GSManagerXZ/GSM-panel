/**
 * 系统升级三步向导的纯逻辑：步骤推进、包内更新组件归一、默认目标选择与步骤条状态。
 * 仅使用 import type，与其它前端纯逻辑模块保持一致，可直接被 Node 原生测试运行器执行。
 */
import type { ComponentDependency, InspectionResult } from '../api/systemUpgrade';
import type { UpgradeTone } from './systemUpgrade';

const AGENT_ID = 'gsm-agent';
const FILE_COMBO_ID = 'file.manager+gsm-file-executor';

export type UpgradeWizardStep = 0 | 1 | 2;

export type UpgradeStepBarStatus = 'process' | 'finish' | 'error' | 'warning';

/** 节点侧更新项：独立插件可多选，Agent、文件组件组合仍只有一项 */
export interface NodeComponentSelection {
  kind: 'node';
  componentIds: string[];
}

export type UpgradeTargetSelection = { kind: 'panel' } | NodeComponentSelection;

export type UpgradeComponentKind =
  | 'panel'
  | 'agent'
  | 'fileComponents'
  | 'plugin'
  | 'auxiliary';

export interface UpgradeComponentItem {
  key: string;
  kind: UpgradeComponentKind;
  title: string;
  code?: string;
  versionText: string;
  selectable: boolean;
  actionable: boolean;
  statusLabel: string;
  statusTone: UpgradeTone;
  reason?: string;
  dependenciesText?: string;
  selection?: UpgradeTargetSelection;
}

export interface WizardStepInput {
  hasResultView: boolean;
  inspectionSucceeded: boolean;
}

function textOrFallback(value: string | undefined, fallback = '未返回'): string {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? fallback : trimmed;
}

function kindLabel(kind: string): string {
  switch (kind) {
    case 'agent':
      return '节点程序';
    case 'plugin':
      return '节点插件';
    case 'devClient':
      return '调试客户端';
    case 'fileExecutor':
      return '文件执行器';
    default: {
      const trimmed = kind.trim();
      return trimmed === '' ? '未识别组件' : trimmed;
    }
  }
}

function formatDependencies(dependencies: ComponentDependency[] | undefined): string | undefined {
  if (dependencies === undefined || dependencies.length === 0) {
    return undefined;
  }
  return dependencies
    .map((dependency) => {
      const id = textOrFallback(dependency.id);
      if (typeof dependency.ipcMajor === 'number' && Number.isFinite(dependency.ipcMajor)) {
        return `${id}（IPC v${dependency.ipcMajor}）`;
      }
      return id;
    })
    .join('、');
}

function hasAgentComponent(result: InspectionResult): boolean {
  return (result.nodeComponents ?? []).some(
    (component) => component.kind === 'agent' && component.id.trim() === AGENT_ID,
  );
}

function hasFileCombo(result: InspectionResult): boolean {
  if (
    result.manifestVersion !== 2 ||
    result.targetOS !== 'linux' ||
    result.targetArch !== 'x86_64' ||
    result.panel != null
  ) {
    return false;
  }
  const nodes = result.nodeComponents ?? [];
  const auxiliary = result.auxiliaryComponents ?? [];
  return (
    nodes.length === 1 &&
    nodes[0].kind === 'plugin' &&
    nodes[0].id === 'file.manager' &&
    auxiliary.length === 1 &&
    auxiliary[0].kind === 'fileExecutor' &&
    auxiliary[0].id === 'gsm-file-executor'
  );
}

function standalonePlugins(result: InspectionResult): string[] {
  if (
    hasAgentComponent(result) ||
    (result.auxiliaryComponents ?? []).some((item) => item.kind === 'fileExecutor')
  ) {
    return [];
  }
  return (result.nodeComponents ?? [])
    .filter(
      (item) => item.kind === 'plugin' && item.id.trim() !== '' && item.id !== FILE_COMBO_ID,
    )
    .map((item) => item.id);
}

export function resolveWizardStep(input: WizardStepInput): UpgradeWizardStep {
  if (input.hasResultView) {
    return 2;
  }
  if (input.inspectionSucceeded) {
    return 1;
  }
  return 0;
}

export function sameUpgradeSelection(
  left: UpgradeTargetSelection | null,
  right: UpgradeTargetSelection | null,
): boolean {
  if (left === right) {
    return true;
  }
  if (left === null || right === null || left.kind !== right.kind) {
    return false;
  }
  if (left.kind === 'node' && right.kind === 'node') {
    return sameComponentIds(left.componentIds, right.componentIds);
  }
  return true;
}

/** 组件集合比较；本模块不引入运行时依赖，便于 Node 直接运行测试 */
function sameComponentIds(left: readonly string[], right: readonly string[]): boolean {
  const normalize = (values: readonly string[]) =>
    [...new Set(values.map((value) => value.trim()).filter((value) => value !== ''))].sort();
  const a = normalize(left);
  const b = normalize(right);
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** 包内可多选的独立插件；Agent、文件组件组合与其他类别仍按原单选处理 */
export function selectablePluginIds(items: UpgradeComponentItem[]): string[] {
  const ids: string[] = [];
  for (const item of items) {
    if (item.kind !== 'plugin' || !item.selectable || !item.actionable) {
      continue;
    }
    if (item.selection?.kind !== 'node') {
      continue;
    }
    for (const id of item.selection.componentIds) {
      if (!ids.includes(id)) {
        ids.push(id);
      }
    }
  }
  return ids;
}

/** 勾选/取消一个独立插件；与面板、Agent、文件组件组合互斥，取消到空表示什么都不选 */
export function toggleNodeComponent(
  current: UpgradeTargetSelection | null,
  componentId: string,
  checked: boolean,
): UpgradeTargetSelection {
  const existing = current?.kind === 'node' ? current.componentIds : [];
  const next = checked
    ? [...existing.filter((id) => id !== componentId), componentId]
    : existing.filter((id) => id !== componentId);
  return { kind: 'node', componentIds: next };
}

/** 全选/清空包内独立插件 */
export function toggleAllNodeComponents(
  items: UpgradeComponentItem[],
  checked: boolean,
): UpgradeTargetSelection {
  return { kind: 'node', componentIds: checked ? selectablePluginIds(items) : [] };
}

/** 选中项是否包含某节点侧组件；单选卡片与多选插件共用同一判断 */
export function isNodeComponentSelected(
  selection: UpgradeTargetSelection | null,
  componentId: string,
): boolean {
  return selection?.kind === 'node' && selection.componentIds.includes(componentId);
}

function panelReasonText(result: InspectionResult): string {
  const parts: string[] = [];
  const primary = (result.applyUnavailableReason ?? '').trim();
  if (primary !== '') {
    parts.push(primary);
  }
  for (const mismatch of result.panel?.mismatches ?? []) {
    const text = mismatch.trim();
    if (text !== '' && !parts.includes(text)) {
      parts.push(text);
    }
  }
  return parts.length > 0 ? parts.join('；') : '当前包不满足面板升级条件';
}

function nodeSelection(componentId: string): NodeComponentSelection {
  return { kind: 'node', componentIds: [componentId] };
}

/**
 * 将预检结果整理为步骤二展示的更新组件列表，仅包含包内实际存在的组件。
 */
export function buildUpgradeComponents(result: InspectionResult): UpgradeComponentItem[] {
  const items: UpgradeComponentItem[] = [];
  const panel = result.panel;
  const nodeComponents = result.nodeComponents ?? [];
  const auxiliaryComponents = result.auxiliaryComponents ?? [];
  const agentIncluded = hasAgentComponent(result);
  const fileComboIncluded = !agentIncluded && hasFileCombo(result);
  const pluginChoices = standalonePlugins(result);
  const hasFileExecutor = auxiliaryComponents.some((item) => item.kind === 'fileExecutor');

  if (panel !== undefined) {
    const currentVersion = (panel.currentVersion ?? '').trim();
    const targetVersion = (panel.version ?? '').trim();
    const versionText =
      currentVersion !== '' && targetVersion !== ''
        ? `${currentVersion} → ${targetVersion}`
        : textOrFallback(panel.version);
    const actionable = result.applyAvailable === true;
    items.push({
      key: 'panel',
      kind: 'panel',
      title: '面板程序',
      code: 'gsm-panel',
      versionText,
      selectable: true,
      actionable,
      statusLabel: actionable ? '可更新' : '不可更新',
      statusTone: actionable ? 'green' : panel.compatible === false ? 'red' : 'grey',
      reason: actionable ? undefined : panelReasonText(result),
      selection: { kind: 'panel' },
    });
  }

  if (agentIncluded) {
    const agent = nodeComponents.find(
      (item) => item.kind === 'agent' && item.id.trim() === AGENT_ID,
    );
    items.push({
      key: `node:${AGENT_ID}`,
      kind: 'agent',
      title: '节点程序',
      code: AGENT_ID,
      versionText: textOrFallback(agent?.version),
      selectable: true,
      actionable: true,
      statusLabel: '可更新节点',
      statusTone: 'blue',
      selection: nodeSelection(AGENT_ID),
    });

    for (const component of nodeComponents) {
      if (component.kind === 'agent' && component.id.trim() === AGENT_ID) {
        continue;
      }
      items.push({
        key: `readonly:${component.kind}:${component.id}`,
        kind: component.kind === 'plugin' ? 'plugin' : 'auxiliary',
        title: textOrFallback(component.id),
        code: kindLabel(component.kind),
        versionText: textOrFallback(component.version),
        selectable: false,
        actionable: false,
        statusLabel: '需独立插件包',
        statusTone: 'grey',
        reason: '混合包仅支持更新 Agent，插件请使用独立插件包',
        dependenciesText: formatDependencies(component.dependencies),
      });
    }
  } else if (fileComboIncluded) {
    const filePlugin = nodeComponents.find((item) => item.kind === 'plugin' && item.id === 'file.manager');
    const fileExecutor = auxiliaryComponents.find(
      (item) => item.kind === 'fileExecutor' && item.id === 'gsm-file-executor',
    );
    const pluginVer = (filePlugin?.version ?? '').trim();
    const execVer = (fileExecutor?.version ?? '').trim();
    const versionText =
      pluginVer !== '' && execVer !== '' && pluginVer !== execVer
        ? `${pluginVer} / ${execVer}`
        : textOrFallback(pluginVer !== '' ? pluginVer : execVer);
    items.push({
      key: `node:${FILE_COMBO_ID}`,
      kind: 'fileComponents',
      title: '文件组件组合',
      code: 'file.manager + gsm-file-executor',
      versionText,
      selectable: true,
      actionable: true,
      statusLabel: '可更新节点',
      statusTone: 'blue',
      selection: nodeSelection(FILE_COMBO_ID),
    });
  } else if (pluginChoices.length > 0) {
    const allowed = new Set(pluginChoices);
    for (const component of nodeComponents) {
      if (component.kind !== 'plugin' || !allowed.has(component.id)) {
        continue;
      }
      items.push({
        key: `node:${component.id}`,
        kind: 'plugin',
        title: component.id,
        code: '节点插件',
        versionText: textOrFallback(component.version),
        selectable: true,
        actionable: true,
        statusLabel: '可安装 / 更新',
        statusTone: 'violet',
        dependenciesText: formatDependencies(component.dependencies),
        selection: nodeSelection(component.id),
      });
    }
  } else if (nodeComponents.length > 0) {
    for (const component of nodeComponents) {
      items.push({
        key: `readonly:${component.kind}:${component.id}`,
        kind: component.kind === 'plugin' ? 'plugin' : 'auxiliary',
        title: textOrFallback(component.id),
        code: kindLabel(component.kind),
        versionText: textOrFallback(component.version),
        selectable: false,
        actionable: false,
        statusLabel: hasFileExecutor ? '需本机安装入口' : '不可更新',
        statusTone: hasFileExecutor ? 'amber' : 'grey',
        reason: hasFileExecutor ? '含文件执行器，请通过 Linux 本机安装入口更新' : undefined,
        dependenciesText: formatDependencies(component.dependencies),
      });
    }
  }

  for (const aux of auxiliaryComponents) {
    if (fileComboIncluded && aux.kind === 'fileExecutor' && aux.id === 'gsm-file-executor') {
      continue;
    }
    const isFileExec = aux.kind === 'fileExecutor';
    items.push({
      key: `aux:${aux.kind}:${aux.id}`,
      kind: 'auxiliary',
      title: kindLabel(aux.kind),
      code: textOrFallback(aux.id),
      versionText: textOrFallback(aux.version),
      selectable: false,
      actionable: false,
      statusLabel: isFileExec ? '需本机安装入口' : '辅助组件',
      statusTone: isFileExec ? 'amber' : 'grey',
      reason: isFileExec ? '请使用本机安装入口安装或更新文件执行器' : undefined,
    });
  }

  return items;
}

/**
 * 为步骤二计算默认选中的更新目标：
 * - 面板可更新时优先选中面板
 * - 否则若只有一个可更新节点组件（Agent / 文件组合 / 单插件）则自动选中
 * - 多插件独立包默认不预选，等待用户点击目标插件后再读取节点列表
 * - 仅有不可更新的面板时保留选中面板以便展示原因
 */
export function resolveDefaultSelection(items: UpgradeComponentItem[]): UpgradeTargetSelection | null {
  const actionable = items.filter((item) => item.actionable && item.selection !== undefined);
  const actionablePanel = actionable.find((item) => item.selection?.kind === 'panel');
  if (actionablePanel?.selection !== undefined) {
    return actionablePanel.selection;
  }
  const actionableNodes = actionable.filter((item) => item.selection?.kind === 'node');
  if (actionableNodes.length === 1 && actionableNodes[0].selection !== undefined) {
    return actionableNodes[0].selection;
  }
  if (actionableNodes.length > 1) {
    return null;
  }
  const panelItem = items.find((item) => item.selection?.kind === 'panel');
  return panelItem?.selection ?? null;
}

export function hasActionableComponent(items: UpgradeComponentItem[]): boolean {
  return items.some((item) => item.actionable);
}

export function hasOtherActionableTarget(
  items: UpgradeComponentItem[],
  current: UpgradeTargetSelection | null,
): boolean {
  const actionable = items.filter((item) => item.actionable && item.selection !== undefined);
  if (actionable.length === 0) {
    return false;
  }
  if (current === null) {
    return true;
  }
  if (current.kind === 'panel') {
    return actionable.some((item) => item.selection?.kind === 'node');
  }
  return actionable.some((item) => {
    if (item.selection?.kind === 'panel') {
      return true;
    }
    return (
      item.selection?.kind === 'node' &&
      item.selection.componentIds.some((componentId) => !current.componentIds.includes(componentId))
    );
  });
}
