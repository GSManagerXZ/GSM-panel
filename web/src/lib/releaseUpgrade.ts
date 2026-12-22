/**
 * 完整发行包（一次上传）升级的纯逻辑：契约解析、候选默认勾选、提交体与回执口径、
 * 以及把外层整包按 `distribution` 区间切成原签名子包的规则。
 *
 * 与其它前端纯逻辑模块一致，只用 import type 取契约类型，可直接被 Node 原生测试运行器执行。
 * 事实来源（冻结契约）：
 * - 预检结果带 `distribution` 才是外层完整包；旧包没有该字段，仍走原 inspections/node-applications。
 * - `GET .../inspections/{id}/release-options` 给面板与逐节点插件候选（`defaultSelected` 由后端判定）。
 * - `POST .../inspections/{id}/release` 一次提交面板 + 节点插件；Agent 本体不在该请求内。
 * - `GET /api/v1/system-upgrade/releases/{confirmationId}` 按原编号只读核对；浏览器只对
 *   `pending`、有 `batchId`、未领票且未过期的节点阶段上传对应区间的原字节。
 */
import type {
  DistributionSlice,
  ReleaseDistribution,
  ReleaseNodeCandidate,
  ReleaseOptions,
  ReleasePanelCandidate,
  ReleasePluginCandidate,
  ReleaseRecord,
  ReleaseStep,
  ReleaseSubmitPayload,
} from '../api/systemUpgrade';
import { createConfirmationId } from './systemUpgradeNode.ts';
import { normalizeSha256 } from './systemUpgradeHash.ts';
import type { UpgradeTone } from './systemUpgrade';

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const CONFIRMATION_PATTERN = /^[a-f0-9]{32}$/;

export const RELEASE_OPTIONS_SUFFIX = 'release-options';
export const RELEASE_SUBMIT_SUFFIX = 'release';
/** 回执路径：末尾追加确认编号 */
export const RELEASE_PATH = '/api/v1/system-upgrade/releases';
const INSPECTION_BASE = '/api/v1/system-upgrade/inspections';

export function releaseOptionsPath(inspectionID: string): string {
  return `${INSPECTION_BASE}/${encodeURIComponent(inspectionID)}/${RELEASE_OPTIONS_SUFFIX}`;
}

export function releaseSubmitPath(inspectionID: string): string {
  return `${INSPECTION_BASE}/${encodeURIComponent(inspectionID)}/${RELEASE_SUBMIT_SUFFIX}`;
}

export function releaseStatusPath(confirmationID: string): string {
  return `${RELEASE_PATH}/${encodeURIComponent(confirmationID)}`;
}

/* ---------------- 契约解析 ---------------- */

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function integer(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
}

function sha256Of(value: unknown): string | undefined {
  const normalized = normalizeSha256(text(value));
  return SHA256_PATTERN.test(normalized) ? normalized : undefined;
}

/** 内嵌原签名子包的字节区间；offset+size 必须落在被切片文件内 */
export function parseDistributionSlice(raw: unknown): DistributionSlice | undefined {
  const record = asRecord(raw);
  if (record === undefined) {
    return undefined;
  }
  const offset = integer(record.offset);
  const size = integer(record.size);
  const sha256 = sha256Of(record.sha256);
  if (offset === undefined || offset < 0 || size === undefined || size <= 0 || sha256 === undefined) {
    return undefined;
  }
  return { offset, size, sha256 };
}

/** 外层完整包的内嵌子包信息；`main` 必需，Linux 文件组件组合另有 `fileComponents` */
export function parseDistribution(raw: unknown): ReleaseDistribution | undefined {
  const record = asRecord(raw);
  if (record === undefined) {
    return undefined;
  }
  const main = parseDistributionSlice(record.main);
  if (main === undefined) {
    return undefined;
  }
  const fileComponentsRaw = record.fileComponents;
  if (fileComponentsRaw === undefined || fileComponentsRaw === null) {
    return { main };
  }
  const fileComponents = parseDistributionSlice(fileComponentsRaw);
  // 给出了组合区间却不可解析时不猜：整个发行包信息按不可用处理，页面回到旧流程说明
  return fileComponents === undefined ? undefined : { main, fileComponents };
}

function parsePlugin(raw: unknown): ReleasePluginCandidate | undefined {
  const record = asRecord(raw);
  if (record === undefined) {
    return undefined;
  }
  const id = text(record.id);
  const version = text(record.version);
  if (id === '' || version === '') {
    return undefined;
  }
  const eligible = record.eligible === true;
  // 契约规定 snapshot 是 64 位小写十六进制摘要；格式不符时不拿它去提交
  const snapshotText = text(record.snapshot).toLowerCase();
  if (snapshotText !== '' && !SHA256_PATTERN.test(snapshotText)) {
    return undefined;
  }
  const snapshot = snapshotText;
  // 可选中的候选项必须有服务端快照，否则提交体无法证明选择的是预检时看到的那个版本
  if (eligible && snapshot === '') {
    return undefined;
  }
  const operationText = text(record.operation);
  const operation =
    operationText === 'install' || operationText === 'upgrade' ? operationText : undefined;
  const currentVersion = text(record.currentVersion);
  const reason = text(record.reason);
  const updateNotice = text(record.updateNotice);
  return {
    id,
    version,
    eligible,
    defaultSelected: eligible && record.defaultSelected === true,
    snapshot,
    ...(currentVersion === '' ? {} : { currentVersion }),
    ...(operation === undefined ? {} : { operation }),
    ...(reason === '' ? {} : { reason }),
    ...(updateNotice === '' ? {} : { updateNotice }),
  };
}

function parseNode(raw: unknown): ReleaseNodeCandidate | undefined {
  const record = asRecord(raw);
  if (record === undefined) {
    return undefined;
  }
  const nodeId = text(record.nodeId);
  if (nodeId === '') {
    return undefined;
  }
  const pluginsRaw = Array.isArray(record.plugins) ? record.plugins : [];
  const plugins: ReleasePluginCandidate[] = [];
  for (const item of pluginsRaw) {
    const plugin = parsePlugin(item);
    if (plugin === undefined) {
      return undefined;
    }
    plugins.push(plugin);
  }
  const name = text(record.name);
  const os = text(record.os);
  const arch = text(record.arch);
  const agentVersion = text(record.agentVersion);
  return {
    nodeId,
    name: name === '' ? nodeId : name,
    plugins,
    ...(os === '' ? {} : { os }),
    ...(arch === '' ? {} : { arch }),
    ...(agentVersion === '' ? {} : { agentVersion }),
  };
}

