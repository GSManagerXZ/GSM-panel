/**
 * 系统升级的只读预检接口，以及预检之后的面板自升级、节点 Agent 升级接口。
 * 上传由面板后台分析；确认只提交一次，之后一律按原预检编号或批次编号读取持久回执。
 * 浏览器按节点票据将原 File 直传到节点或通过面板代理上传。
 * 独立插件支持多选：目标查询用 componentIds 逗号拼接，确认只提交组件数组与逐节点首装组件。
 */
import { ApiError, SESSION_EXPIRED_EVENT, extractErrorReason, requestJson } from './http';
import { beginRequestProgress, trackRequestProgress } from '../lib/requestProgress';
import {
  APPLICATIONS_PATH,
  INSPECTION_PATH,
  applicationPath,
  applyPath,
  classifyApplyStatus,
  parsePanelUpgradeApplication,
} from '../lib/systemUpgrade';
import {
  NODE_APPLICATIONS_PATH,
  classifyNodeApplicationSubmitStatus,
  nodeApplicationPath,
  nodeApplicationPayload,
  nodeApplicationSubmitHint,
  nodeApplicationsPath,
  nodeTargetsPath,
  nodeTicketPath,
  nodeUploadedPath,
  parseNodeApplicationBatch,
  parseNodeApplicationList,
  parseNodeTargets,
  parseNodeUploadTicket,
  type NodeSubmissionRecord,
  type NodeUploadTarget,
} from '../lib/systemUpgradeNode';
import {
  PLUGIN_SIGNING_CHALLENGE_PATH,
  PLUGIN_SIGNING_POLICY_PATH,
  parsePluginSigningChallenge,
  parsePluginSigningPolicy,
  pluginSigningChallengeDeletePath,
} from '../lib/pluginSigning';
import {
  RELEASE_PATH,
  classifyReleaseSubmitStatus,
  parseReleaseOptions,
  parseReleaseRecord,
  releaseOptionsPath,
  releaseStatusPath,
  releaseSubmitHint,
  releaseSubmitPath,
} from '../lib/releaseUpgrade';

export {
  APPLICATIONS_PATH,
  INSPECTION_PATH,
  NODE_APPLICATIONS_PATH,
  PLUGIN_SIGNING_POLICY_PATH,
  RELEASE_PATH,
  applicationPath,
  applyPath,
  nodeApplicationPath,
  nodeApplicationsPath,
  nodeTargetsPath,
  nodeTicketPath,
  nodeUploadedPath,
  releaseOptionsPath,
  releaseStatusPath,
  releaseSubmitPath,
};

/** 与面板发行校验上限一致：压缩包 1 GiB */
export const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
export const MAX_ARCHIVE_LABEL = '1 GiB';

export type InspectionStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'interrupted';

export type SignatureStatus = 'absent' | 'present_unverified' | 'verified';

/**
 * 节点侧独立签名判定。与 Panel 自更新用的 signatureStatus 分开：
 * 只有 verified，或面板已开启未签名例外时的 absent，才允许继续判断节点资格。
 */
export type NodeSignatureStatus =
  | 'verified'
  | 'absent'
  | 'untrusted'
  | 'invalid'
  | 'trust_unavailable';

/** 面板级插件签名策略；节点锁与节点例外仍由目标列表的 reason 说明。 */
export type PluginSigningDisabledReason =
  | 'offlineOnly'
  | 'deploymentPolicy'
  | 'policyUnavailable'
  | 'trustUnavailable';

export interface PluginSigningPolicy {
  allowUnsigned: boolean;
  canEnableUnsigned: boolean;
  disabledReason?: PluginSigningDisabledReason;
  trustedKeyId?: string;
}

export interface PluginSigningChallenge {
  challengeId: string;
  /** 服务端要求的最短等待毫秒数；页面只能按它保守等待，不能提前写入。 */
  waitMs: number;
  /** 一次性确认的过期时刻，UTC。 */
  expiresAt: string;
}

export interface PluginSigningPolicyUpdate {
  allowUnsigned: boolean;
  challengeId?: string;
}

export type NodeComponentKind = 'agent' | 'plugin';

export type AuxiliaryComponentKind = 'devClient' | 'fileExecutor';

export interface ComponentDependency {
  id: string;
  /** IPC 兼容主版本；接口未给出时不显示数值 */
  ipcMajor?: number;
}

export interface NodeComponent {
  id: string;
  kind: NodeComponentKind;
  version: string;
  dependencies: ComponentDependency[];
}

export interface AuxiliaryComponent {
  id: string;
  kind: AuxiliaryComponentKind;
  version: string;
  dependencies: ComponentDependency[];
}

