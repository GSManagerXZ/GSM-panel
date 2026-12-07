/**
 * 面板自带的接口文档。
 * 后端在编译时把 api/openapi.json 嵌入二进制，通过同一个同源地址提供读取与下载；
 * 页面只读这份运行时文档，不维护手写接口清单。
 */
import { requestJson } from './http';

export const OPENAPI_DOC_PATH = '/api/v1/openapi.json';

export const OPENAPI_DOWNLOAD_NAME = 'gsm-panel-openapi.json';

/** 文档随编译更新，禁止任何中间层缓存；内容原样返回，由调用方解析 */
export function fetchOpenAPIDocument(): Promise<unknown> {
  return requestJson<unknown>(OPENAPI_DOC_PATH, { cache: 'no-store' });
}