function parsePanelCandidate(raw: unknown): ReleasePanelCandidate | undefined {
  const record = asRecord(raw);
  if (record === undefined) {
    return undefined;
  }
  const currentVersion = text(record.currentVersion);
  const version = text(record.version);
  if (version === '') {
    return undefined;
  }
  const available = record.available === true;
  // 面板快照同样是 64 位小写 SHA-256；格式不符时不拿它去提交
  const snapshotText = text(record.snapshot).toLowerCase();
  if (snapshotText !== '' && !SHA256_PATTERN.test(snapshotText)) {
    return undefined;
  }
  const snapshot = snapshotText;
  // 可确认更新的面板必须带快照；不可用时快照可以为空
  if (available && snapshot === '') {
    return undefined;
  }
  const reason = text(record.reason);
  const signatureStatus = text(record.signatureStatus);
  return {
    currentVersion,
    version,
    available,
    defaultSelected: available && record.defaultSelected === true,
    compatible: record.compatible === true,
    signatureStatus,
    snapshot,
    ...(reason === '' ? {} : { reason }),
  };
}

/** 解析 release-options 响应；缺必填字段返回 undefined，由调用方给出可核对的失败说明 */
export function parseReleaseOptions(raw: unknown): ReleaseOptions | undefined {
  const record = asRecord(raw);
  if (record === undefined) {
    return undefined;
  }
  const inspectionId = text(record.inspectionId);
  const archiveSha256 = sha256Of(record.archiveSha256);
  const size = integer(record.size);
  const main = parseDistributionSlice(record.main);
  const panel = parsePanelCandidate(record.panel);
  if (
    inspectionId === '' ||
    archiveSha256 === undefined ||
    size === undefined ||
    size <= 0 ||
    main === undefined ||
    panel === undefined
  ) {
    return undefined;
  }
  const nodesField = record.nodes;
  if (nodesField !== undefined && nodesField !== null && !Array.isArray(nodesField)) {
    return undefined;
  }
  const nodesRaw = Array.isArray(nodesField) ? nodesField : [];
  const nodes: ReleaseNodeCandidate[] = [];
  for (const item of nodesRaw) {
    const node = parseNode(item);
    if (node === undefined) {
      return undefined;
    }
    nodes.push(node);
  }
  const fileComponents = record.fileComponents;
  if (fileComponents !== undefined && fileComponents !== null) {
    const parsedComponents = parseDistributionSlice(fileComponents);
    if (parsedComponents === undefined) {
      return undefined;
    }
    return {
      inspectionId,
      archiveSha256,
      size,
      main,
      fileComponents: parsedComponents,
      panel,
      nodes,
    };
  }
  return { inspectionId, archiveSha256, size, main, panel, nodes };
}

function parseStep(raw: unknown): ReleaseStep | undefined {
  const record = asRecord(raw);
  if (record === undefined) {
    return undefined;
  }
  const kind = text(record.kind);
  const nodeId = text(record.nodeId);
  const status = text(record.status);
  if ((kind !== 'plugins' && kind !== 'fileComponents') || nodeId === '' || status === '') {
    return undefined;
  }
  const componentIdsRaw = Array.isArray(record.componentIds) ? record.componentIds : [];
  const componentIds = componentIdsRaw.map((item) => text(item)).filter((item) => item !== '');
  const name = text(record.name);
  const message = text(record.message);
  const batchId = text(record.batchId);
  const uploadId = text(record.uploadId);
  const deadline = text(record.deadline);
  const prepareTaskId = record.prepareTaskId;
  const applyTaskId = record.applyTaskId;
  const taskIdText = (value: unknown): string => {
    if (typeof value === 'string') {
      return value.trim();
    }
    return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
  };
  return {
    kind,
    nodeId,
    name: name === '' ? nodeId : name,
    componentIds,
    status,
    ...(message === '' ? {} : { message }),
    ...(batchId === '' ? {} : { batchId }),
    ...(uploadId === '' ? {} : { uploadId }),
    ...(taskIdText(prepareTaskId) === '' ? {} : { prepareTaskId: taskIdText(prepareTaskId) }),
    ...(taskIdText(applyTaskId) === '' ? {} : { applyTaskId: taskIdText(applyTaskId) }),
    ...(deadline === '' ? {} : { deadline }),
  };
}

/** 解析 release 回执（POST 与 GET 同形）；缺编号、摘要、包主区间或阶段时无法据此核对 */
export function parseReleaseRecord(raw: unknown): ReleaseRecord | undefined {
  const record = asRecord(raw);
  if (record === undefined) {
    return undefined;
  }
  const id = text(record.id);
  const inspectionId = text(record.inspectionId);
  const archiveSha256 = sha256Of(record.archiveSha256);
  const size = integer(record.size);
  const status = text(record.status);
  const main = parseDistributionSlice(record.main);
  if (
    id === '' ||
    inspectionId === '' ||
    archiveSha256 === undefined ||
    size === undefined ||
    size <= 0 ||
    status === '' ||
    main === undefined
  ) {
    return undefined;
  }
  const stepsField = record.steps;
  if (stepsField !== undefined && stepsField !== null && !Array.isArray(stepsField)) {
    return undefined;
  }
  const stepsRaw = Array.isArray(stepsField) ? stepsField : [];
  const steps: ReleaseStep[] = [];
  for (const item of stepsRaw) {
    const step = parseStep(item);
    if (step === undefined) {
      return undefined;
    }
    steps.push(step);
  }
  const fileComponentsRaw = record.fileComponents;
  const fileComponents =
    fileComponentsRaw === undefined || fileComponentsRaw === null
      ? undefined
      : parseDistributionSlice(fileComponentsRaw);
  if (fileComponentsRaw !== undefined && fileComponentsRaw !== null && fileComponents === undefined) {
    return undefined;
  }
  const panelRecord = asRecord(record.panel);
  const panelStatus = panelRecord === undefined ? '' : text(panelRecord.status);
  const panelVersion = panelRecord === undefined ? '' : text(panelRecord.version);
  const panelMessage = panelRecord === undefined ? '' : text(panelRecord.message);
  const message = text(record.message);
  return {
    id,
    inspectionId,
    archiveSha256,
    size,
    status,
    steps,
    main,
    ...(fileComponents === undefined ? {} : { fileComponents }),
    ...(message === '' ? {} : { message }),
    ...(panelRecord === undefined || panelStatus === ''
      ? {}
      : {
          panel: {
            version: panelVersion,
            status: panelStatus,
            ...(panelMessage === '' ? {} : { message: panelMessage }),
          },
        }),
  };
}

/* ---------------- 选择状态 ---------------- */