/** 包内面板与当前面板的对照；版本相同不代表构建相同 */
export interface PanelPreview {
  version: string;
  panelSchema: number;
  currentVersion: string;
  currentSchema: number;
  currentOS: string;
  currentArch: string;
  compatible: boolean;
  mismatches: string[];
}

export interface InspectionResult {
  archiveSha256: string;
  targetOS: string;
  targetArch: string;
  manifestVersion: number;
  /** Panel 自更新使用的签名判定；节点侧另看 nodeSignatureStatus。 */
  signatureStatus: SignatureStatus;
  /** 节点组件使用的独立签名判定；接口可能省略，省略时以目标节点资格为准。 */
  nodeSignatureStatus?: NodeSignatureStatus;
  /** 节点签名验证通过时的作者 Key ID；不是公钥正文。 */
  nodeSigningKeyId?: string;
  /** 只有为 true 时才允许确认应用；拒绝原因见 applyUnavailableReason */
  applyAvailable: boolean;
  applyUnavailableReason?: string;
  upgradeable: boolean;
  panel?: PanelPreview;
  nodeComponents: NodeComponent[];
  auxiliaryComponents: AuxiliaryComponent[];
  /**
   * 外层完整发行包内嵌的原签名子包区间。存在即表示这次上传的是完整发行包，
   * 面板与节点插件候选走 release-options/release，旧包没有该字段仍走原流程。
   */
  distribution?: ReleaseDistribution;
}

export interface Inspection {
  inspectionId: string;
  taskId: number;
  status: InspectionStatus;
  /** 0-100 */
  progress: number;
  message: string;
  /** 失败或中断时的可展示原因；接口可能省略 */
  error?: string;
  createdAt: string;
  updatedAt: string;
  /** 分析成功时才有结构化预览 */
  result?: InspectionResult;
}

export interface InspectionReceipt {
  inspectionId: string;
  taskId: number;
}

export interface UploadProgress {
  loaded: number;
  total: number;
}

/** 逐节点的操作意图；多选时 mixed 表示只缺失部分所选组件 */
export type NodeTargetOperation = 'install' | 'upgrade' | 'mixed';

/** 只读节点目标：是否可选由后端按节点身份、在线状态与包策略判断 */
export interface NodeTarget {
  nodeId: string;
  name: string;
  eligible: boolean;
  uploadTransport?: NodeUploadTarget['mode'];
  operation?: NodeTargetOperation;
  /** 本次首次安装的组件；单选且只升级时可省略 */
  installComponentIds?: string[];
  /** 不可选原因必须展示，不依赖悬停 */
  reason?: string;
  /** 合格目标的附加更新提示（如镜像节点换镜像会覆盖手工插件）；不参与资格与提交 */
  updateNotice?: string;
  os?: string;
  arch?: string;
  agentVersion?: string;
}

export interface NodeTargetsResponse {
  /** 多选时为排序后加号拼接的组件集合 */
  componentId: string;
  componentIds: string[];
  archiveSha256: string;
  /** 服务端记录的压缩包大小（字节） */
  size: number;
  targets: NodeTarget[];
}

/** 批次内单个节点的回执；IDs 是原上传/任务编号，只作参考 */
export interface NodeApplicationTarget {
  nodeId: string;
  name: string;
  status: string;
  operation?: NodeTargetOperation;
  /** 该节点本次首次安装的组件；没有首装时省略 */
  installComponentIds?: string[];
  message?: string;
  uploadId?: string;
  prepareTaskId?: string | number;
  applyTaskId?: string | number;
}

export interface NodeApplicationBatch {
  /** 多选时为排序后加号拼接的组件集合 */
  componentId: string;
  componentIds: string[];
  id: string;
  inspectionId: string;
  archiveSha256: string;
  size: number;
  createdAt: string;
  targets: NodeApplicationTarget[];
}

export interface NodeUploadTicket {
  uploadId: string;
  transport?: NodeUploadTarget['mode'];
  /** 单次上传地址；页面只在本轮 PUT 内使用，不保存、不展示、不打印 */
  url: string;
  expiresAt: string;
}

/* ---------- 完整发行包：一次选择、按节点候选确认 ---------- */

/** 内嵌原签名子包的字节区间；浏览器按 File.slice 取原字节，不把整包读进内存 */
export interface DistributionSlice {
  offset: number;
  size: number;
  sha256: string;
}

export interface ReleaseDistribution {
  /** 节点程序与插件使用的原件区间 */
  main: DistributionSlice;
  /** Linux 文件组件组合（file.manager + 执行器）的原签名子包区间 */
  fileComponents?: DistributionSlice;
}

export type ReleasePluginOperation = 'install' | 'upgrade';

