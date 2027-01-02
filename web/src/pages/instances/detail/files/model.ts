export interface FileEntry {
  name: string;
  kind: 'file' | 'directory' | 'other';
  size: string;
  modifiedMs?: number;
  revision?: string;
  /** Linux 文件能力下普通文件/目录的三位八进制权限，如 755；旧节点与 Windows 不返回 */
  mode?: string;
}

export type FileAction = 'create' | 'writeText' | 'move' | 'copy' | 'delete' | 'archive' | 'extract' | 'setPermissions';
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
  /** 仅 setPermissions：递归时可选、非递归按目标类型二选一 */
  fileMode?: string;
  directoryMode?: string;
  recursive?: boolean;
}
export interface Receipt {
  id?: string;
  status: 'completed' | 'pending' | 'running' | 'failed' | 'needsReview';
  message?: string;
  /** 仅上传批次回执：批次已停止接收新子项，旧票据仍按原号核对 */
  batchClosed?: boolean;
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
export const MAX_TEXT_PREVIEW_BYTES = 256 * 1024;

export type FileCategory =
  | 'directory'
  | 'other'
  | 'config'
  | 'code'
  | 'log'
  | 'text'
  | 'archive'
  | 'image'
  | 'audio'
  | 'video'
  | 'data'
  | 'binary'
  | 'generic';

export interface FileDescriptor {
  category: FileCategory;
  typeLabel: string;
  badge: string;
  autoTextPreview: boolean;
  likelyBinary: boolean;
}

export type SortField = 'name' | 'size' | 'modified';
export type SortDirection = 'asc' | 'desc';

export interface WindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export interface TextPreviewSummary {
  lines: string[];
  totalLines: number;
  truncated: boolean;
  byteLength: number;
}

const CONFIG_EXTENSIONS: Record<string, string> = {
  json: 'JSON 数据',
  jsonc: 'JSONC 配置',
  yml: 'YAML 配置',
  yaml: 'YAML 配置',
  toml: 'TOML 配置',
  ini: 'INI 配置',
  cfg: 'CFG 配置',
  conf: 'CONF 配置',
  properties: 'Properties 配置',
  env: '环境变量',
  xml: 'XML 配置',
  mcmeta: 'MCMETA 元数据',
  vdf: 'VDF 配置',
  acf: 'ACF 清单',
  plist: 'PLIST 配置',
};

const CODE_EXTENSIONS: Record<string, string> = {
  sh: 'Shell 脚本',
  bash: 'Bash 脚本',
  zsh: 'Zsh 脚本',
  bat: '批处理脚本',
  cmd: '命令脚本',
  ps1: 'PowerShell 脚本',
  py: 'Python 脚本',
  js: 'JavaScript',
  mjs: 'ES 模块',
  cjs: 'CommonJS',
  ts: 'TypeScript',
  tsx: 'TypeScript JSX',
  jsx: 'JavaScript JSX',
  lua: 'Lua 脚本',
  java: 'Java 源码',
  go: 'Go 源码',
  rs: 'Rust 源码',
  c: 'C 源码',
  h: 'C 头文件',
  cpp: 'C++ 源码',
  hpp: 'C++ 头文件',
  cs: 'C# 源码',
  php: 'PHP 脚本',
  rb: 'Ruby 脚本',
  sql: 'SQL 脚本',
  css: 'CSS 样式',
  scss: 'SCSS 样式',
  html: 'HTML 文档',
  htm: 'HTML 文档',
  sk: 'Skript 脚本',
};

const LOG_EXTENSIONS: Record<string, string> = {
  log: '日志文件',
  out: '输出日志',
  err: '错误日志',
};

const TEXT_EXTENSIONS: Record<string, string> = {
  txt: '纯文本',
  md: 'Markdown 文档',
  markdown: 'Markdown 文档',
  rst: '文档文本',
  csv: 'CSV 表格',
  tsv: 'TSV 表格',
  lang: '语言文本',
  gitignore: 'Git 忽略规则',
  gitattributes: 'Git 属性',
  dockerignore: 'Docker 忽略规则',
};

const ARCHIVE_EXTENSIONS: Record<string, string> = {
  zip: 'ZIP 压缩包',
  '7z': '7Z 压缩包',
  tar: 'TAR 归档',
  gz: 'GZIP 压缩包',
  tgz: 'TGZ 压缩包',
  bz2: 'BZIP2 压缩包',
  xz: 'XZ 压缩包',
  rar: 'RAR 压缩包',
  jar: 'JAR 程序包',
  war: 'WAR 程序包',
  mrpack: 'Modrinth 整合包',
};

const IMAGE_EXTENSIONS: Record<string, string> = {
  png: 'PNG 图片',
  jpg: 'JPEG 图片',
  jpeg: 'JPEG 图片',
  gif: 'GIF 动图',
  webp: 'WebP 图片',
  svg: 'SVG 矢量图',
  ico: '图标文件',
  bmp: 'BMP 图片',
  avif: 'AVIF 图片',
  tga: 'TGA 贴图',
};

const AUDIO_EXTENSIONS: Record<string, string> = {
  mp3: 'MP3 音频',
  wav: 'WAV 音频',
  ogg: 'OGG 音频',
  flac: 'FLAC 音频',
  aac: 'AAC 音频',
  m4a: 'M4A 音频',
};

const VIDEO_EXTENSIONS: Record<string, string> = {
  mp4: 'MP4 视频',
  mkv: 'MKV 视频',
  webm: 'WebM 视频',
  mov: 'MOV 视频',
  avi: 'AVI 视频',
};

const DATA_EXTENSIONS: Record<string, string> = {
  db: '数据库文件',
  sqlite: 'SQLite 数据库',
  sqlite3: 'SQLite 数据库',
  dat: '数据文件',
  dat_old: '备份数据文件',
  mca: '区块数据',
  mcr: '旧版区块数据',
  nbt: 'NBT 数据',
  ldb: 'LevelDB 数据',
  pak: '资源包数据',
  sav: '存档文件',
  wld: '世界存档',
};

const BINARY_EXTENSIONS: Record<string, string> = {
  exe: '可执行程序',
  dll: '动态链接库',
  so: '共享库',
  dylib: '动态库',
  bin: '二进制文件',
  class: 'Java 字节码',
  wasm: 'WebAssembly',
  msi: '安装包',
  deb: 'DEB 软件包',
  rpm: 'RPM 软件包',
  iso: '镜像文件',
};

const SPECIAL_TEXT_NAMES: Record<string, { category: 'config' | 'code' | 'text'; typeLabel: string; badge: string }> = {
  dockerfile: { category: 'code', typeLabel: 'Dockerfile', badge: 'DOCKER' },
  makefile: { category: 'code', typeLabel: 'Makefile', badge: 'MAKE' },
  readme: { category: 'text', typeLabel: '说明文档', badge: 'README' },
  license: { category: 'text', typeLabel: '许可证文本', badge: 'LIC' },
  notice: { category: 'text', typeLabel: '声明文本', badge: 'TXT' },
  '.env': { category: 'config', typeLabel: '环境变量', badge: 'ENV' },
  '.gitignore': { category: 'text', typeLabel: 'Git 忽略规则', badge: 'GIT' },
  '.dockerignore': { category: 'text', typeLabel: 'Docker 忽略规则', badge: 'IGN' },
};

export function parseEntrySize(size: string): number | null {
  const trimmed = size.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function formatFileSize(size: string): string {
  const bytes = parseEntrySize(size);
  if (bytes === null) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

export function formatExactBytes(size: string): string {
  const bytes = parseEntrySize(size);
  if (bytes === null) return '—';
  return `${bytes.toLocaleString('en-US')} B`;
}

function fileExtension(name: string): string {
  const lower = name.toLowerCase();
  for (const compound of ['tar.gz', 'tar.xz', 'tar.bz2']) {
    if (lower.endsWith(`.${compound}`)) return compound;
  }
  const dot = lower.lastIndexOf('.');
  if (dot <= 0 || dot === lower.length - 1) return '';
  return lower.slice(dot + 1);
}

function shortBadge(ext: string, fallback: string): string {
  if (!ext) return fallback;
  if (ext === 'tar.gz') return 'TGZ';
  if (ext === 'tar.xz') return 'TXZ';
  if (ext === 'tar.bz2') return 'TBZ';
  if (ext === 'properties') return 'PROP';
  if (ext === 'markdown') return 'MD';
  return ext.slice(0, 6).toUpperCase();
}

export function describeFileEntry(entry: Pick<FileEntry, 'name' | 'kind'>): FileDescriptor {
  if (entry.kind === 'directory') {
    return { category: 'directory', typeLabel: '文件夹', badge: 'DIR', autoTextPreview: false, likelyBinary: false };
  }
  if (entry.kind === 'other') {
    return { category: 'other', typeLabel: '特殊条目（不支持操作）', badge: 'OTHER', autoTextPreview: false, likelyBinary: true };
  }
  const lower = entry.name.toLowerCase();
  const special = SPECIAL_TEXT_NAMES[lower];
  if (special) {
    return { category: special.category, typeLabel: special.typeLabel, badge: special.badge, autoTextPreview: true, likelyBinary: false };
  }
  const ext = fileExtension(entry.name);
  if (ext === 'tar.gz' || ext === 'tar.xz' || ext === 'tar.bz2') {
    return { category: 'archive', typeLabel: `${ext.toUpperCase()} 压缩包`, badge: shortBadge(ext, 'ARC'), autoTextPreview: false, likelyBinary: true };
  }
  if (ext in CONFIG_EXTENSIONS) {
    return { category: 'config', typeLabel: CONFIG_EXTENSIONS[ext], badge: shortBadge(ext, 'CFG'), autoTextPreview: true, likelyBinary: false };
  }
  if (ext in CODE_EXTENSIONS) {
    return { category: 'code', typeLabel: CODE_EXTENSIONS[ext], badge: shortBadge(ext, 'CODE'), autoTextPreview: true, likelyBinary: false };
  }
  if (ext in LOG_EXTENSIONS) {
    return { category: 'log', typeLabel: LOG_EXTENSIONS[ext], badge: shortBadge(ext, 'LOG'), autoTextPreview: true, likelyBinary: false };
  }
  if (ext in TEXT_EXTENSIONS) {
    return { category: 'text', typeLabel: TEXT_EXTENSIONS[ext], badge: shortBadge(ext, 'TXT'), autoTextPreview: true, likelyBinary: false };
  }
  if (ext in ARCHIVE_EXTENSIONS) {
    return { category: 'archive', typeLabel: ARCHIVE_EXTENSIONS[ext], badge: shortBadge(ext, 'ZIP'), autoTextPreview: false, likelyBinary: true };
  }
  if (ext in IMAGE_EXTENSIONS) {
    return { category: 'image', typeLabel: IMAGE_EXTENSIONS[ext], badge: shortBadge(ext, 'IMG'), autoTextPreview: ext === 'svg', likelyBinary: ext !== 'svg' };
  }
  if (ext in AUDIO_EXTENSIONS) {
    return { category: 'audio', typeLabel: AUDIO_EXTENSIONS[ext], badge: shortBadge(ext, 'AUD'), autoTextPreview: false, likelyBinary: true };
  }
  if (ext in VIDEO_EXTENSIONS) {
    return { category: 'video', typeLabel: VIDEO_EXTENSIONS[ext], badge: shortBadge(ext, 'VID'), autoTextPreview: false, likelyBinary: true };
  }
  if (ext in DATA_EXTENSIONS) {
    return { category: 'data', typeLabel: DATA_EXTENSIONS[ext], badge: shortBadge(ext, 'DAT'), autoTextPreview: false, likelyBinary: true };
  }
  if (ext in BINARY_EXTENSIONS) {
    return { category: 'binary', typeLabel: BINARY_EXTENSIONS[ext], badge: shortBadge(ext, 'BIN'), autoTextPreview: false, likelyBinary: true };
  }
  return {
    category: 'generic',
    typeLabel: ext ? `${ext.toUpperCase()} 文件` : '普通文件',
    badge: shortBadge(ext, 'FILE'),
    autoTextPreview: false,
    likelyBinary: false,
  };
}

export function canAutoPreviewEntry(entry: FileEntry): boolean {
  if (entry.kind !== 'file') return false;
  const descriptor = describeFileEntry(entry);
  if (!descriptor.autoTextPreview) return false;
  const bytes = parseEntrySize(entry.size);
  return bytes !== null && bytes <= MAX_TEXT_PREVIEW_BYTES;
}

export function canTryTextPreviewEntry(entry: FileEntry): boolean {
  if (entry.kind !== 'file') return false;
  const bytes = parseEntrySize(entry.size);
  return bytes !== null && bytes <= MAX_TEXT_PREVIEW_BYTES;
}

export function buildTextPreview(text: string, maxLines = 120, maxChars = 16_000): TextPreviewSummary {
  const byteLength = new TextEncoder().encode(text).length;
  const normalized = text.replace(/^\ufeff/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const allLines = normalized === '' ? [] : normalized.split('\n');
  const lines: string[] = [];
  let charCount = 0;
  let truncated = false;
  for (let i = 0; i < allLines.length; i++) {
    if (lines.length >= maxLines) {
      truncated = true;
      break;
    }
    const line = allLines[i];
    if (charCount + line.length > maxChars && lines.length > 0) {
      truncated = true;
      break;
    }
    if (line.length > maxChars) {
      lines.push(`${line.slice(0, maxChars)}…`);
      truncated = true;
      break;
    }
    lines.push(line);
    charCount += line.length + 1;
  }
  return { lines, totalLines: allLines.length, truncated, byteLength };
}

function kindRank(kind: FileEntry['kind']): number {
  return kind === 'directory' ? 0 : kind === 'file' ? 1 : 2;
}

export function filterAndSortEntries(
  entries: FileEntry[],
  query: string,
  sortField: SortField,
  sortDirection: SortDirection,
): FileEntry[] {
  const keyword = query.trim().toLowerCase();
  const filtered = keyword === '' ? [...entries] : entries.filter((entry) => entry.name.toLowerCase().includes(keyword));
  const factor = sortDirection === 'asc' ? 1 : -1;
  filtered.sort((a, b) => {
    const rankDiff = kindRank(a.kind) - kindRank(b.kind);
    if (rankDiff !== 0) return rankDiff;
    let diff = 0;
    if (sortField === 'size') {
      const aSize = a.kind === 'file' ? (parseEntrySize(a.size) ?? -1) : -1;
      const bSize = b.kind === 'file' ? (parseEntrySize(b.size) ?? -1) : -1;
      diff = aSize - bSize;
    } else if (sortField === 'modified') {
      diff = (a.modifiedMs ?? -1) - (b.modifiedMs ?? -1);
    }
    if (diff !== 0) return diff * factor;
    return a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' }) * factor;
  });
  return filtered;
}

function clampNumber(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

export function clampWindowRect(
  rect: WindowRect,
  viewport: ViewportSize,
  limits?: { minWidth?: number; minHeight?: number; margin?: number },
): WindowRect {
  const margin = limits?.margin ?? 12;
  const maxWidth = Math.max(280, Math.floor(viewport.width - margin * 2));
  const maxHeight = Math.max(240, Math.floor(viewport.height - margin * 2));
  const minWidth = Math.min(limits?.minWidth ?? 560, maxWidth);
  const minHeight = Math.min(limits?.minHeight ?? 380, maxHeight);
  const width = Math.round(clampNumber(rect.width, minWidth, maxWidth));
  const height = Math.round(clampNumber(rect.height, minHeight, maxHeight));
  const maxX = Math.max(margin, viewport.width - width - margin);
  const maxY = Math.max(margin, viewport.height - height - margin);
  const x = Math.round(clampNumber(rect.x, margin, maxX));
  const y = Math.round(clampNumber(rect.y, margin, maxY));
  return { x, y, width, height };
}

export function defaultWindowRect(
  viewport: ViewportSize,
  preferred: { width: number; height: number; offsetX?: number; offsetY?: number; minWidth?: number; minHeight?: number; margin?: number },
): WindowRect {
  const margin = preferred.margin ?? 12;
  const maxWidth = Math.max(280, Math.floor(viewport.width - margin * 2));
  const maxHeight = Math.max(240, Math.floor(viewport.height - margin * 2));
  const width = Math.min(preferred.width, maxWidth);
  const height = Math.min(preferred.height, maxHeight);
  const x = Math.round((viewport.width - width) / 2) + (preferred.offsetX ?? 0);
  const y = Math.round((viewport.height - height) / 2) + (preferred.offsetY ?? 0);
  return clampWindowRect({ x, y, width, height }, viewport, {
    minWidth: preferred.minWidth,
    minHeight: preferred.minHeight,
    margin,
  });
}

export function resizeWindowRect(
  start: WindowRect,
  nextSize: { width: number; height: number },
  direction: string,
  viewport: ViewportSize,
  limits?: { minWidth?: number; minHeight?: number; margin?: number },
): WindowRect {
  const margin = limits?.margin ?? 12;
  const maxViewportW = Math.max(280, Math.floor(viewport.width - margin * 2));
  const maxViewportH = Math.max(240, Math.floor(viewport.height - margin * 2));
  const minWidth = Math.min(limits?.minWidth ?? 560, maxViewportW);
  const minHeight = Math.min(limits?.minHeight ?? 380, maxViewportH);

  const fromLeft = direction === 'left' || direction === 'topLeft' || direction === 'bottomLeft';
  const fromTop = direction === 'top' || direction === 'topLeft' || direction === 'topRight';

  let x = start.x;
  let y = start.y;
  let width = nextSize.width;
  let height = nextSize.height;

  if (fromLeft) {
    const rightEdge = start.x + start.width;
    const maxW = Math.max(minWidth, rightEdge - margin);
    width = clampNumber(width, minWidth, Math.min(maxViewportW, maxW));
    x = rightEdge - width;
  } else {
    const maxW = Math.max(minWidth, viewport.width - start.x - margin);
    width = clampNumber(width, minWidth, Math.min(maxViewportW, maxW));
  }

  if (fromTop) {
    const bottomEdge = start.y + start.height;
    const maxH = Math.max(minHeight, bottomEdge - margin);
    height = clampNumber(height, minHeight, Math.min(maxViewportH, maxH));
    y = bottomEdge - height;
  } else {
    const maxH = Math.max(minHeight, viewport.height - start.y - margin);
    height = clampNumber(height, minHeight, Math.min(maxViewportH, maxH));
  }

  return clampWindowRect({ x, y, width, height }, viewport, { minWidth, minHeight, margin });
}

export function languageForPath(path: string): string {
  const name = path.split('/').pop()?.toLowerCase() ?? '';
  if (name === 'dockerfile') return 'dockerfile';
  const extension = name.split('.').pop() ?? '';
  const languages: Record<string, string> = { json: 'javascript', jsonc: 'javascript', js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', ini: 'ini', cfg: 'ini', conf: 'ini', properties: 'ini', yml: 'yaml', yaml: 'yaml', sh: 'shell', bash: 'shell', py: 'python', lua: 'lua', java: 'java', xml: 'xml', html: 'html', css: 'css', md: 'markdown', go: 'go' };
  return languages[extension] ?? 'plaintext';
}
/** 节点直连票据地址：只接受明确的 HTTP(S)，HTTPS 页面不降级访问 HTTP。 */
export function directTransferUrl(value: string): string {
  if (!/^https?:\/\//i.test(value) || /[\s\\\u0000-\u001f\u007f]/u.test(value)) throw new Error('节点传输地址格式无效。');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('节点传输地址格式无效。');
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.hash) {
    throw new Error('节点传输地址格式无效，仅支持不含账户信息或片段的 HTTP(S) 地址。');
  }
  if (location.protocol === 'https:' && url.protocol !== 'https:') {
    throw new Error('当前页面为 HTTPS，浏览器不能安全访问 HTTP 节点地址。');
  }
  return url.href;
}

export interface TransferTicketBinding {
  /** 实例文件作用域；模板票据不得使用该分支 */
  instanceId?: string;
  /** 模板文件作用域的节点与模板编号 */
  nodeId?: string;
  templateId?: string;
  /** 本次签发票据/操作编号 */
  transferId: string;
}

export type TransferTargetMode = 'direct' | 'proxy';

export interface TransferTarget {
  mode: TransferTargetMode;
  /** 直连为节点绝对 URL；代理为原样保留的同源相对路径 */
  url: string;
}

/** 只接受可安全放进单个路径段的编号；编码后必须与原文一致，避免编码歧义。 */
function safeTransferPathId(value: string): boolean {
  if (value === '' || value === '.' || value === '..' || /[\/\\?#]/.test(value)) return false;
  try {
    return encodeURIComponent(value) === value;
  } catch {
    return false;
  }
}

/**
 * 面板代理票据地址必须是严格的同源相对路径：
 * /api/v1/instances/{当前实例}/files/transfers/{本次票据}/content
 * 不接受其他同源路径、查询、片段、额外层级、协议相对地址或转义后的路径分隔符。
 */
export function proxyTransferUrl(value: string, binding: TransferTicketBinding): string {
  const { instanceId, nodeId, templateId, transferId } = binding;
  const isTemplate = templateId !== undefined;
  if (!safeTransferPathId(transferId)) {
    throw new Error('面板代理传输地址缺少可核对的操作编号。');
  }
  if (isTemplate) {
    if (!safeTransferPathId(nodeId ?? '') || !safeTransferPathId(templateId)) {
      throw new Error('模板代理传输地址缺少可核对的节点或模板编号。');
    }
  } else if (!safeTransferPathId(instanceId ?? '')) {
    throw new Error('面板代理传输地址缺少可核对的实例或操作编号。');
  }
  if (
    !value.startsWith('/') ||
    value.startsWith('//') ||
    /[\s\\\u0000-\u001f\u007f?#]/u.test(value)
  ) {
    throw new Error('面板代理传输地址格式无效。');
  }
  const expected = isTemplate
    ? ['', 'api', 'v1', 'nodes', nodeId!, 'instance-templates', templateId!, 'files', 'transfers', transferId, 'content']
    : ['', 'api', 'v1', 'instances', instanceId!, 'files', 'transfers', transferId, 'content'];
  const segments = value.split('/');
  if (segments.length !== expected.length || segments.some((segment, index) => segment !== expected[index])) {
    throw new Error(
      isTemplate
        ? '面板代理传输地址与当前模板节点、模板或本次传输编号不匹配，不能使用。'
        : '面板代理传输地址与当前实例或本次传输编号不匹配，不能使用。',
    );
  }
  return value;
}

/**
 * 解析票据地址：绝对 HTTP(S) URL 走节点直连，严格同源相对路径走面板代理。
 * 代理路径必须绑定当前实例与本次票据编号；失败时抛出中文原因，不回退到另一条链路。
 */
export function resolveTransferUrl(value: string, binding: TransferTicketBinding): TransferTarget {
  if (value.startsWith('/')) {
    return { mode: 'proxy', url: proxyTransferUrl(value, binding) };
  }
  return { mode: 'direct', url: directTransferUrl(value) };
}

/**
 * 上传请求参数：代理必须携带同源会话 Cookie 且只允许同源；直连沿用不带凭据的跨源 PUT。
 * 两条链路都禁止重定向，不因失败自动改用另一种方式。
 */
export function transferUploadInit(target: TransferTarget): RequestInit {
  return target.mode === 'proxy'
    ? { method: 'PUT', credentials: 'same-origin', mode: 'same-origin', redirect: 'error' }
    : { method: 'PUT', credentials: 'omit', mode: 'cors', redirect: 'error', referrerPolicy: 'no-referrer' };
}
