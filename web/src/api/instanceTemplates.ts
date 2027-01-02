/**
 * 正式多节点实例模板：模板登记、绑定实例维护与模板目录。
 * 所有编号只作为不透明参数编码；写操作返回原操作回执，202 不代表完成。
 */
import { requestJson } from './http';
import {
  INSTANCE_READ_TIMEOUT_MS,
  INSTANCE_CREATE_TIMEOUT_MS,
  instancePath,
  type CreateInstancePayload,
  type InstanceConfig,
  type InstanceMode,
  type InstanceOperationView,
  type TemplatePreviewView,
} from './instances';

export type InstanceTemplateSourceKind =
  | 'empty'
  | 'clone'
  | 'steam'
  | 'minecraftJava'
  | 'minecraftBedrock';

export interface InstanceTemplateSource {
  kind: InstanceTemplateSourceKind | string;
  label?: string;
}

/** 只保存可复用的运行规格；实例身份、目录、分配和领用资源不属于模板。 */
export interface InstanceTemplateSpec {
  mode: InstanceMode;
  gamePresetId?: string;
  stopInput?: string;
  config: InstanceConfig;
}

export type InstanceTemplateStatus = 'ready' | 'deleting' | 'needsReview' | string;

/** 可从可信原 Steam 部署确认的模板游戏与更新目标；不保证目标节点插件已支持模板更新。 */
export interface TemplateSteamTarget {
  appId: string;
  branch?: string;
  requiresAccount: boolean;
}

export interface TemplateView {
  id: string;
  nodeId: string;
  name: string;
  description?: string;
  version: number;
  workDir: string;
  source: InstanceTemplateSource;
  spec?: InstanceTemplateSpec;
  status: InstanceTemplateStatus;
  updatedAt: string;
  instanceCount: number;
  hasFiles?: boolean;
  fileReason?: string;
  /** 仅由 Steam 部署创建的模板返回；缺省表示不可从模板详情更新游戏 */
  steam?: TemplateSteamTarget;
}

export interface TemplateList {
  templates: TemplateView[];
}

export interface CreateEmptyTemplateInput {
  requestId: string;
  name: string;
  description?: string;
}

export interface UpdateTemplateInput {
  version: number;
  name: string;
  description?: string;
  spec?: InstanceTemplateSpec;
}

export interface DeleteTemplateInput {
  requestId: string;
  confirmation: string;
}

export interface TemplateDeletePreview {
  confirmation: string;
  expiresAt: string;
  templateName: string;
  workDir: string;
  instanceCount?: number;
}

export interface CloneToTemplateInput {
  requestId: string;
  name: string;
  description?: string;
}

/** 更新模板自身游戏：沿用模板原分支；非匿名必须携带同节点已认证账号，匿名省略 accountId。 */
export interface SteamTemplateUpdateInput {
  requestId: string;
  version: number;
  accountId?: string;
}

export type TemplateMaintenanceMode = 'update' | 'reinstall';

/** 维护影响预览结果；更新预览经异步操作终态 instanceOperation.templatePreview 取得。 */
export type TemplateMaintenancePreview = TemplatePreviewView;

/** 预览只用于更新：HTTP 202 原操作，完成后终态携带 templatePreview。 */
export interface TemplateMaintenancePreviewInput {
  mode: 'update';
  requestId: string;
}

/** 更新用预览换取的确认值；重装不用预览，用显式确认与详情里的两个当前版本。 */
export type TemplateMaintenanceInput =
  | { requestId: string; mode: 'update'; confirmation: string }
  | {
      requestId: string;
      mode: 'reinstall';
      confirmed: true;
      instanceVersion: number;
      templateVersion: number;
    };

export type TemplateMutationResult = InstanceOperationView | TemplateView;

export function templatesPath(nodeId: string): string {
  return `/api/v1/nodes/${encodeURIComponent(nodeId)}/instance-templates`;
}

export function templatePath(nodeId: string, templateId: string): string {
  return `${templatesPath(nodeId)}/${encodeURIComponent(templateId)}`;
}

export function templateFilesPath(nodeId: string, templateId: string): string {
  return `${templatePath(nodeId, templateId)}/files`;
}