/** 逐节点插件候选；eligible=false 时只展示原因，不能勾选 */
export interface ReleasePluginCandidate {
  id: string;
  version: string;
  currentVersion?: string;
  eligible: boolean;
  reason?: string;
  /** 合格目标的附加更新提示（如镜像节点换镜像会覆盖手工插件）；不参与选择与提交 */
  updateNotice?: string;
  operation?: ReleasePluginOperation;
  /** 由后端按「已安装、严格更低、预检通过」判定，前端只照它初始化勾选 */
  defaultSelected: boolean;
  /** 提交时必须原样带回的预检快照 */
  snapshot: string;
}

export interface ReleaseNodeCandidate {
  nodeId: string;
  name: string;
  os?: string;
  arch?: string;
  agentVersion?: string;
  plugins: ReleasePluginCandidate[];
}

export interface ReleasePanelCandidate {
  currentVersion: string;
  version: string;
  available: boolean;
  /** 可信、兼容且版本更高时由后端置为 true */
  defaultSelected: boolean;
  compatible: boolean;
  signatureStatus: string;
  reason?: string;
  snapshot: string;
}

export interface ReleaseOptions {
  inspectionId: string;
  archiveSha256: string;
  size: number;
  main: DistributionSlice;
  fileComponents?: DistributionSlice;
  panel: ReleasePanelCandidate;
  nodes: ReleaseNodeCandidate[];
}

export type ReleaseStepKind = 'plugins' | 'fileComponents';
export type ReleaseStatus = 'pending' | 'succeeded' | 'failed' | 'needsReview';

/**
 * 单个节点的阶段回执。status 由服务端推进：waiting 未到阶段、pending 等待浏览器上传、
 * uploading 已认领上传，其后为执行状态；回执才是结果证据。
 */
export interface ReleaseStep {
  kind: ReleaseStepKind;
  nodeId: string;
  name: string;
  componentIds: string[];
  status: string;
  message?: string;
  batchId?: string;
  uploadId?: string;
  /** 契约中为字符串形式的任务编号 */
  prepareTaskId?: string;
  applyTaskId?: string;
  deadline?: string;
}

export interface ReleasePanelProgress {
  version: string;
  status: string;
  message?: string;
}

/** release 回执（POST 与 GET 同形）；面板由后端在所有节点完成后自动交接 */
export interface ReleaseRecord {
  id: string;
  inspectionId: string;
  archiveSha256: string;
  size: number;
  status: string;
  message?: string;
  main: DistributionSlice;
  fileComponents?: DistributionSlice;
  steps: ReleaseStep[];
  panel?: ReleasePanelProgress;
}

/** 一次提交的面板与节点插件目标；Agent 本体不在该请求内 */
export interface ReleaseSubmitPayload {
  confirmationId: string;
  archiveSha256: string;
  nodes: { nodeId: string; plugins: { id: string; snapshot: string }[] }[];
  /** 存在即同时更新面板 */
  panelSnapshot?: string;
}

/** 确认后的持久执行状态；只有回执能证明结果，重连不代表成功 */
export type PanelUpgradeStatus = 'pending' | 'succeeded' | 'failed' | 'rolled_back' | 'recovery_required';

export interface PanelUpgradeApplication {
  id: string;
  archiveSha256: string;
  version: string;
  /** 契约为 PanelUpgradeStatus；未识别值原样显示，不推测结果 */
  status: string;
  message?: string;
}

/**
 * 确认升级失败。outcome 为 rejected 表示后端明确没有受理这次确认；
 * uncertain 表示请求可能已经记下确认（网络中断、超时、5xx），只能按原编号核对。
 */
export class PanelApplyError extends Error {
  readonly status: number;
  readonly outcome: 'rejected' | 'uncertain';

  constructor(message: string, detail: { status: number; outcome: 'rejected' | 'uncertain' }) {
    super(message);
    this.name = 'PanelApplyError';
    this.status = detail.status;
    this.outcome = detail.outcome;
  }
}

/**
 * 创建节点升级批次失败。rejected 表示后端明确没有受理，可以清除本地确认记录；
 * uncertain 表示请求可能已经到达面板，只能按原确认编号重试或查批次列表。
 */
export class NodeApplicationError extends Error {
  readonly status: number;
  readonly outcome: 'rejected' | 'uncertain';

  constructor(message: string, detail: { status: number; outcome: 'rejected' | 'uncertain' }) {
    super(message);
    this.name = 'NodeApplicationError';
    this.status = detail.status;
    this.outcome = detail.outcome;
  }
}