export interface ReleaseSelection {
  panel: boolean;
  /**
   * 显式纳入本次提交的节点。与插件勾选分开：多节点初始为空，
   * 用户启用某一台时才带上它的默认插件，避免「点一下节点就全选一批插件」。
   */
  enabledNodes: readonly string[];
  /** 节点 ID → 已勾选的插件 ID，顺序不参与判断 */
  plugins: Record<string, readonly string[]>;
}

export const EMPTY_RELEASE_SELECTION: ReleaseSelection = {
  panel: false,
  enabledNodes: [],
  plugins: {},
};

export interface ReleaseSelectionScope {
  /**
   * 单节点（共享模式）已绑定的真实唯一目标。多节点必须省略：
   * 此时初始不启用任何节点，也不预填任何插件。
   */
  lockedNodeId?: string;
}

/** 可勾选即后端判定 eligible；不可勾选的仍展示原因，不参与提交 */
export function selectablePlugins(node: ReleaseNodeCandidate): ReleasePluginCandidate[] {
  return node.plugins.filter((plugin) => plugin.eligible);
}

export function findReleaseNode(
  options: ReleaseOptions | undefined,
  nodeId: string,
): ReleaseNodeCandidate | undefined {
  return options?.nodes.find((node) => node.nodeId === nodeId);
}

/**
 * 当前界面真正可用的节点。单节点（共享模式）只认已绑定的唯一目标：
 * 预览或上下文变化时后端仍可能列出其它节点，它们不进入渲染、统计与提交。
 */
export function releaseScopedNodes(
  options: ReleaseOptions | undefined,
  scope: ReleaseSelectionScope = {},
): ReleaseNodeCandidate[] {
  const nodes = options?.nodes ?? [];
  const lockedNodeId = (scope.lockedNodeId ?? '').trim();
  if (lockedNodeId === '') {
    return nodes;
  }
  return nodes.filter((node) => node.nodeId === lockedNodeId);
}

/**
 * 初始勾选：
 * - 面板照后端 `defaultSelected`（可信、兼容、版本更高），页面不本地推断；
 * - 多节点默认不启用任何节点、不预填任何插件，等用户显式决定目标；
 * - 单节点（共享模式）已绑定唯一目标，可直接启用它并预填该节点后端判定的默认插件。
 */
export function defaultReleaseSelection(
  options: ReleaseOptions,
  scope: ReleaseSelectionScope = {},
): ReleaseSelection {
  const panel = options.panel.available && options.panel.defaultSelected;
  const lockedNodeId = (scope.lockedNodeId ?? '').trim();
  if (lockedNodeId === '') {
    return { panel, enabledNodes: [], plugins: {} };
  }
  const node = findReleaseNode(options, lockedNodeId);
  if (node === undefined) {
    return { panel, enabledNodes: [], plugins: {} };
  }
  const defaults = node.plugins
    .filter((plugin) => plugin.eligible && plugin.defaultSelected)
    .map((plugin) => plugin.id);
  return {
    panel,
    enabledNodes: [lockedNodeId],
    plugins: defaults.length > 0 ? { [lockedNodeId]: defaults } : {},
  };
}

export function isReleaseNodeEnabled(selection: ReleaseSelection, nodeId: string): boolean {
  return selection.enabledNodes.includes(nodeId);
}

export function isReleasePluginSelected(
  selection: ReleaseSelection,
  nodeId: string,
  pluginId: string,
): boolean {
  return (selection.plugins[nodeId] ?? []).includes(pluginId);
}

export function selectedPluginIds(
  selection: ReleaseSelection,
  nodeId: string,
): readonly string[] {
  return selection.plugins[nodeId] ?? [];
}

export function setReleasePluginSelected(
  options: ReleaseOptions | undefined,
  selection: ReleaseSelection,
  nodeId: string,
  pluginId: string,
  checked: boolean,
): ReleaseSelection {
  const node = findReleaseNode(options, nodeId);
  const candidate = node?.plugins.find((plugin) => plugin.id === pluginId);
  // 不可勾选的候选项不接受勾选，避免把后端明确拒绝的目标拼进提交体
  if (candidate === undefined || !candidate.eligible) {
    return selection;
  }
  const current = selection.plugins[nodeId] ?? [];
  const next = checked
    ? [...current.filter((id) => id !== pluginId), pluginId]
    : current.filter((id) => id !== pluginId);
  const plugins = { ...selection.plugins };
  if (next.length === 0) {
    delete plugins[nodeId];
  } else {
    plugins[nodeId] = next;
  }
  // 手动勾选一个插件就意味着要动这台节点：自动纳入，但只带这一个，不额外预选
  const enabledNodes =
    checked && !selection.enabledNodes.includes(nodeId)
      ? [...selection.enabledNodes, nodeId]
      : selection.enabledNodes;
  return { ...selection, plugins, enabledNodes };
}

/**
 * 节点启用开关：启用时只预填该节点后端判定的默认插件（已安装、严格更低、预检通过），
 * 勾选首次安装、同版或其它非默认插件必须由用户再单独勾选，不随选点带进来。
 */
export function setReleaseNodeEnabled(
  options: ReleaseOptions | undefined,
  selection: ReleaseSelection,
  nodeId: string,
  enabled: boolean,
): ReleaseSelection {
  const node = findReleaseNode(options, nodeId);
  if (node === undefined) {
    return selection;
  }
  const plugins = { ...selection.plugins };
  if (!enabled) {
    delete plugins[nodeId];
    return {
      ...selection,
      plugins,
      enabledNodes: selection.enabledNodes.filter((id) => id !== nodeId),
    };
  }
  const defaults = node.plugins
    .filter((plugin) => plugin.eligible && plugin.defaultSelected)
    .map((plugin) => plugin.id);
  if (defaults.length > 0) {
    plugins[nodeId] = defaults;
  } else {
    delete plugins[nodeId];
  }
  return {
    ...selection,
    plugins,
    enabledNodes: selection.enabledNodes.includes(nodeId)
      ? selection.enabledNodes
      : [...selection.enabledNodes, nodeId],
  };
}

/**
 * 该节点的「全部可选插件」批量动作：这是与启用开关分开的显式操作，
 * 因此可以包含首次安装与同版本项；清空时保留节点启用状态。
 */
export function setReleaseNodeAllPlugins(
  options: ReleaseOptions | undefined,
  selection: ReleaseSelection,
  nodeId: string,
  checked: boolean,
): ReleaseSelection {
  const node = findReleaseNode(options, nodeId);
  if (node === undefined) {
    return selection;
  }
  const ids = selectablePlugins(node).map((plugin) => plugin.id);
  const plugins = { ...selection.plugins };
  if (checked && ids.length > 0) {
    plugins[nodeId] = ids;
  } else {
    delete plugins[nodeId];
  }
  return {
    ...selection,
    plugins,
    enabledNodes:
      checked && !selection.enabledNodes.includes(nodeId)
        ? [...selection.enabledNodes, nodeId]
        : selection.enabledNodes,
  };
}

