/**
 * 宿主与 Remote 之间的插槽契约。
 * 该文件只含常量和类型，两种构建各自编译，运行时不会共享代码。
 */
import type { ReactNode } from 'react';

/** Remote 全局唯一 ID，与 vite.remote.config.ts 的 federation name 一致 */
export const REMOTE_ID = 'gsm_verify_remote';

/** Remote 导出的组件名，与 exposes 的键去掉前缀后一致 */
export const REMOTE_EXPORT = 'Remote';

/** 宿主当前实现的插槽协议版本 */
export const HOST_PROTOCOL_VERSION = '1.0.0';

/** 宿主接受的 Remote 协议范围（Remote 用在 remoteMeta 中） */
export const HOST_SUPPORTED_REMOTE_RANGE = '>=1.0.0 <2.0.0';

/** 三个插槽名，与开发文档一致 */
export const SLOT_NAMES = ['dashboard', 'config', 'page'] as const;

export type SlotName = (typeof SLOT_NAMES)[number];

/** Remote 自述信息，挂载前由宿主校验 */
export interface RemoteMeta {
  /** 稳定 ID */
  id: string;
  /** Remote 实现的插槽协议版本 */
  protocolVersion: string;
  /** Remote 支持宿主协议的语义化版本范围 */
  compatibleHostRange: string;
  /** 导出的组件名列表 */
  exports: string[];
}

/** 后端 /api/v1/health 的公开响应 */
export interface HealthResponse {
  status?: string;
  version?: string;
  initialized?: boolean;
  webReady?: boolean;
}

/** 后端 /api/v1/status 中单个组件的状态，字段按契约可选，缺失即不展示 */
export interface ComponentStatus {
  status?: string;
  version?: string;
  endpoint?: string;
  tools?: string[];
  remoteId?: string;
}

export interface PanelComponents {
  panel?: ComponentStatus;
  database?: ComponentStatus;
  rest?: ComponentStatus;
  mcp?: ComponentStatus;
  federation?: ComponentStatus;
}

export interface PanelTransport {
  https?: boolean;
  warning?: boolean;
}

/** 后端 /api/v1/status 的响应（真实版本与框架状态） */
export interface PanelStatus {
  deploymentMode?: 'plugins' | 'standard' | 'unavailable';
  version?: string;
  ready?: boolean;
  components?: PanelComponents;
  transport?: PanelTransport;
}

export interface SessionUser {
  username: string;
  role: string;
  /** 个人中心控制右下角常驻 AI 助手入口，默认开启 */
  assistantDockVisible: boolean;
  /** 个人中心设置的无专属背景页面背景图片 URL；空字符串表示使用默认背景 */
  pageBackgroundUrl?: string;
}

/** 宿主提供给 Remote 的共享模块实例，用于核对单例是否真正复用 */
export interface HostSharedModules {
  react: unknown;
  reactDom: unknown;
  semi: unknown;
  semiIcons: unknown;
}

export interface HostRuntime {
  name: string;
  protocolVersion: string;
  shared: HostSharedModules;
}

/** Remote 挂载后回报的诊断信息 */
export interface RemoteReport {
  slot: SlotName;
  id: string;
  protocolVersion: string;
  reactVersion: string;
  semiVersion: string;
  sameReactInstance: boolean;
  sameSemiInstance: boolean;
}

/** 插槽组件（Remote 导出）接收的属性 */
export interface SlotProps {
  slot: SlotName;
  status: PanelStatus;
  session: SessionUser;
  host: HostRuntime;
  report: (report: RemoteReport) => void;
}

/**
 * Remote 导出的插槽组件。
 * 返回类型限定为 ReactNode，宿主才能直接当组件渲染，不必在调用处强转。
 */
export type RemoteComponent = (props: SlotProps) => ReactNode;