/**
 * 提交完整发行包升级失败。rejected 表示后端明确没有受理，可按新编号重新确认；
 * uncertain 表示请求可能已经记录确认，只能按原确认编号核对，绝不重复提交。
 */
export class ReleaseSubmitError extends Error {
  readonly status: number;
  readonly outcome: 'rejected' | 'uncertain';

  constructor(message: string, detail: { status: number; outcome: 'rejected' | 'uncertain' }) {
    super(message);
    this.name = 'ReleaseSubmitError';
    this.status = detail.status;
    this.outcome = detail.outcome;
  }
}

/** 领取节点上传票据失败；票据可能已经签发，因此 uncertain 时不能自动重签。 */
export class NodeUploadTicketError extends Error {
  readonly status: number;
  readonly outcome: 'rejected' | 'uncertain';

  constructor(message: string, detail: { status: number; outcome: 'rejected' | 'uncertain' }) {
    super(message);
    this.name = 'NodeUploadTicketError';
    this.status = detail.status;
    this.outcome = detail.outcome;
  }
}

/** 节点上传返回非 2xx；reason 已去掉响应正文里的多余内容。 */
export class NodeUploadHttpError extends Error {
  readonly status: number;
  readonly reason: string;

  constructor(status: number, reason: string) {
    super(`节点上传返回 ${status}${reason.trim() === '' ? '' : `（${reason.trim()}）`}`);
    this.name = 'NodeUploadHttpError';
    this.status = status;
    this.reason = reason.trim();
  }
}

/**
 * 上传阶段的失败。uncertain 表示面板可能已经收下这个包：
 * 此时不能直接重传，必须先到任务中心核对，避免重复预检。
 */
export class InspectionUploadError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly uncertain: boolean;

  constructor(message: string, detail: { status: number; retryable: boolean; uncertain: boolean }) {
    super(message);
    this.name = 'InspectionUploadError';
    this.status = detail.status;
    this.retryable = detail.retryable;
    this.uncertain = detail.uncertain;
  }
}

function parseReceipt(body: string): InspectionReceipt | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== 'object' || parsed === null) {
      return undefined;
    }
    const record = parsed as Record<string, unknown>;
    const inspectionId = typeof record.inspectionId === 'string' ? record.inspectionId.trim() : '';
    const taskId =
      typeof record.taskId === 'number' && Number.isInteger(record.taskId) && record.taskId > 0
        ? record.taskId
        : undefined;
    if (inspectionId === '' || taskId === undefined) {
      return undefined;
    }
    return { inspectionId, taskId };
  } catch {
    return undefined;
  }
}

function uncertainReceipt(message: string, status: number): InspectionUploadError {
  return new InspectionUploadError(message, { status, retryable: false, uncertain: true });
}

/** 后端通常已在 error 字段给出中文原因；反向代理直接返回 4xx/5xx 时补一句可行动说明 */
function statusHint(status: number): string {
  switch (status) {
    case 403:
      return '仅超级管理可上传，或请求来源校验失败';
    case 408:
      return '上传超时，归档未入队';
    case 409:
      return '已有归档接收或分析正在进行';
    case 413:
      return '请求或压缩包超过 1 GiB 上限';
    case 415:
      return '请求必须使用 multipart/form-data';
    case 503:
      return '面板任务队列不可用，归档未入队';
    case 507:
      return '私有暂存或磁盘空间不足，归档未入队';
    default:
      return '';
  }
}

/** 后端明确返回“归档未入队”的状态；其余 HTTP 错误可能发生在服务端已收包之后，按不确定处理 */
function isExplicitlyNotQueued(status: number): boolean {
  return (
    status === 400 ||
    status === 401 ||
    status === 403 ||
    status === 408 ||
    status === 409 ||
    status === 413 ||
    status === 415 ||
    status === 429 ||
    status === 503 ||
    status === 507
  );
}

/**
 * 用 XHR 提交 multipart 上传，才能拿到真实的字节进度。
 * 浏览器自动设置 boundary，不手动写 Content-Type；Cookie 会话同源发送。
 * 页面不主动 abort：SPA 换页卸载后请求继续到回执，回执到达时调用方先写入 sessionStorage。
 */