export function setReleasePanelSelected(
  options: ReleaseOptions | undefined,
  selection: ReleaseSelection,
  checked: boolean,
): ReleaseSelection {
  if (checked && options !== undefined && !options.panel.available) {
    return selection;
  }
  return { ...selection, panel: checked };
}

export type ReleaseNodeSelectionState = 'none' | 'some' | 'all';

export function releaseNodeSelectionState(
  selection: ReleaseSelection,
  node: ReleaseNodeCandidate,
): ReleaseNodeSelectionState {
  const selectable = selectablePlugins(node);
  if (selectable.length === 0) {
    return 'none';
  }
  const selected = selectable.filter((plugin) =>
    isReleasePluginSelected(selection, node.nodeId, plugin.id),
  ).length;
  if (selected === 0) {
    return 'none';
  }
  return selected === selectable.length ? 'all' : 'some';
}

export interface ReleaseSelectionCounts {
  panel: boolean;
  /** 有已勾选插件的节点数 */
  nodes: number;
  plugins: number;
  /** 已启用但还没勾任何插件的节点数（不会进入提交体） */
  emptyNodes: number;
  /** 面板 + 插件总数，用于按钮文案 */
  targets: number;
}

export function releaseSelectionCounts(
  selection: ReleaseSelection,
  options: ReleaseOptions | undefined,
  scope: ReleaseSelectionScope = {},
): ReleaseSelectionCounts {
  let nodes = 0;
  let plugins = 0;
  let emptyNodes = 0;
  for (const node of releaseScopedNodes(options, scope)) {
    if (!isReleaseNodeEnabled(selection, node.nodeId)) {
      continue;
    }
    const selected = (selection.plugins[node.nodeId] ?? []).filter((id) =>
      node.plugins.some((plugin) => plugin.id === id && plugin.eligible),
    ).length;
    if (selected > 0) {
      nodes += 1;
      plugins += selected;
    } else {
      emptyNodes += 1;
    }
  }
  return {
    panel: selection.panel,
    nodes,
    plugins,
    emptyNodes,
    targets: plugins + (selection.panel ? 1 : 0),
  };
}

export function isReleaseSelectionEmpty(
  selection: ReleaseSelection,
  options?: ReleaseOptions,
  scope: ReleaseSelectionScope = {},
): boolean {
  return releaseSelectionCounts(selection, options, scope).targets === 0;
}

/**
 * 候选指纹：重新读取候选时用它判断「默认勾选依据是否变了」。
 * 只包含会影响勾选与提交的字段，节点名、原因文案变化不触发重置。
 * 同时绑定选择范围（单节点共享模式的唯一目标）：上下文晚于候选到达、
 * 或在同一份候选下切换单/多节点时，默认勾选依据确实变了，必须重置。
 */
export function releaseOptionsFingerprint(
  options: ReleaseOptions,
  scope: ReleaseSelectionScope = {},
): string {
  const nodes = options.nodes.map((node) => ({
    nodeId: node.nodeId,
    plugins: node.plugins.map((plugin) => ({
      id: plugin.id,
      version: plugin.version,
      currentVersion: plugin.currentVersion ?? '',
      eligible: plugin.eligible,
      defaultSelected: plugin.defaultSelected,
      snapshot: plugin.snapshot,
    })),
  }));
  return JSON.stringify({
    inspectionId: options.inspectionId,
    archiveSha256: options.archiveSha256,
    panel: {
      version: options.panel.version,
      currentVersion: options.panel.currentVersion,
      available: options.panel.available,
      defaultSelected: options.panel.defaultSelected,
      snapshot: options.panel.snapshot,
    },
    nodes,
    // 只认稳定节点 ID，不认名字
    lockedNodeId: (scope.lockedNodeId ?? '').trim(),
  });
}

/** 已启用、但没有勾中任何可用插件的节点名，用来提示「启用后还要选插件」 */
export function releaseEmptyEnabledNodes(
  selection: ReleaseSelection,
  options: ReleaseOptions | undefined,
  scope: ReleaseSelectionScope = {},
): string[] {
  const names: string[] = [];
  for (const node of releaseScopedNodes(options, scope)) {
    if (!isReleaseNodeEnabled(selection, node.nodeId)) {
      continue;
    }
    const selected = (selection.plugins[node.nodeId] ?? []).some((id) =>
      node.plugins.some((plugin) => plugin.id === id && plugin.eligible),
    );
    if (!selected) {
      names.push(node.name);
    }
  }
  return names;
}

/* ---------------- 节点折叠 ---------------- */

/**
 * 单个节点在这份预检里的更新判定：
 * - `updates`：至少一个候选确实要装、要升（未安装，或包内版本不同），
 *   或是预检没能确认兼容性（后端给了原因）需要人工核对；
 * - `current`：所有候选都可勾选、都已安装且包内版本与已安装版本一致，本次无需升级；
 * - `blocked`：存在不可勾选的候选（平台不匹配、策略、签名、断连、锚点冲突等），不能当作「无需更新」；
 * - `empty`：包内没有该节点的插件候选。
 * 只有 `current` 会被默认折叠；其余情况保持展开，避免把没查清的状态误报成已是最新。
 */
export type ReleaseNodeUpdateState = 'updates' | 'current' | 'blocked' | 'empty';

function pluginAlreadyCurrent(plugin: ReleasePluginCandidate): boolean {
  // 有原因说明预检没有排除风险（例如无法确认版本或依赖兼容性），不能算明确无需升级
  if ((plugin.reason ?? '').trim() !== '') {
    return false;
  }
  if (plugin.operation === 'install' || plugin.defaultSelected) {
    return false;
  }
  const installed = (plugin.currentVersion ?? '').trim();
  const target = plugin.version.trim();
  return installed !== '' && target !== '' && installed === target;
}

export function releaseNodeUpdateState(node: ReleaseNodeCandidate): ReleaseNodeUpdateState {
  if (node.plugins.length === 0) {
    return 'empty';
  }
  if (node.plugins.some((plugin) => !plugin.eligible)) {
    return 'blocked';
  }
  return node.plugins.every((plugin) => pluginAlreadyCurrent(plugin)) ? 'current' : 'updates';
}

/** 折叠时保留的核对依据：哪些插件、哪个版本已与节点一致（超过三项只列前三项） */
export function releaseNodeCurrentSummary(node: ReleaseNodeCandidate): string {
  const listed = node.plugins.slice(0, 3).map((plugin) => `${plugin.id} ${plugin.version.trim()}`);
  const more = node.plugins.length > listed.length ? ` 等 ${node.plugins.length} 个插件` : '';
  return `${listed.join('、')}${more}`;
}