export function templateSteamUpdatePath(nodeId: string, templateId: string): string {
  return `${templatePath(nodeId, templateId)}/steam-update`;
}

export function cloneToTemplatePath(instanceId: string): string {
  return `${instancePath(instanceId)}/clone-to-template`;
}

export function templateMaintenancePath(instanceId: string): string {
  return `${instancePath(instanceId)}/template-maintenance`;
}

export function templateMaintenancePreviewPath(instanceId: string): string {
  return `${instancePath(instanceId)}/template-maintenance/preview`;
}

export const instanceTemplatesApi = {
  list: (nodeId: string) =>
    requestJson<TemplateList>(templatesPath(nodeId), { timeoutMs: INSTANCE_READ_TIMEOUT_MS }),

  get: (nodeId: string, templateId: string) =>
    requestJson<TemplateView>(templatePath(nodeId, templateId), { timeoutMs: INSTANCE_READ_TIMEOUT_MS }),

  create: (nodeId: string, payload: CreateEmptyTemplateInput) =>
    requestJson<TemplateMutationResult>(templatesPath(nodeId), {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: INSTANCE_CREATE_TIMEOUT_MS,
    }),

  update: (nodeId: string, templateId: string, payload: UpdateTemplateInput) =>
    requestJson<TemplateMutationResult>(templatePath(nodeId, templateId), {
      method: 'PATCH',
      body: JSON.stringify(payload),
      timeoutMs: INSTANCE_CREATE_TIMEOUT_MS,
    }),

  remove: (nodeId: string, templateId: string, payload: DeleteTemplateInput) =>
    requestJson<TemplateMutationResult>(templatePath(nodeId, templateId), {
      method: 'DELETE',
      body: JSON.stringify(payload),
      timeoutMs: INSTANCE_CREATE_TIMEOUT_MS,
    }),

  previewDelete: (nodeId: string, templateId: string, version: number) =>
    requestJson<TemplateDeletePreview>(`${templatePath(nodeId, templateId)}/delete-preview`, {
      method: 'POST',
      body: JSON.stringify({ version }),
      timeoutMs: INSTANCE_READ_TIMEOUT_MS,
    }),

  createInstance: (
    nodeId: string,
    templateId: string,
    payload: CreateInstancePayload & { templateVersion: number },
  ) =>
    requestJson<InstanceOperationView>(`${templatePath(nodeId, templateId)}/instances`, {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: INSTANCE_CREATE_TIMEOUT_MS,
    }),

  /** 克隆为模板只读取源实例；源实例定义、文件和绑定保持不变。 */
  cloneFromInstance: (instanceId: string, payload: CloneToTemplateInput) =>
    requestJson<InstanceOperationView>(cloneToTemplatePath(instanceId), {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: INSTANCE_CREATE_TIMEOUT_MS,
    }),

  /** 更新影响预览：登记原请求号后返回 202 原操作，按 ID 查到 completed 且带 templatePreview 才能确认。 */
  previewMaintenance: (instanceId: string, payload: TemplateMaintenancePreviewInput) =>
    requestJson<InstanceOperationView>(templateMaintenancePreviewPath(instanceId), {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: INSTANCE_CREATE_TIMEOUT_MS,
    }),

  maintainBoundInstance: (instanceId: string, payload: TemplateMaintenanceInput) =>
    requestJson<InstanceOperationView>(templateMaintenancePath(instanceId), {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: INSTANCE_CREATE_TIMEOUT_MS,
    }),

  /** 202 返回原操作回执，按 requestId 查询实例操作；原分支由后端沿用，不传 branch。 */
  steamUpdate: (nodeId: string, templateId: string, payload: SteamTemplateUpdateInput) =>
    requestJson<InstanceOperationView>(templateSteamUpdatePath(nodeId, templateId), {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: INSTANCE_CREATE_TIMEOUT_MS,
    }),
};

/** 更新模板可能同步返回新视图，也可能返回原操作；两者分开处理，不把 202 当成功。 */
export function isOperationReceipt(value: TemplateMutationResult): value is InstanceOperationView {
  return typeof (value as InstanceOperationView).status === 'string' &&
    typeof (value as TemplateView).version !== 'number';
}