export function uploadInspection(
  file: File,
  onProgress: (progress: UploadProgress) => void,
): Promise<InspectionReceipt> {
  return new Promise<InspectionReceipt>((resolve, reject) => {
    const request = new XMLHttpRequest();
    const progressHandle = beginRequestProgress();
    let sentBytes = 0;
    let settled = false;

    const settle = (callback: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      progressHandle.finish();
      callback();
    };

    request.open('POST', INSPECTION_PATH);
    request.withCredentials = true;
    request.setRequestHeader('Accept', 'application/json');

    request.upload.addEventListener('progress', (event) => {
      const total = event.lengthComputable && event.total > 0 ? event.total : file.size;
      sentBytes = Math.max(sentBytes, event.loaded);
      if (total > 0) {
        progressHandle.setProgress(event.loaded / total);
      }
      onProgress({ loaded: event.loaded, total });
    });

    request.addEventListener('load', () => {
      const status = request.status;
      const body = request.responseText;
      if (status === 0) {
        settle(() => {
          reject(
            sentBytes > 0
              ? uncertainReceipt(
                  '上传连接中断，面板可能已经收到部分或全部内容。请先在异步任务中核对，再决定是否重新上传；页面重传需手动操作。',
                  0,
                )
              : new InspectionUploadError(
                  '无法连接面板后端，上传没有发出。请确认服务已启动且当前地址可访问后重试。',
                  { status: 0, retryable: true, uncertain: false },
                ),
          );
        });
        return;
      }
      if (status >= 200 && status < 300) {
        const receipt = parseReceipt(body);
        if (receipt === undefined) {
          settle(() => {
            reject(
              uncertainReceipt(
                '面板已接收上传，但返回的回执缺少预检编号或任务编号。请先在异步任务中核对，不要直接重新上传；页面重传需手动操作。',
                status,
              ),
            );
          });
          return;
        }
        settle(() => resolve(receipt));
        return;
      }

      if (status === 401) {
        window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
      }
      const reason = extractErrorReason(body);
      const hint = reason === '' ? statusHint(status) : reason;
      settle(() => {
        reject(
          new InspectionUploadError(
            `上传失败：${INSPECTION_PATH} 返回 ${status}${hint === '' ? '' : `（${hint}）`}`,
            {
              status,
              retryable: status === 408 || status === 429 || status >= 500,
              uncertain: !isExplicitlyNotQueued(status),
            },
          ),
        );
      });
    });

    request.addEventListener('error', () => {
      settle(() => {
        reject(
          sentBytes > 0
            ? uncertainReceipt(
                '上传连接中断，面板可能已经收到部分或全部内容。请先在异步任务中核对，再决定是否重新上传；页面重传需手动操作。',
                0,
              )
            : new InspectionUploadError(
                '无法连接面板后端，上传没有发出。请确认服务已启动且当前地址可访问后重试。',
                { status: 0, retryable: true, uncertain: false },
              ),
        );
      });
    });

    request.addEventListener('abort', () => {
      settle(() => {
        reject(
          new InspectionUploadError('上传被浏览器中止。', {
            status: 0,
            retryable: true,
            // 已送出字节时无法确认服务器是否已收下，保留不确定状态以便新页面提示核对
            uncertain: sentBytes > 0,
          }),
        );
      });
    });

    const body = new FormData();
    body.append('archive', file);
    request.send(body);
  });
}

/** 后端通常已在 error 字段给出中文原因；反向代理直接返回状态码时补一句可行动说明 */
function applyStatusHint(status: number): string {
  switch (status) {
    case 401:
      return '登录状态已失效，请重新登录后按原编号核对';
    case 403:
      return '仅允许超级管理使用同源 Cookie 会话确认，API Key 或异源请求不能确认升级';
    case 404:
      return '预检不存在、已过期或不属于当前账号，本次确认没有记录';
    case 409:
      return '该包当前不可应用，或已有升级在途';
    case 503:
      return '无法确认执行器或交接状态，请按原编号核对';
    default:
      return '';
  }
}

function toApplyError(error: ApiError): PanelApplyError {
  const reason = error.reason.trim();
  const detail = reason === '' ? applyStatusHint(error.status) : reason;
  return new PanelApplyError(
    `确认失败：${error.path} 返回 ${error.status}${detail === '' ? '' : `（${detail}）`}`,
    { status: error.status, outcome: classifyApplyStatus(error.status) },
  );
}

/**
 * 确认应用面板自升级：同源 Cookie、无请求体。
 * 重发需手动操作；失败时按 outcome 区分「明确未受理」与「可能已受理」。
 */
export function applyPanelUpgrade(inspectionID: string): Promise<PanelUpgradeApplication> {
  return requestJson<unknown>(applyPath(inspectionID), { method: 'POST' }).then(
    (raw) => {
      const parsed = parsePanelUpgradeApplication(raw);
      if (parsed === undefined) {
        throw new PanelApplyError(
          '面板已接受确认，但回执缺少编号、版本或状态，无法据此判断升级结果。请使用本机安装入口核对，不要重复确认。',
          { status: 202, outcome: 'uncertain' },
        );
      }
      return parsed;
    },
    (error: unknown) => {
      if (error instanceof ApiError) {
        throw toApplyError(error);
      }
      throw new PanelApplyError(
        `确认失败：${error instanceof Error ? error.message : String(error)}。请求可能已经到达面板，请按原编号核对，不要重复确认。`,
        { status: 0, outcome: 'uncertain' },
      );
    },
  );
}

