/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** 覆盖 Remote 入口地址，仅用于开发联调；生产始终用同源相对路径 */
  readonly VITE_REMOTE_ENTRY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}