/**
 * 「版本一致」节点的说明。只承诺版本号一致：不说同构建，
 * 也不暗示已经比较过 Linux 文件执行器（组合另行核对）。
 */
export function releaseNodeCurrentHint(node: ReleaseNodeCandidate): string {
  if (releaseNodeUpdateState(node) !== 'current') {
    return '';
  }
  return `包内 ${releaseNodeCurrentSummary(node)} 与节点已安装版本号一致，本次无需升级；默认折叠，展开可核对，或手动勾选同版本重建。`;
}

/** 有不可选候选时的说明：区分「部分不可选」和「全部不可选」，并指向具体原因 */
export function releaseNodeBlockedHint(node: ReleaseNodeCandidate, open: boolean): string {
  if (releaseNodeUpdateState(node) !== 'blocked') {
    return '';
  }
  const unavailable = node.plugins.length - selectablePlugins(node).length;
  if (unavailable === node.plugins.length) {
    return open
      ? '该节点本次没有可勾选的插件，原因见下方各行。'
      : '该节点本次没有可勾选的插件；展开可查看每个插件的原因。';
  }
  return open
    ? `该节点有 ${unavailable} 项候选不可选，原因见下方各行；可只勾选其余可用的插件。`
    : `该节点有 ${unavailable} 项候选不可选；展开可查看原因，或只勾选其余可用的插件。`;
}

export interface ReleaseNodeFoldState {
  /**
   * 折叠状态所属身份：预检编号、整包摘要与单/多节点目标。
   * 身份变化（换成新包或另一台节点）时不沿用旧的手动展开/折叠。
   */
  identity: string;
  /** 只记录用户手动改过的节点：true 为展开，false 为折叠 */
  open: Readonly<Record<string, boolean>>;
}

export function releaseFoldIdentity(
  options: ReleaseOptions,
  scope: ReleaseSelectionScope = {},
): string {
  return `${options.inspectionId}|${options.archiveSha256}|${(scope.lockedNodeId ?? '').trim()}`;
}

/**
 * 某个节点当前是否展开：同一份候选下沿用手动状态；
 * 重新读取候选只要身份没变就保留手工展开/折叠，换包或换目标则回到默认。
 */
export function releaseNodeOpen(
  fold: ReleaseNodeFoldState,
  identity: string,
  nodeId: string,
  defaultOpen: boolean,
): boolean {
  if (fold.identity !== identity) {
    return defaultOpen;
  }
  const override = fold.open[nodeId];
  return override === undefined ? defaultOpen : override;
}

export function toggleReleaseNodeOpen(
  fold: ReleaseNodeFoldState,
  identity: string,
  nodeId: string,
  currentOpen: boolean,
): ReleaseNodeFoldState {
  const open = fold.identity === identity ? { ...fold.open } : {};
  open[nodeId] = !currentOpen;
  return { identity, open };
}

/** 提交体里的节点清单：只含已启用且有勾选插件的节点，顺序沿用 options */
export function releaseSubmitNodes(
  options: ReleaseOptions | undefined,
  selection: ReleaseSelection,
  scope: ReleaseSelectionScope = {},
): ReleaseSubmitPayload['nodes'] {
  const nodes: ReleaseSubmitPayload['nodes'] = [];
  for (const node of releaseScopedNodes(options, scope)) {
    if (!isReleaseNodeEnabled(selection, node.nodeId)) {
      continue;
    }
    const selected = selection.plugins[node.nodeId] ?? [];
    const plugins: { id: string; snapshot: string }[] = [];
    for (const plugin of node.plugins) {
      if (!selected.includes(plugin.id) || !plugin.eligible) {
        continue;
      }
      if (plugin.snapshot.trim() === '') {
        continue;
      }
      plugins.push({ id: plugin.id, snapshot: plugin.snapshot });
    }
    if (plugins.length > 0) {
      nodes.push({ nodeId: node.nodeId, plugins });
    }
  }
  return nodes;
}

/** 选择指纹：确认期间重读候选时用来发现「用户确定的那一份选择已经变了」 */
export function releaseSelectionKey(selection: ReleaseSelection): string {
  const nodes = Object.keys(selection.plugins)
    .sort()
    .map((nodeId) => `${nodeId}:${[...(selection.plugins[nodeId] ?? [])].sort().join(',')}`)
    .filter((entry) => !entry.endsWith(':'));
  const enabled = [...selection.enabledNodes].sort().join(',');
  return `${selection.panel ? 'panel' : ''}|${enabled}|${nodes.join(';')}`;
}

/* ---------------- 提交体 ---------------- */

export function createReleaseConfirmationId(): string {
  return createConfirmationId();
}

export function isReleaseConfirmationId(value: string): boolean {
  return CONFIRMATION_PATTERN.test(value.trim().toLowerCase());
}

/**
 * 从输入框取原确认编号：去掉首尾空白、统一小写；格式不对返回 undefined。
 * 供「按原确认编号查看回执」这类重开入口使用，不改写用户的原始输入框内容。
 */
export function normalizeReleaseConfirmationId(value: string): string | undefined {
  const normalized = value.trim().toLowerCase();
  return CONFIRMATION_PATTERN.test(normalized) ? normalized : undefined;
}

export type ReleasePayloadResult =
  | { ok: true; payload: ReleaseSubmitPayload }
  | { ok: false; reason: string };

/**
 * 组装提交体：只带已勾选且仍可勾选的目标，顺序沿用 options 原顺序。
 * 面板快照与插件快照都必须存在，否则宁可不提交，也不让后端猜测版本。
 */