/** 按原预检编号读取持久回执；404 表示没有该编号的确认记录 */
export async function getPanelUpgradeApplication(inspectionID: string): Promise<PanelUpgradeApplication> {
  const path = applicationPath(inspectionID);
  const parsed = parsePanelUpgradeApplication(await requestJson<unknown>(path));
  if (parsed === undefined) {
    throw new Error(`读取升级回执失败：${path} 的响应缺少编号、版本或状态字段`);
  }
  return parsed;
}

/** 节点初筛会逐台访问节点，节点较多时可能超过通用请求的 15 秒 */
const NODE_TARGETS_TIMEOUT_MS = 60_000;

function toNodeApplicationError(error: ApiError): NodeApplicationError {
  const reason = error.reason.trim();
  const hint = reason === '' ? nodeApplicationSubmitHint(error.status) : reason;
  return new NodeApplicationError(
    `确认节点操作失败：${error.path} 返回 ${error.status}${hint === '' ? '' : `（${hint}）`}`,
    { status: error.status, outcome: classifyNodeApplicationSubmitStatus(error.status) },
  );
}

/** 读取当前预检中所选组件（可多选）的可选节点 */
export async function getNodeTargets(
  inspectionID: string,
  componentIds: readonly string[],
): Promise<NodeTargetsResponse> {
  const path = nodeTargetsPath(inspectionID, componentIds);
  const parsed = parseNodeTargets(
    await requestJson<unknown>(path, { timeoutMs: NODE_TARGETS_TIMEOUT_MS }),
  );
  if (parsed === undefined) {
    throw new Error(`读取节点目标失败：${path} 的响应缺少整包摘要、大小或节点列表`);
  }
  return parsed;
}

/**
 * 创建节点升级/安装批次。同一 confirmationId + 相同参数重试时后端返回原批次，
 * 因此这里重试需手动操作；调用方按 outcome 决定是否保留本地确认记录。
 * 请求体由 nodeApplicationPayload 生成：单选沿用 componentId/installNodeIds，
 * 多选只提交 componentIds 与逐节点首装组件。
 */
export async function createNodeApplication(
  inspectionID: string,
  submission: NodeSubmissionRecord,
): Promise<NodeApplicationBatch> {
  const path = nodeApplicationsPath(inspectionID);
  try {
    const parsed = parseNodeApplicationBatch(
      await requestJson<unknown>(path, {
        method: 'POST',
        body: JSON.stringify(nodeApplicationPayload(submission)),
      }),
    );
    if (parsed === undefined) {
      throw new NodeApplicationError(
        '面板已接受确认，但返回的批次缺少编号、整包摘要或节点回执，无法据此判断结果。请刷新批次列表核对，不要重复确认。',
        { status: 202, outcome: 'uncertain' },
      );
    }
    return parsed;
  } catch (error: unknown) {
    if (error instanceof NodeApplicationError) {
      throw error;
    }
    if (error instanceof ApiError) {
      throw toNodeApplicationError(error);
    }
    throw new NodeApplicationError(
      `确认节点操作失败：${error instanceof Error ? error.message : String(error)}。请求可能已经到达面板，请按原确认编号刷新批次列表核对，不要重复确认。`,
      { status: 0, outcome: 'uncertain' },
    );
  }
}

/** 找回本人创建过的节点升级批次；关闭或刷新页面后用它恢复回执 */
export async function listNodeApplications(): Promise<NodeApplicationBatch[]> {
  const path = NODE_APPLICATIONS_PATH;
  const parsed = parseNodeApplicationList(await requestJson<unknown>(path));
  if (parsed === undefined) {
    throw new Error(`读取节点操作批次失败：${path} 的响应缺少 batches 或批次字段不完整`);
  }
  return parsed.batches;
}

/** 按批次编号读取持久回执；404 表示没有该批次或不属于当前账号 */
export async function getNodeApplication(batchID: string): Promise<NodeApplicationBatch> {
  const path = nodeApplicationPath(batchID);
  const parsed = parseNodeApplicationBatch(await requestJson<unknown>(path));
  if (parsed === undefined) {
    throw new Error(`读取节点操作批次失败：${path} 的响应缺少批次或节点字段`);
  }
  return parsed;
}

