export interface FileEntry {
  name: string;
  kind: 'file' | 'directory' | 'other';
  size: string;
  modifiedMs?: number;
  revision?: string;
}

export type FileAction = 'create' | 'writeText' | 'move' | 'copy' | 'delete' | 'archive' | 'extract';
export type ArchiveFormat = 'zip' | '7z' | 'tar' | 'tar.gz' | 'tar.xz' | 'tar.bz2' | 'gz' | 'rar';

export function archiveFormatForName(name: string): ArchiveFormat | undefined {
  const lower = name.toLowerCase();
  for (const format of ['tar.bz2', 'tar.gz', 'tar.xz', 'zip', '7z', 'tar', 'gz', 'rar'] as const) {
    if (lower.endsWith(`.${format}`)) return format;
  }
  return lower.endsWith('.tgz') ? 'tar.gz' : undefined;
}
export interface FileOperation {
  action: FileAction;
  path: string;
  requestId: string;
  scopeVersion: string;
  target?: string;
  kind?: 'file' | 'directory';
  text?: string;
  revision?: string;
  format?: ArchiveFormat;
}
export interface Receipt {
  id?: string;
  status: 'completed' | 'pending' | 'running' | 'failed' | 'needsReview';
  message?: string;
}

export function joinPath(parent: string, name: string): string {
  return parent === '' ? name : `${parent}/${name}`;
}
export function parentPath(path: string): string {
  const index = path.lastIndexOf('/');
  return index < 0 ? '' : path.slice(0, index);
}
export function validName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && !/[\/\\\0]/.test(name);
}
export function requestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const value = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}
export function scopeChanged(status: number, reason: string): boolean {
  return status === 409 && reason.startsWith('[FILE_SCOPE_CHANGED]');
}
export function listQuery(path: string, cursor = '', scopeVersion?: string): string {
  const query = new URLSearchParams();
  if (path) query.set('path', path);
  if (cursor) query.set('cursor', cursor);
  if (scopeVersion) query.set('scopeVersion', scopeVersion);
  const encoded = query.toString();
  return encoded ? `?${encoded}` : '';
}
export function textFormat(text: string): 'lf' | 'crlf' | 'mixed' {
  const crlf = /\r\n/.test(text);
  const lf = /(^|[^\r])\n/.test(text);
  const bareCr = /\r(?!\n)/.test(text);
  return bareCr || (crlf && lf) ? 'mixed' : crlf ? 'crlf' : 'lf';
}
export function preserveTextFormat(text: string, original: string): string {
  const bom = original.startsWith('\ufeff');
  const normalized = text.replace(/^\ufeff/, '').replace(/\r\n/g, '\n');
  return (bom ? '\ufeff' : '') + (textFormat(original) === 'crlf' ? normalized.replace(/\n/g, '\r\n') : normalized);
}
export function languageForPath(path: string): string {
  const name = path.split('/').pop()?.toLowerCase() ?? '';
  if (name === 'dockerfile') return 'dockerfile';
  const extension = name.split('.').pop() ?? '';
  const languages: Record<string, string> = { json: 'javascript', jsonc: 'javascript', js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', ini: 'ini', cfg: 'ini', conf: 'ini', properties: 'ini', yml: 'yaml', yaml: 'yaml', sh: 'shell', bash: 'shell', py: 'python', lua: 'lua', java: 'java', xml: 'xml', html: 'html', css: 'css', md: 'markdown', go: 'go' };
  return languages[extension] ?? 'plaintext';
}
export function transferUrl(value: string): string {
  if (!/^https?:\/\//i.test(value) || /[\s\\\u0000-\u001f\u007f]/u.test(value)) throw new Error('节点传输地址格式无效。');
  const url = new URL(value);
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.hash) {
    throw new Error('节点传输地址格式无效，仅支持不含账户信息或片段的 HTTP(S) 地址。');
  }
  if (location.protocol === 'https:' && url.protocol !== 'https:') {
    throw new Error('当前页面为 HTTPS，浏览器不能安全访问 HTTP 节点地址。');
  }
  return url.href;
}
