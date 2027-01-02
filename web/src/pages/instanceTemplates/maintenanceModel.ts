/**
 * 模板维护的纯逻辑：更新影响预览的异步终态判定、过期检查、重装版本核对与提交载荷。
 * 不依赖 React、不发请求，便于 node --test 直接覆盖。
 */
import type { InstanceDetail, InstanceOperationView } from '../../api/instances';
import type {
  TemplateMaintenanceInput,
  TemplateMaintenanceMode,
  TemplateMaintenancePreview,
  TemplateMaintenancePreviewInput,
} from '../../api/instanceTemplates';

/** 预览请求只用于更新：登记原请求号后返回 202 原操作。 */
export function buildMaintenancePreviewInput(requestId: string): TemplateMaintenancePreviewInput {
  return { mode: 'update', requestId };
}

/** 只有结构完整的确认结果才能授权显示影响与勾选覆盖。 */
export function isTemplateMaintenancePreview(value: unknown): value is TemplateMaintenancePreview {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.confirmation === 'string' &&
    record.confirmation.trim() !== '' &&
    typeof record.expiresAt === 'string' &&
    record.expiresAt.trim() !== '' &&
    typeof record.templateName === 'string' &&
    record.templateName.trim() !== '' &&
    typeof record.workDir === 'string' &&
    record.workDir.trim() !== ''
  );
}

/** 确认值到期或到期时刻无法识别时都按过期处理。 */
export function maintenancePreviewExpired(
  preview: Pick<TemplateMaintenancePreview, 'expiresAt'>,
  nowMs: number,
): boolean {
  const expiresAt = Date.parse(preview.expiresAt);
  return !Number.isFinite(expiresAt) || expiresAt <= nowMs;
}

export type PreviewOperationOutcome =
  | { kind: 'ready'; preview: TemplateMaintenancePreview }
  | { kind: 'failed'; message: string }
  | { kind: 'needsReview'; message: string }
  | { kind: 'invalid'; message: string }
  | { kind: 'pending' };

/**
 * 预览原操作的终态判定：只有 completed 且携带有效 templatePreview 才算拿到影响。
 * 其余状态保持等待或给出原因，不能据此显示影响或授权覆盖。
 */
export function previewOperationOutcome(operation: InstanceOperationView): PreviewOperationOutcome {
  const status = (operation.status ?? '').trim().toLowerCase();
  if (status === 'completed') {
    if (isTemplateMaintenancePreview(operation.templatePreview)) {
      return { kind: 'ready', preview: operation.templatePreview };
    }
    return {
      kind: 'invalid',
      message: '预览操作已结束但未返回有效的影响确认，不能据此覆盖；请重新预览。',
    };
  }
  if (status === 'failed') {
    return {
      kind: 'failed',
      message: operation.message ?? '节点未返回预览失败原因。',
    };
  }
  if (status === 'needsreview') {
    return {
      kind: 'needsReview',
      message: operation.message ?? '预览结果待核查，请按原操作编号核对，不要重复提交。',
    };
  }
  return { kind: 'pending' };
}

/** 更新影响预览的原操作动作码；只有该动作的回执才能提供更新确认值。 */
export const TEMPLATE_UPDATE_PREVIEW_ACTION = 'previewInstanceTemplateMaintenance';

/**
 * 预览回执必须同时属于本次原请求号、预览动作与当前实例，任一项不一致都不能显示确认值。
 * 返回 undefined 表示可信；否则返回给用户的原号核对提示。
 */
export function previewOperationTrustError(
  operation: InstanceOperationView,
  requestId: string,
  instanceId: string,
): string | undefined {
  const expectedId = requestId.trim();
  const actualId = (operation.id ?? '').trim();
  if (actualId !== expectedId) {
    return `响应操作编号 ${actualId === '' ? '（缺失）' : actualId} 与原请求编号 ${expectedId} 不一致；已停止跟随，本次未使用该回执，未显示确认。请只按原操作编号 ${expectedId} 核对。`;
  }
  if ((operation.action ?? '').trim() !== TEMPLATE_UPDATE_PREVIEW_ACTION) {
    return `响应操作动作与原请求不一致，已停止使用该回执，未显示确认。请只按原操作编号 ${expectedId} 核对。`;
  }
  if ((operation.instanceId ?? '').trim() !== instanceId.trim()) {
    return `响应操作关联的实例与当前实例不一致，已停止使用该回执，未显示确认。请只按原操作编号 ${expectedId} 核对。`;
  }
  return undefined;
}