function toNodeTicketError(error: ApiError): NodeUploadTicketError {
  const reason = error.reason.trim();
  return new NodeUploadTicketError(
    `领取节点上传票据失败：${error.path} 返回 ${error.status}${reason === '' ? '' : `（${reason}）`}`,
    { status: error.status, outcome: classifyNodeApplicationSubmitStatus(error.status) },
  );
}

/**
 * 为指定节点领取一次性上传票据。只对用户选择且尚未领票的节点调用；
 * 失败后重试需手动操作，避免在票据状态不明时重复签发。
 */
export async function createNodeUploadTicket(
  batchID: string,
  nodeID: string,
): Promise<NodeUploadTicket> {
  const path = nodeTicketPath(batchID, nodeID);
  try {
    const parsed = parseNodeUploadTicket(await requestJson<unknown>(path, { method: 'POST' }));
    if (parsed === undefined) {
      throw new NodeUploadTicketError(
        '面板返回的上传票据不完整或上传方式无法识别，未开始传输。请刷新批次核对，重新签票需手动操作。',
        { status: 200, outcome: 'uncertain' },
      );
    }
    return parsed;
  } catch (error: unknown) {
    if (error instanceof NodeUploadTicketError) {
      throw error;
    }
    if (error instanceof ApiError) {
      throw toNodeTicketError(error);
    }
    throw new NodeUploadTicketError(
      `领取节点上传票据失败：${error instanceof Error ? error.message : String(error)}。票据可能已经签发，请刷新批次核对，重新签票需手动操作。`,
      { status: 0, outcome: 'uncertain' },
    );
  }
}

/**
 * 通知面板本次传输结束。服务端会自行核对存档与摘要，浏览器通知不是成功证据；
 * 该调用只发一次，失败后重发需手动操作。
 */
export async function markNodeUploaded(batchID: string, nodeID: string): Promise<NodeApplicationBatch> {
  const path = nodeUploadedPath(batchID, nodeID);
  const parsed = parseNodeApplicationBatch(await requestJson<unknown>(path, { method: 'POST' }));
  if (parsed === undefined) {
    throw new Error(`通知面板核对传输结束失败：${path} 的响应缺少批次或节点回执`);
  }
  return parsed;
}

/**
 * 仅向校验过的票据地址发送一次原文件。参数按 Blob 取，
 * 完整发行包可以直接送 File.slice 得到的原签名子包，不必先把整包读入内存。
 */
export async function putArchiveToNode(
  target: NodeUploadTarget,
  file: Blob,
  signal?: AbortSignal,
): Promise<void> {
  await trackRequestProgress(async () => {
    const response = await fetch(target.url, { ...target.init, body: file, signal });
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new NodeUploadHttpError(response.status, extractErrorReason(body));
    }
  });
}

/** 逐节点预检会访问每个节点，节点较多时可能超过通用请求的 15 秒 */
const RELEASE_OPTIONS_TIMEOUT_MS = 60_000;

/** 读取完整发行包的候选：面板是否可更新，以及逐节点插件的实际版本与默认勾选 */
export async function getReleaseOptions(inspectionID: string): Promise<ReleaseOptions> {
  const path = releaseOptionsPath(inspectionID);
  const parsed = parseReleaseOptions(
    await requestJson<unknown>(path, { timeoutMs: RELEASE_OPTIONS_TIMEOUT_MS }),
  );
  if (parsed === undefined) {
    throw new Error(
      `读取升级候选失败：${path} 的响应缺少预检编号、整包摘要、子包区间、面板候选，或插件快照不是 64 位小写十六进制摘要，无法据此确认。`,
    );
  }
  if (parsed.inspectionId !== inspectionID) {
    throw new Error(
      `读取升级候选失败：${path} 返回的预检编号与当前预检不一致，已停止确认。请重新上传发行包。`,
    );
  }
  return parsed;
}

function toReleaseSubmitError(error: ApiError): ReleaseSubmitError {
  const reason = error.reason.trim();
  const hint = reason === '' ? releaseSubmitHint(error.status) : reason;
  return new ReleaseSubmitError(
    `确认升级失败：${error.path} 返回 ${error.status}${hint === '' ? '' : `（${hint}）`}`,
    { status: error.status, outcome: classifyReleaseSubmitStatus(error.status) },
  );
}

/**
 * 提交完整发行包升级。调用方必须先落盘确认编号：同一编号再次提交会被后端当成同一次确认，
 * 因此这里重试需手动操作，失败时按 outcome 区分「明确未受理」与「可能已受理」。
 */
