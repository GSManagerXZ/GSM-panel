/**
 * 模板自身 Steam 游戏更新的纯逻辑：提交载荷、请求指纹与回执判定。
 * 不依赖 React、不发请求，便于 node --test 直接覆盖。
 */
import type { InstanceOperationView } from '../../api/instances';
import type { SteamTemplateUpdateInput } from '../../api/instanceTemplates';

export type SteamTemplateLoginMode = 'anonymous' | 'account';

/** 准备一次模板游戏更新时界面上的全部输入。 */
export interface SteamTemplateUpdateDraft {
  nodeId: string;
  templateId: string;
  version: number;
  requiresAccount: boolean;
  loginMode: SteamTemplateLoginMode;
  accountId: string;
}

/** 模板自身 Steam 更新在原操作回执里的动作码（与后端 updateInstanceTemplateSteam 一致）。 */
export const TEMPLATE_STEAM_UPDATE_ACTION = 'updateInstanceTemplateSteam';

/** 同一输入沿用原请求编号；登录方式、账号、模板版本或目标任一变化才换号。 */
export function steamUpdateFingerprint(draft: SteamTemplateUpdateDraft): string {
  const account = draft.loginMode === 'account' ? draft.accountId.trim() : '';
  return [
    draft.nodeId,
    draft.templateId,
    String(draft.version),
    draft.requiresAccount ? 'required' : 'optional',
    draft.loginMode,
    account,
  ].join('\n');
}

/**
 * 匿名省略 accountId；非匿名必须携带具体账号；需要账号的游戏不允许按匿名提交。
 * 请求号、目标、版本或账号缺失时返回 null，不发送猜测的载荷。
 */
export function buildSteamTemplateUpdatePayload(
  draft: SteamTemplateUpdateDraft,
  requestId: string,
): SteamTemplateUpdateInput | null {
  if (requestId.trim() === '' || draft.nodeId.trim() === '' || draft.templateId.trim() === '') {
    return null;
  }
  if (!Number.isSafeInteger(draft.version) || draft.version < 1) {
    return null;
  }
  if (draft.loginMode === 'anonymous') {
    return draft.requiresAccount ? null : { requestId, version: draft.version };
  }
  const accountId = draft.accountId.trim();
  if (accountId === '') {
    return null;
  }
  return { requestId, version: draft.version, accountId };
}

/** 回执必须属于本次原请求号、本更新动作；若回执带模板编号，还必须指向当前模板。 */
export function steamUpdateReceiptTrustError(
  view: InstanceOperationView,
  requestId: string,
  templateId: string,
): string | undefined {
  const expectedId = requestId.trim();
  const actualId = (view.id ?? '').trim();
  if (actualId !== expectedId) {
    return `响应操作编号 ${actualId === '' ? '（缺失）' : actualId} 与原请求编号 ${expectedId} 不一致；已停止跟随且未使用该回执。请只按原操作编号 ${expectedId} 核对，不要重发。`;
  }
  if ((view.action ?? '').trim() !== TEMPLATE_STEAM_UPDATE_ACTION) {
    return `响应操作动作与原模板更新请求不一致；已停止使用该回执。请只按原操作编号 ${expectedId} 核对，不要重发。`;
  }
  const actualTemplate = (view.templateId ?? '').trim();
  if (actualTemplate !== '' && actualTemplate !== templateId.trim()) {
    return `响应操作所属模板 ${actualTemplate} 与当前模板 ${templateId.trim()} 不一致；已停止使用该回执。请只按原操作编号 ${expectedId} 核对，不要重发。`;
  }
  return undefined;
}

export type SteamTemplateUpdateOutcome =
  | { kind: 'success'; operationId: string; message: string }
  | { kind: 'failed'; operationId: string; message: string }
  | { kind: 'needsReview'; operationId: string; message: string }
  | { kind: 'running'; operationId: string; message: string };

/** 终态判定：只有 completed 才算更新完成；failed 可重新填写，needsReview 只核对不重发。 */
export function steamTemplateUpdateOutcome(
  view: InstanceOperationView,
  branchLabel: string,
): SteamTemplateUpdateOutcome {
  const operationId = (view.id ?? '').trim();
  const status = (view.status ?? '').trim().toLowerCase();
  const reason = (view.message ?? '').trim();
  if (status === 'completed') {
    return {
      kind: 'success',
      operationId,
      message: `模板游戏已更新完成，沿用原分支（${branchLabel}）。本次只更新了模板自身目录中的游戏文件；已创建的实例保持原状，模板目录未被清空。`,
    };
  }
  if (status === 'failed') {
    return {
      kind: 'failed',
      operationId,
      message: `${reason === '' ? '节点没有返回失败原因' : reason}（原操作编号 ${operationId}）。本次没有自动重试；可重新填写后再提交。`,
    };
  }
  if (status === 'needsreview') {
    return {
      kind: 'needsReview',
      operationId,
      message: `${reason === '' ? '节点没有给出确定的成功或失败结果' : reason}（原操作编号 ${operationId}）。请到任务中心或按原编号核对后再决定下一步，核对前不要重复提交。`,
    };
  }
  return {
    kind: 'running',
    operationId,
    message: `操作尚未取得终态（原操作编号 ${operationId}）。请按原编号核对，不要重发。`,
  };
}
