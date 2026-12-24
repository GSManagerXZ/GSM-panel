/**
 * 节点级 Steam 账号与认证接口。
 * 契约来自 `api/openapi.json` 的 SteamAccounts / SteamAuthInput / SteamOperation：
 * 列表只返回账号 ID 与登录名；密码、验证码经一次性 response 提交后立即从本页清除，
 * 不写状态、不落浏览器存储、不进日志。
 */
import { requestJson } from './http';
import {
  DEPLOYMENT_READ_TIMEOUT_MS,
  DEPLOYMENT_SUBMIT_TIMEOUT_MS,
  type SteamOperation,
} from './gameDeployments';

export interface SteamAccount {
  accountId: string;
  loginName: string;
}

export interface SteamAccounts {
  accounts: SteamAccount[];
  /** 节点当前账号；未认证过账号时省略 */
  activeAccountId?: string;
}

export interface SteamAuthInput {
  /** 仅 Linux 原生模式下发起认证时显式传递；账号列表、选用与删除仍为节点级 */
  runtime?: 'native';
  requestId: string;
  loginName: string;
  /** 重新认证原账号时提供；新增时省略 */
  accountId?: string;
}

/** 挑战应答：值只在本次请求体里出现，不进入界面状态以外的任何存储 */
export interface SteamAuthResponseInput {
  accountId: string;
  challengeId: string;
  value: string;
}

export function steamAuthPath(nodeId: string): string {
  return `/api/v1/nodes/${encodeURIComponent(nodeId)}/steam-auth`;
}

export function steamAccountsPath(nodeId: string): string {
  return `${steamAuthPath(nodeId)}/accounts`;
}

export function steamAccountPath(nodeId: string, accountId: string): string {
  return `${steamAccountsPath(nodeId)}/${encodeURIComponent(accountId)}`;
}

export function steamAccountActivePath(nodeId: string, accountId: string): string {
  return `${steamAccountPath(nodeId, accountId)}/active`;
}

export function steamAuthOperationPath(nodeId: string, operationId: string): string {
  return `${steamAuthPath(nodeId)}/operations/${encodeURIComponent(operationId)}`;
}

export function steamAuthResponsePath(nodeId: string, operationId: string): string {
  return `${steamAuthOperationPath(nodeId, operationId)}/response`;
}

export function steamAuthCancelPath(nodeId: string, operationId: string): string {
  return `${steamAuthOperationPath(nodeId, operationId)}/cancel`;
}

export const steamAuthApi = {
  list: (nodeId: string) =>
    requestJson<SteamAccounts>(steamAuthPath(nodeId), {
      timeoutMs: DEPLOYMENT_READ_TIMEOUT_MS,
    }),

  /** 新账号认证或原账号重新认证；返回原操作，挑战随后从状态接口读取 */
  begin: (nodeId: string, input: SteamAuthInput) =>
    requestJson<SteamOperation>(steamAccountsPath(nodeId), {
      method: 'POST',
      body: JSON.stringify(input),
      timeoutMs: DEPLOYMENT_SUBMIT_TIMEOUT_MS,
    }),

  /** 读取原认证操作的最新阶段与短时挑战；不重发登录 */
  operation: (nodeId: string, operationId: string) =>
    requestJson<SteamOperation>(steamAuthOperationPath(nodeId, operationId), {
      timeoutMs: DEPLOYMENT_READ_TIMEOUT_MS,
    }),

  /** 204：应答已被消费，结果仍以原操作终态为准 */
  respond: (nodeId: string, operationId: string, input: SteamAuthResponseInput) =>
    requestJson<void>(steamAuthResponsePath(nodeId, operationId), {
      method: 'POST',
      body: JSON.stringify(input),
      timeoutMs: DEPLOYMENT_SUBMIT_TIMEOUT_MS,
    }),

  /** 显式取消原认证；不重放任何凭证 */
  cancel: (nodeId: string, operationId: string) =>
    requestJson<SteamOperation>(steamAuthCancelPath(nodeId, operationId), {
      method: 'POST',
      timeoutMs: DEPLOYMENT_SUBMIT_TIMEOUT_MS,
    }),

  /** 只改变该节点后续部署使用的当前账号，不改写既有实例绑定 */
  setActive: (nodeId: string, accountId: string) =>
    requestJson<void>(steamAccountActivePath(nodeId, accountId), { method: 'PUT' }),

  /**
   * 删除账号缓存：requestId 幂等。返回操作；
   * 查询走节点认证操作接口（action=deleteAccount）。
   */
  remove: (nodeId: string, accountId: string, requestId: string) =>
    requestJson<SteamOperation>(
      `${steamAccountPath(nodeId, accountId)}?requestId=${encodeURIComponent(requestId)}`,
      { method: 'DELETE', timeoutMs: DEPLOYMENT_SUBMIT_TIMEOUT_MS },
    ),
};