export function buildReleaseSubmitPayload(
  options: ReleaseOptions | undefined,
  selection: ReleaseSelection,
  confirmationId: string,
  scope: ReleaseSelectionScope = {},
): ReleasePayloadResult {
  if (options === undefined) {
    return { ok: false, reason: '候选清单尚未读取，无法提交。请重新读取预检结果。' };
  }
  const normalized = confirmationId.trim().toLowerCase();
  if (!CONFIRMATION_PATTERN.test(normalized)) {
    return { ok: false, reason: '确认编号格式不正确，无法提交。请刷新页面后重新确认。' };
  }
  const nodes: ReleaseSubmitPayload['nodes'] = [];
  for (const node of releaseScopedNodes(options, scope)) {
    if (!isReleaseNodeEnabled(selection, node.nodeId)) {
      continue;
    }
    const selected = selection.plugins[node.nodeId] ?? [];
    const plugins: { id: string; snapshot: string }[] = [];
    for (const plugin of node.plugins) {
      if (!selected.includes(plugin.id)) {
        continue;
      }
      if (!plugin.eligible) {
        return {
          ok: false,
          reason: `${node.name} 的 ${plugin.id} 当前不可勾选${plugin.reason === undefined ? '' : `（${plugin.reason}）`}，请取消勾选后重试。`,
        };
      }
      if (plugin.snapshot.trim() === '') {
        return {
          ok: false,
          reason: `${node.name} 的 ${plugin.id} 缺少预检快照，请重新读取候选后再确认。`,
        };
      }
      plugins.push({ id: plugin.id, snapshot: plugin.snapshot });
    }
    if (plugins.length > 0) {
      nodes.push({ nodeId: node.nodeId, plugins });
    }
  }

  const wantsPanel = selection.panel;
  if (!wantsPanel && nodes.length === 0) {
    const empty = releaseEmptyEnabledNodes(selection, options, scope);
    if (empty.length > 0) {
      return {
        ok: false,
        reason: `${empty.join('、')} 已纳入本次升级，但还没有勾选任何插件。请选择要更新的插件，或取消纳入这些节点。`,
      };
    }
    return { ok: false, reason: '还没有勾选任何目标。请纳入至少一个节点并勾选插件，或勾选面板后再确认。' };
  }
  if (wantsPanel) {
    if (!options.panel.available) {
      return { ok: false, reason: '面板当前不可更新，请取消面板勾选后重试。' };
    }
    if (options.panel.snapshot.trim() === '') {
      return { ok: false, reason: '面板候选缺少预检快照，请重新读取候选后再确认。' };
    }
  }

  return {
    ok: true,
    payload: {
      confirmationId: normalized,
      archiveSha256: options.archiveSha256,
      nodes,
      ...(wantsPanel ? { panelSnapshot: options.panel.snapshot.trim() } : {}),
    },
  };
}

/* ---------------- 展示口径 ---------------- */

export interface ReleaseToneMeta {
  label: string;
  tone: UpgradeTone;
}

const RELEASE_STATUS_META: Record<string, { label: string; tone: UpgradeTone; description: string }> = {
  pending: {
    label: '进行中',
    tone: 'blue',
    description: '面板已记录本次确认，正按节点插件、文件组件组合、面板的顺序推进。',
  },
  succeeded: {
    label: '已完成',
    tone: 'green',
    description: '所选节点与面板的更新都已成功或已确证无需更新。',
  },
  failed: {
    label: '失败',
    tone: 'red',
    description: '至少一个目标失败；其它已成功的项保持结果，回滚与重发需手动操作。',
  },
  needsreview: {
    label: '待人工核对',
    tone: 'amber',
    description: '结果无法自动确认。请按原确认编号核对节点与面板实际状态，不要重复提交。',
  },
};

export function releaseStatusMeta(status: string): { label: string; tone: UpgradeTone; description: string } {
  const known = RELEASE_STATUS_META[status.trim().toLowerCase()];
  if (known !== undefined) {
    return known;
  }
  return {
    label: status.trim() === '' ? '未知状态' : status.trim(),
    tone: 'grey',
    description: '服务端返回了未识别的状态，页面不推测结果。',
  };
}

const STEP_STATUS_META: Record<string, ReleaseToneMeta & { description: string }> = {
  waiting: {
    label: '等待前置阶段',
    tone: 'grey',
    description: '还没有轮到这一阶段；面板会在前置阶段结束后自动推进。',
  },
  pending: {
    label: '等待浏览器上传',
    tone: 'amber',
    description: '需要本页把原签名子包上传到该节点后才会继续。',
  },
  uploading: {
    label: '正在接收上传',
    tone: 'blue',
    description: '节点或面板已经认领这次上传，页面只按原编号读取，不重复上传。',
  },
  preparing: {
    label: '正在准备',
    tone: 'blue',
    description: '节点正在校验收到的子包并准备应用。',
  },
  applying: { label: '正在应用', tone: 'blue', description: '节点正在应用本次更新。' },
  succeeded: { label: '已完成', tone: 'green', description: '该阶段已确认成功。' },
  updated: { label: '已更新', tone: 'green', description: '该组件已更新到包内版本。' },
  alreadycurrent: {
    label: '已是该版本',
    tone: 'grey',
    description: '该组件已与包内版本一致，无需更新。',
  },
  failed: { label: '失败', tone: 'red', description: '该阶段失败，页面重试需手动操作。' },
  rolledback: { label: '已回退', tone: 'amber', description: '该阶段已回退到原版本。' },
  notsubmitted: { label: '未提交', tone: 'grey', description: '该阶段还没有被提交到节点。' },
  needsreview: {
    label: '待人工核对',
    tone: 'amber',
    description: '该阶段结果不明，请按原编号核对，不要重新上传或重新提交。',
  },
  skipped: { label: '无需更新', tone: 'grey', description: '该阶段确认无需执行。' },
  expired: { label: '上传已过期', tone: 'amber', description: '上传票据已过期，需要重新预检后按新编号重试。' },
};

export function releaseStepStatusMeta(status: string): ReleaseToneMeta & { description: string } {
  const known = STEP_STATUS_META[status.trim().toLowerCase()];
  if (known !== undefined) {
    return known;
  }
  const trimmed = status.trim();
  return {
    label: trimmed === '' ? '未知状态' : trimmed,
    tone: 'grey',
    description: '服务端返回了未识别的阶段状态，页面不推测进度。',
  };
}

export function releaseStepKindLabel(kind: string): string {
  return kind === 'fileComponents' ? '文件组件组合' : '节点插件';
}

export function releasePluginMeta(candidate: ReleasePluginCandidate): ReleaseToneMeta {
  if (!candidate.eligible) {
    return { label: '不可选', tone: 'grey' };
  }
  if (candidate.operation === 'install') {
    return { label: '可安装', tone: 'violet' };
  }
  if (candidate.operation === 'upgrade') {
    return { label: '可升级', tone: 'green' };
  }
  return { label: '可选', tone: 'blue' };
}

export function releasePanelMeta(candidate: ReleasePanelCandidate): ReleaseToneMeta {
  if (candidate.available) {
    return { label: '可更新', tone: 'green' };
  }
  return { label: '不可更新', tone: candidate.compatible ? 'grey' : 'red' };
}

/** 候选项的版本展示：当前版本与包内版本一致时只写一个 */
export function releaseVersionText(currentVersion: string | undefined, version: string): string {
  const current = (currentVersion ?? '').trim();
  const target = version.trim();
  if (current === '') {
    return target === '' ? '未返回' : target;
  }
  if (target === '' || target === current) {
    return current;
  }
  return `${current} → ${target}`;
}