/** 更新提交：原确认值不变，requestId 为本次维护的新请求号。 */
export function buildUpdateMaintenanceInput(
  requestId: string,
  confirmation: string,
): TemplateMaintenanceInput | null {
  if (requestId.trim() === '' || confirmation.trim() === '') {
    return null;
  }
  return { requestId, mode: 'update', confirmation };
}

export type ReinstallVersionCheck =
  | { ok: true; instanceVersion: number; templateVersion: number }
  | { ok: false; reason: string };

/** 重装的两个版本只取自实例详情（当前实例版本与绑定模板版本），缺失或非法即拒绝。 */
export function reinstallVersionCheck(
  instance: Pick<InstanceDetail, 'version' | 'instanceTemplate'>,
): ReinstallVersionCheck {
  const template = instance.instanceTemplate;
  if (template === undefined) {
    return { ok: false, reason: '实例详情没有绑定模板，不能清空重装；请刷新详情核对。' };
  }
  if (!Number.isSafeInteger(instance.version) || instance.version < 1) {
    return { ok: false, reason: '实例详情缺少可核实的当前版本，请刷新详情后再重装，不提交猜测版本。' };
  }
  if (!Number.isSafeInteger(template.version) || template.version < 1) {
    return { ok: false, reason: '绑定模板缺少可核实的当前版本，请刷新详情后再重装，不提交猜测版本。' };
  }
  return { ok: true, instanceVersion: instance.version, templateVersion: template.version };
}

/** 重装提交：不使用预览确认值，必须显式 confirmed: true 并携带详情里的两个版本。 */
export function buildReinstallMaintenanceInput(
  requestId: string,
  version: ReinstallVersionCheck,
): TemplateMaintenanceInput | null {
  if (requestId.trim() === '' || !version.ok) {
    return null;
  }
  return {
    requestId,
    mode: 'reinstall',
    confirmed: true,
    instanceVersion: version.instanceVersion,
    templateVersion: version.templateVersion,
  };
}

export interface MaintenanceReceiptOutcome {
  kind: 'success' | 'failed' | 'needsReview' | 'accepted';
  operationId: string;
  message: string;
}

/**
 * 维护提交回执：202 只表示受理；completed 才算成功，failed / needsReview 如实提示。
 * 受理后不在弹窗内继续等待，后台结果由任务中心按原编号展示，不提前报完成。
 */
export function maintenanceReceiptOutcome(
  operation: InstanceOperationView,
  mode: TemplateMaintenanceMode,
  fallbackId: string,
): MaintenanceReceiptOutcome {
  const operationId = (operation.id ?? '').trim() === '' ? fallbackId : operation.id;
  const status = (operation.status ?? '').trim().toLowerCase();
  const action = mode === 'reinstall' ? '清空重装' : '按模板更新';
  if (status === 'completed') {
    return {
      kind: 'success',
      operationId,
      message:
        mode === 'reinstall'
          ? '已按节点回执完成清空重装；实例保持停止，配置、分配与计划保留，外部挂载未被清空。'
          : '已按节点回执完成同路径覆盖并保留额外文件；实例保持停止。',
    };
  }
  if (status === 'failed') {
    return {
      kind: 'failed',
      operationId,
      message: `${action}失败：${operation.message ?? '节点未返回失败原因'}（原操作编号 ${operationId}）；本次没有自动重试。`,
    };
  }
  if (status === 'needsreview') {
    return {
      kind: 'needsReview',
      operationId,
      message: `${action}结果待核查：${operation.message ?? '请保留原操作编号核对'}（原操作编号 ${operationId}）；任务中心会显示对应任务的状态，核对前不要重复提交。`,
    };
  }
  return {
    kind: 'accepted',
    operationId,
    message: `已受理${action}（原操作编号 ${operationId}）；后台继续执行，可离开本窗口，任务中心会显示对应任务的结果；只有原操作终态回执才算完成。`,
  };
}
