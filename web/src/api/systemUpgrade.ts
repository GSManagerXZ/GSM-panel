/**
 * 系统升级的只读预检接口，以及预检之后的面板自升级确认接口。
 * 上传由面板后台分析；确认只提交一次，之后一律按原预检编号读取持久回执。
 * 这里没有替换文件、执行包内程序或重启服务的调用。
 */
import { ApiError, SESSION_EXPIRED_EVENT, extractErrorReason, requestJson } from './http';
import {
  APPLICATIONS_PATH,
  INSPECTION_PATH,
  applicationPath,
  applyPath,
  classifyApplyStatus,
  parsePanelUpgradeApplication,
} from '../lib/systemUpgrade';

export { APPLICATIONS_PATH, INSPECTION_PATH, applicationPath, applyPath };

/** 与面板发行校验上限一致：压缩包 1 GiB */
export const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
export const MAX_ARCHIVE_LABEL = '1 GiB';

export type InspectionStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'interrupted';

export type SignatureStatus = 'absent' | 'present_unverified' | 'verified';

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
  signatureStatus: SignatureStatus;
  /** 只有为 true 时才允许确认应用；拒绝原因见 applyUnavailableReason */
  applyAvailable: boolean;
  applyUnavailableReason?: string;
  upgradeable: boolean;
  panel?: PanelPreview;
  nodeComponents: NodeComponent[];
  auxiliaryComponents: AuxiliaryComponent[];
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
    let sentBytes = 0;
    let settled = false;

    const settle = (callback: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      callback();
    };

    request.open('POST', INSPECTION_PATH);
    request.withCredentials = true;
    request.setRequestHeader('Accept', 'application/json');

    request.upload.addEventListener('progress', (event) => {
      const total = event.lengthComputable && event.total > 0 ? event.total : file.size;
      sentBytes = Math.max(sentBytes, event.loaded);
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
                  '上传连接中断，面板可能已经收到部分或全部内容。请先到任务中心核对，再决定是否重新上传；页面不会自动重传。',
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
                '面板已接收上传，但返回的回执缺少预检编号或任务编号。请先到任务中心核对，不要直接重新上传；页面不会自动重传。',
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
                '上传连接中断，面板可能已经收到部分或全部内容。请先到任务中心核对，再决定是否重新上传；页面不会自动重传。',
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
 * 不自动重发；失败时按 outcome 区分「明确未受理」与「可能已受理」。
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

export const systemUpgradeApi = {
  getInspection: (inspectionID: string) =>
    requestJson<Inspection>(`${INSPECTION_PATH}/${encodeURIComponent(inspectionID)}`),
  apply: applyPanelUpgrade,
  getApplication: getPanelUpgradeApplication,
};