export interface ReleaseSummary {
  succeeded: number;
  failed: number;
  needsReview: number;
  pendingUpload: number;
  active: number;
  waiting: number;
  total: number;
  panelStatus?: string;
}

const STEP_SUCCEEDED = new Set(['succeeded', 'updated', 'alreadycurrent', 'skipped']);

export function releaseSummary(record: ReleaseRecord): ReleaseSummary {
  const summary: ReleaseSummary = {
    succeeded: 0,
    failed: 0,
    needsReview: 0,
    pendingUpload: 0,
    active: 0,
    waiting: 0,
    total: record.steps.length,
  };
  for (const step of record.steps) {
    const status = step.status.trim().toLowerCase();
    if (STEP_SUCCEEDED.has(status)) {
      summary.succeeded += 1;
    } else if (status === 'failed') {
      summary.failed += 1;
    } else if (status === 'needsreview') {
      summary.needsReview += 1;
    } else if (status === 'pending') {
      summary.pendingUpload += 1;
    } else if (status === 'waiting' || status === 'notsubmitted') {
      summary.waiting += 1;
    } else {
      summary.active += 1;
    }
  }
  if (record.panel !== undefined) {
    summary.panelStatus = record.panel.status;
  }
  return summary;
}

export function isTerminalReleaseStatus(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return normalized === 'succeeded' || normalized === 'failed' || normalized === 'needsreview';
}

export const RELEASE_POLL_MS = 3_000;

/** 轮询退避：连续失败时逐步放宽，最多 15 秒；拿到回执后调用方重置 */
export function releaseRetryDelay(attempt: number): number | undefined {
  if (attempt <= 0) {
    return undefined;
  }
  if (attempt > 20) {
    return undefined;
  }
  return Math.min(RELEASE_POLL_MS * 2 ** Math.min(attempt, 3), 15_000);
}

export function releaseSubmitHint(status: number): string {
  switch (status) {
    case 401:
      return '登录状态已失效，请重新登录后按原确认编号核对';
    case 403:
      return '仅允许超级管理使用同源 Cookie 会话确认，API Key 或异源请求不能确认升级';
    case 404:
      return '预检不存在、已过期或不属于当前账号，本次确认没有记录';
    case 409:
      return '该包当前不可提交，或已有升级在途';
    case 422:
      return '候选目标与预检结果不一致，请重新读取候选后再确认';
    case 503:
      return '面板任务队列不可用，本次确认没有记录';
    default:
      return '';
  }
}

export type ReleaseSubmitOutcome = 'rejected' | 'uncertain';

/** 明确未受理的状态可以直接重试；其余（断连、超时、5xx）只能按原编号核对 */
export function classifyReleaseSubmitStatus(status: number): ReleaseSubmitOutcome {
  switch (status) {
    case 400:
    case 401:
    case 403:
    case 404:
    case 405:
    case 409:
    case 413:
    case 415:
    case 422:
    case 429:
      return 'rejected';
    default:
      return 'uncertain';
  }
}

/* ---------------- 切片上传 ---------------- */

export interface SliceBounds {
  start: number;
  end: number;
}

/** 把服务端给的字节区间落到实际文件上；越界时不猜测、不截断 */
export function sliceBoundsOf(slice: DistributionSlice, fileSize: number): SliceBounds | undefined {
  if (!Number.isInteger(slice.offset) || !Number.isInteger(slice.size)) {
    return undefined;
  }
  if (slice.offset < 0 || slice.size <= 0) {
    return undefined;
  }
  const end = slice.offset + slice.size;
  if (!Number.isFinite(fileSize) || fileSize <= 0 || end > fileSize) {
    return undefined;
  }
  return { start: slice.offset, end };
}

/** 只切区间，不读入内存：返回的 Blob 可交给 fetch/节点直传 */
export function sliceArchive(file: Blob, slice: DistributionSlice): Blob | undefined {
  const bounds = sliceBoundsOf(slice, file.size);
  return bounds === undefined ? undefined : file.slice(bounds.start, bounds.end);
}

export type ArchiveSliceKind = 'main' | 'fileComponents';

/** 某个阶段该上传哪一段原件：插件阶段用 main，Linux 文件组件组合用 fileComponents */
export function stepSliceKind(step: ReleaseStep): ArchiveSliceKind {
  return step.kind === 'fileComponents' ? 'fileComponents' : 'main';
}

export function sliceForKind(
  distribution: { main: DistributionSlice; fileComponents?: DistributionSlice },
  kind: ArchiveSliceKind,
): DistributionSlice | undefined {
  return kind === 'fileComponents' ? distribution.fileComponents : distribution.main;
}

export interface StepUploadPlan {
  blob: Blob;
  sha256: string;
  size: number;
  /** true 表示入参已经是该区间的子包本身，不再二次切片 */
  alreadySliced: boolean;
}

/**
 * 计算某个阶段要上传的字节：入参通常是本次选择的完整发行包，按 `distribution` 区间切片；
 * 若入参本身就是同一子包（大小一致），直接使用。区间越界时返回原因，不做截断上传。
 */
export function stepUploadPlan(
  distribution: { main: DistributionSlice; fileComponents?: DistributionSlice },
  step: ReleaseStep,
  file: Blob,
): { ok: true; plan: StepUploadPlan } | { ok: false; reason: string } {
  const kind = stepSliceKind(step);
  const slice = sliceForKind(distribution, kind);
  if (slice === undefined) {
    return {
      ok: false,
      reason:
        kind === 'fileComponents'
          ? '本次发行包没有提供文件组件组合的原签名子包，无法上传到该节点。请在 Linux 本机安装入口或离线包中更新文件组件。'
          : '本次发行包缺少要上传的原签名子包区间，无法上传。请重新预检后再试。',
    };
  }
  if (file.size === slice.size) {
    return {
      ok: true,
      plan: { blob: file, sha256: slice.sha256, size: slice.size, alreadySliced: true },
    };
  }
  const bounds = sliceBoundsOf(slice, file.size);
  if (bounds === undefined) {
    return {
      ok: false,
      reason: `所选文件大小 ${file.size} 字节与本次发行包记录不符，无法按 ${slice.offset}+${slice.size} 取原签名子包。请重新选择本次预检对应的完整发行包。`,
    };
  }
  return {
    ok: true,
    plan: {
      blob: file.slice(bounds.start, bounds.end),
      sha256: slice.sha256,
      size: slice.size,
      alreadySliced: false,
    },
  };
}

