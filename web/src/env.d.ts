/// <reference types="vite/client" />
import type { NodePreviewState } from './state/nodeMode/model';

declare global {
  interface ImportMetaEnv {
    /** 覆盖 Remote 入口地址，仅用于开发联调；生产始终用同源相对路径 */
    readonly VITE_REMOTE_ENTRY?: string;
  }

  interface ImportMeta {
    readonly env: ImportMetaEnv;
  }

  interface Window {
    /**
     * 临时预览控制台入口：仅超级管理、仅在已登录的当前标签页存活期间存在。
     * 预览经正常接口刷新并验证节点已登记；不使用名称、地址、在线情况或列表位置推断目标。
     */
    gsmNodePreview?: {
      enter: (nodeId?: string) => Promise<NodePreviewState>;
      exit: () => void;
      status: () => NodePreviewState;
    };
  }
}

export {};