export async function submitRelease(
  inspectionID: string,
  payload: ReleaseSubmitPayload,
): Promise<ReleaseRecord> {
  const path = releaseSubmitPath(inspectionID);
  try {
    const parsed = parseReleaseRecord(
      await requestJson<unknown>(path, { method: 'POST', body: JSON.stringify(payload) }),
    );
    if (parsed === undefined) {
      throw new ReleaseSubmitError(
        '面板已接受确认，但回执缺少确认编号、整包摘要或节点阶段，无法据此判断结果。请按原确认编号核对，不要重复提交。',
        { status: 202, outcome: 'uncertain' },
      );
    }
    return parsed;
  } catch (error: unknown) {
    if (error instanceof ReleaseSubmitError) {
      throw error;
    }
    if (error instanceof ApiError) {
      throw toReleaseSubmitError(error);
    }
    throw new ReleaseSubmitError(
      `确认升级失败：${error instanceof Error ? error.message : String(error)}。请求可能已经到达面板，请按原确认编号核对，不要重复提交。`,
      { status: 0, outcome: 'uncertain' },
    );
  }
}

/** 按原确认编号读取持久回执；404 表示没有该编号或不属于当前账号 */
export async function getRelease(confirmationID: string): Promise<ReleaseRecord> {
  const path = releaseStatusPath(confirmationID);
  const parsed = parseReleaseRecord(await requestJson<unknown>(path));
  if (parsed === undefined) {
    throw new Error(`读取升级回执失败：${path} 的响应缺少确认编号、整包摘要或节点阶段`);
  }
  return parsed;
}

/**
 * 读取面板级插件签名策略。节点锁与节点例外不在这里展开，
 * 由预检的 nodeSignatureStatus 和目标列表的 reason 分别说明。
 */
export async function getPluginSigningPolicy(): Promise<PluginSigningPolicy> {
  const parsed = parsePluginSigningPolicy(await requestJson<unknown>(PLUGIN_SIGNING_POLICY_PATH));
  if (parsed === undefined) {
    throw new Error(
      `读取插件签名策略失败：${PLUGIN_SIGNING_POLICY_PATH} 的响应缺少 allowUnsigned 或 canEnableUnsigned`,
    );
  }
  return parsed;
}

/**
 * 申请一次性开启确认。服务端返回保守 waitMs；页面只按它倒计时，
 * 不能在拿不到挑战时自行放行，也不能自动提交开启。
 */
export async function createPluginSigningChallenge(): Promise<PluginSigningChallenge> {
  const parsed = parsePluginSigningChallenge(
    await requestJson<unknown>(PLUGIN_SIGNING_CHALLENGE_PATH, { method: 'POST' }),
  );
  if (parsed === undefined) {
    throw new Error(
      `申请未签名插件开启确认失败：${PLUGIN_SIGNING_CHALLENGE_PATH} 的响应缺少挑战编号、等待时间或有效期`,
    );
  }
  return parsed;
}

/** 取消一次性确认；调用方按尽力而为处理，失败不改变策略状态。 */
export async function cancelPluginSigningChallenge(challengeId: string): Promise<void> {
  await requestJson<void>(pluginSigningChallengeDeletePath(challengeId), { method: 'DELETE' });
}

/** 页面关闭时尽力撤销挑战；keepalive 不保证成功，失败不影响服务端过期。 */
export function revokePluginSigningChallengeOnPageHide(challengeId: string): void {
  try {
    void fetch(pluginSigningChallengeDeletePath(challengeId), {
      method: 'DELETE',
      credentials: 'same-origin',
      keepalive: true,
    }).catch(() => {});
  } catch {
    // 页面正在卸载，撤销失败由服务端过期兜底。
  }
}

/**
 * 写入面板签名策略。关闭不需要挑战；开启必须带原挑战编号。
 * 响应可能是空体或畸形，调用方必须重新读取策略，不能按成功乐观显示。
 */
export async function setPluginSigningPolicy(
  input: PluginSigningPolicyUpdate,
): Promise<PluginSigningPolicy | undefined> {
  const raw = await requestJson<unknown>(PLUGIN_SIGNING_POLICY_PATH, {
    method: 'PUT',
    body: JSON.stringify(input),
  });
  return parsePluginSigningPolicy(raw);
}

export const systemUpgradeApi = {
  getInspection: (inspectionID: string) =>
    requestJson<Inspection>(`${INSPECTION_PATH}/${encodeURIComponent(inspectionID)}`),
  apply: applyPanelUpgrade,
  getApplication: getPanelUpgradeApplication,
  getNodeTargets,
  createNodeApplication,
  listNodeApplications,
  getNodeApplication,
  createNodeUploadTicket,
  markNodeUploaded,
  getReleaseOptions,
  submitRelease,
  getRelease,
  getPluginSigningPolicy,
  createPluginSigningChallenge,
  cancelPluginSigningChallenge,
  setPluginSigningPolicy,
};