/** 只有未领票、未过期、还没进入接收阶段的阶段才由浏览器上传 */
export function canUploadStep(step: ReleaseStep, now: number): boolean {
  if (step.status.trim().toLowerCase() !== 'pending') {
    return false;
  }
  if ((step.batchId ?? '').trim() === '') {
    return false;
  }
  if ((step.uploadId ?? '').trim() !== '') {
    return false;
  }
  const deadline = (step.deadline ?? '').trim();
  if (deadline !== '') {
    const at = Date.parse(deadline);
    if (Number.isNaN(at)) {
      // 时间无法解析时按票据接口自身的时效判断，不在页面猜
      return true;
    }
    return at > now;
  }
  return true;
}

export function stepsAwaitingUpload(record: ReleaseRecord, now: number): ReleaseStep[] {
  return record.steps.filter((step) => canUploadStep(step, now));
}

/** 页面上还有要上传的阶段，但当前没有可用的原发行包文件 */
export function needsArchiveFile(record: ReleaseRecord, now: number): boolean {
  return stepsAwaitingUpload(record, now).length > 0;
}

export interface DeferredReleaseStart {
  /** 取消尚未触发的启动；已经触发后再调用无副作用（真正离开由页面 abort 在途上传） */
  cancel: () => void;
}

/**
 * 自动续传延后一拍启动。React StrictMode 会把首次 setup 的 cleanup 立刻执行一次，
 * 立即启动会在那次「假卸载」里被作废，票据却已经被领取；
 * 延后到 cleanup 之后再启动，只有真正留下的那次才会领票并上传。
 * 真正离开页面时先取消这次启动，再由页面 abort 在途上传，不重发已领票的上传。
 */
export function deferReleaseUploadStart(
  start: () => void,
  schedule: (run: () => void) => unknown,
  cancelScheduled: (handle: unknown) => void,
): DeferredReleaseStart {
  let settled = false;
  const handle = schedule(() => {
    if (settled) {
      return;
    }
    settled = true;
    start();
  });
  return {
    cancel() {
      if (settled) {
        return;
      }
      settled = true;
      cancelScheduled(handle);
    },
  };
}

export function stepDeadlineExpired(step: ReleaseStep, now: number): boolean {
  const deadline = (step.deadline ?? '').trim();
  if (deadline === '') {
    return false;
  }
  const at = Date.parse(deadline);
  return !Number.isNaN(at) && at <= now;
}

export type TicketFailureScope = 'session' | 'node';

/**
 * 领票失败的处置范围。只有登录会话或权限失效才停下所有目标：
 * 单个节点的票据问题（批次查不到、限流、5xx、地址不可用）只锁该节点，其它已确认节点继续。
 */
export function ticketFailureScope(status: number): TicketFailureScope {
  return status === 401 || status === 403 ? 'session' : 'node';
}

/* ---------------- Agent 本体（独立确认） ---------------- */

export interface AgentUploadFile {
  file: File;
  sha256: string;
  size: number;
  sliced: boolean;
}

export interface AgentUploadUnavailable {
  reason: string;
}

/**
 * Agent 本体仍走既有独立确认接口，节点收到的是外层包的 main 切片。
 * 已由本页切好的子包直接沿用；否则按区间切一份新的 File，名字只用于展示。
 */
export function agentUploadFile(
  archive: File,
  distribution: { main: DistributionSlice } | undefined,
  archiveSha256: string,
): AgentUploadFile | AgentUploadUnavailable {
  if (distribution === undefined) {
    const sha = normalizeSha256(archiveSha256);
    if (!SHA256_PATTERN.test(sha)) {
      return { reason: '没有可核对的整包摘要，无法为该节点准备上传文件。请重新预检。' };
    }
    return { file: archive, sha256: sha, size: archive.size, sliced: false };
  }
  const { main } = distribution;
  if (archive.size === main.size) {
    return { file: archive, sha256: main.sha256, size: main.size, sliced: false };
  }
  const bounds = sliceBoundsOf(main, archive.size);
  if (bounds === undefined) {
    return {
      reason: `所选文件大小 ${archive.size} 字节与本次发行包记录不符，无法取出节点程序子包。请重新选择本次预检对应的完整发行包。`,
    };
  }
  const blob = archive.slice(bounds.start, bounds.end);
  const name = archive.name.trim() === '' ? 'gsm-main-slice' : `${archive.name}.main-slice`;
  return {
    file: new File([blob], name, { type: archive.type }),
    sha256: main.sha256,
    size: main.size,
    sliced: true,
  };
}

/* ---------------- 本地恢复记录 ---------------- */

export const RELEASE_SUBMISSION_KEY = 'gsm.system-upgrade.release';

export interface ReleaseSubmissionRecord {
  confirmationId: string;
  inspectionId: string;
  archiveSha256: string;
  size: number;
  createdAt: number;
}

export function isReleaseSubmissionRecord(value: unknown): value is ReleaseSubmissionRecord {
  const record = asRecord(value);
  if (record === undefined) {
    return false;
  }
  const confirmationId = text(record.confirmationId).toLowerCase();
  const inspectionId = text(record.inspectionId);
  const archiveSha256 = sha256Of(record.archiveSha256);
  const size = integer(record.size);
  const createdAt = record.createdAt;
  return (
    CONFIRMATION_PATTERN.test(confirmationId) &&
    inspectionId !== '' &&
    archiveSha256 !== undefined &&
    size !== undefined &&
    size > 0 &&
    typeof createdAt === 'number' &&
    Number.isFinite(createdAt)
  );
}

/** 提交前先落盘原确认编号：即使请求失败或页面关闭，也能按原编号只读核对 */
export function storeReleaseSubmission(record: ReleaseSubmissionRecord): void {
  try {
    window.sessionStorage.setItem(RELEASE_SUBMISSION_KEY, JSON.stringify(record));
  } catch {
    // 存储被禁用时仍可在本次实例内继续，只是刷新后不能自动打开结果页
  }
}

export function readReleaseSubmission(): ReleaseSubmissionRecord | undefined {
  try {
    const raw = window.sessionStorage.getItem(RELEASE_SUBMISSION_KEY);
    if (raw === null) {
      return undefined;
    }
    const parsed: unknown = JSON.parse(raw);
    return isReleaseSubmissionRecord(parsed)
      ? {
          confirmationId: parsed.confirmationId.trim().toLowerCase(),
          inspectionId: parsed.inspectionId.trim(),
          archiveSha256: normalizeSha256(parsed.archiveSha256),
          size: parsed.size,
          createdAt: parsed.createdAt,
        }
      : undefined;
  } catch {
    return undefined;
  }
}

export function clearReleaseSubmission(): void {
  try {
    window.sessionStorage.removeItem(RELEASE_SUBMISSION_KEY);
  } catch {
    // 清除失败只会多保留一条本地记录，不影响按编号核对
  }
}
