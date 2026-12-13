/**
 * 面板正式节点模式（单节点 / 多节点）接口封装。
 * 契约来自本轮 OpenAPI：仅超级管理可读写；`singleNodeId` 只在单节点模式且确实只有一个
 * 已登记节点时给出，`localNodeId` 来自安装器核实的本机 Agent 稳定 ID，缺省表示没有本机记录。
 * 浏览器只读这两个非秘密字段，不推断节点、不保存离线副本。
 */
import { requestJson } from './http';

export const PANEL_NODE_MODE_PATH = '/api/v1/panel/node-mode';

/** 正式模式：single 省略重复选目标，multi 保留名册与逐节点目标 */
export type PanelNodeMode = 'single' | 'multi';

export interface PanelNodeModeView {
  mode: PanelNodeMode;
  /** 已登记节点数，按登记计算，不按在线数 */
  nodeCount: number;
  /** 单节点模式下由面板持久保存的目标节点；零节点或多节点缺省 */
  singleNodeId?: string;
  /** 安装器核实的本机 Agent 稳定 ID；旧库没有本机记录时缺省 */
  localNodeId?: string;
}

export interface PanelNodeModeInput {
  mode: PanelNodeMode;
}

export const nodeModeApi = {
  get: () => requestJson<PanelNodeModeView>(PANEL_NODE_MODE_PATH),

  /** 409 表示当前节点数不满足切换条件；原因由后端给出，页面原样展示 */
  set: (mode: PanelNodeMode) =>
    requestJson<PanelNodeModeView>(PANEL_NODE_MODE_PATH, {
      method: 'PUT',
      body: JSON.stringify({ mode } satisfies PanelNodeModeInput),
    }),
};
