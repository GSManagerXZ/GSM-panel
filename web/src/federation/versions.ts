/**
 * 宿主向 MF 共享作用域提供的包版本。
 * 与 package.json 的固定版本保持一致；不动态读取 package.json，
 * 避免依赖半包的 exports 限制。升级依赖时同步修改此文件。
 */
export const SEMI_UI_VERSION = '2.105.2';
export const SEMI_ICONS_VERSION = '2.105.2';
export const HOST_RUNTIME_NAME = 'gsm_panel_host';
export const HOST_RUNTIME_VERSION = '0.1.0';