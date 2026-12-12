/**
 * 普通进程只读日志的纯逻辑：接口分页解析、按流的跨块 UTF-8 拼接、限长缓冲与状态文案。
 *
 * 这个文件**故意不 import 任何模块**，`node --test` 能直接按 ESM 加载它做回归；
 * 请求与轮询生命周期在 api.ts 与 LogsPanel.tsx。
 */

/** 可见且正在跟随时的轮询间隔；节点日志没有推送通道，代价只是这点延迟 */
export const LOG_POLL_MS = 2_000;
/** 单轮最多顺序读取的页数（4 × 64 KiB），用完让出事件循环，避免历史很长时连续打满节点 */
export const LOG_PAGES_PER_TICK = 4;
/** 让出事件循环后再追下一页的等待 */
export const LOG_TICK_GAP_MS = 120;
/** 读取失败后的自动重试间隔；手动重试不受它限制 */
export const LOG_RETRY_MS = 5_000;
/** 自动重试次数上限：用完就停在错误上等人手动重试，文案与之保持一致 */
export const LOG_AUTO_RETRIES = 1;
/** 进程已停止但节点还没把日志记录标成结束时，最多再等几轮看尾部 */
export const LOG_TAIL_WAIT_TICKS = 3;
/** 每页固定 65536 原始字节，仅用于文案说明 */
export const LOG_PAGE_BYTES = 65_536;
/** 浏览器保留的正文字符上限：超出后丢最早的段，不无限吃内存 */
export const LOG_TEXT_LIMIT = 200_000;
/** 段数上限：防止极碎的分块产生过多 DOM 文本节点 */
export const LOG_SEGMENT_LIMIT = 4_000;

export type LogStream = 'stdout' | 'stderr';

export interface LogQuery {
  /** 已核实的普通进程代次；首次读取时不传，由后端取最新一代 */
  runId?: string;
  /** 已读到的最后序号（十进制字符串）；不传等价 0 */
  afterSeq?: string;
}

/**
 * 日志读取的查询串：首次两个参数都不带；之后固定代次并带游标。
 * 序号按十进制字符串原样传，不转 number，避免超出安全整数后丢精度。
 */
export function logsQueryString(query: LogQuery = {}): string {
  const params = new URLSearchParams();
  if (query.runId !== undefined && query.runId !== '') {
    params.set('runId', query.runId);
  }
  if (query.afterSeq !== undefined && query.afterSeq !== '') {
    params.set('afterSeq', query.afterSeq);
  }
  const text = params.toString();
  return text === '' ? '' : `?${text}`;
}

export interface LogChunk {
  /** 代次内序号，十进制 uint64 字符串 */
  sequence: string;
  stream: LogStream;
  dataBase64: string;
}

/** GET /api/v1/instances/{id}/logs 的一页响应（无 envelope） */
export interface LogPage {
  /** 这页日志所属的普通进程代次；没有可选代次时省略 */
  runId?: string;
  /** 该代次启动时是否开启日志记录 */
  enabled: boolean;
  /** 该代次的日志记录是否已结束 */
  complete: boolean;
  /** 后续读取游标，十进制 uint64 字符串 */
  nextAfterSequence: string;
  /** 本页序号之间是否有不可用的日志 */
  gap: boolean;
  hasMore: boolean;
  /** 节点报告该代次日志全部或部分无法读取 */
  unavailable: boolean;
  /** 节点报告的丢弃块数，十进制字符串 */
  droppedChunks: string;
  chunks: LogChunk[];
}

const U64_PATTERN = /^\d{1,20}$/;
const U64_MAX = 18446744073709551615n;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readU64(value: unknown): string | undefined {
  if (typeof value !== 'string' || !U64_PATTERN.test(value)) {
    return undefined;
  }
  return BigInt(value) <= U64_MAX ? value : undefined;
}

function readChunk(value: unknown): LogChunk | null {
  if (!isRecord(value)) {
    return null;
  }
  const sequence = readU64(value.sequence);
  const stream = value.stream === 'stdout' || value.stream === 'stderr' ? value.stream : undefined;
  if (sequence === undefined || stream === undefined || typeof value.dataBase64 !== 'string') {
    return null;
  }
  return { sequence, stream, dataBase64: value.dataBase64 };
}

/**
 * 解析一页日志。任一块不合契约就整页拒绝：宁可提示「响应不符合契约」并可重试，
 * 也不把半页当成完整输出。`droppedChunks` 缺失按 0 处理（不影响已读内容）。
 */
export function parseLogPage(value: unknown): LogPage | null {
  if (!isRecord(value)) {
    return null;
  }
  const nextAfterSequence = readU64(value.nextAfterSequence);
  if (nextAfterSequence === undefined) {
    return null;
  }
  if (
    typeof value.enabled !== 'boolean' ||
    typeof value.complete !== 'boolean' ||
    typeof value.gap !== 'boolean' ||
    typeof value.hasMore !== 'boolean' ||
    typeof value.unavailable !== 'boolean'
  ) {
    return null;
  }
  if (!Array.isArray(value.chunks)) {
    return null;
  }
  if (value.runId !== undefined && typeof value.runId !== 'string') {
    return null;
  }
  const chunks: LogChunk[] = [];
  for (const item of value.chunks) {
    const chunk = readChunk(item);
    if (chunk === null) {
      return null;
    }
    chunks.push(chunk);
  }
  const runId = typeof value.runId === 'string' && value.runId !== '' ? value.runId : undefined;
  return {
    ...(runId === undefined ? {} : { runId }),
    enabled: value.enabled,
    complete: value.complete,
    nextAfterSequence,
    gap: value.gap,
    hasMore: value.hasMore,
    unavailable: value.unavailable,
    droppedChunks: typeof value.droppedChunks === 'string' ? value.droppedChunks : '0',
    chunks,
  };
}

const ANSI_SEQUENCE =
  // CSI（颜色、光标）与已闭合的 OSC（标题、超链接）；未闭合的 OSC 只去掉 ESC，其余按文本保留
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]{0,1024}(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

/**
 * 日志只按纯文本显示：不解释为 HTML 或终端输入，也不保留不可见的控制序列。
 * CRLF 归一成 LF；单独的回车（进度条式覆盖写）会被去掉。
 * shortcut: 控制序列按块剥离，跨块被切开的转义序列可能残留片段，出现时再改成带残留缓冲的剥离。
 */
export function readableLogText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '')
    .replace(ANSI_SEQUENCE, '')
    .replace(CONTROL_CHARS, '');
}

function decodeBase64Bytes(data: string): Uint8Array | null {
  const normalized = data.replace(/-/g, '+').replace(/_/g, '/');
  try {
    const text = atob(normalized);
    const bytes = new Uint8Array(text.length);
    for (let index = 0; index < text.length; index += 1) {
      bytes[index] = text.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

export interface LogSegment {
  sequence: string;
  stream: LogStream;
  text: string;
}

/** 已读日志的可变缓冲：两条流各持有自己的解码状态，跨块的多字节字符不会被拆坏 */
export interface LogBuffer {
  segments: LogSegment[];
  chars: number;
  /** 因字符上限丢掉的字数 */
  droppedChars: number;
  /** 无法解码或被判定为旧序号的块数 */
  skippedChunks: number;
  lastSequence: string | null;
  decoders: Record<LogStream, TextDecoder>;
}

export function createLogBuffer(): LogBuffer {
  return {
    segments: [],
    chars: 0,
    droppedChars: 0,
    skippedChunks: 0,
    lastSequence: null,
    decoders: {
      stdout: new TextDecoder('utf-8', { fatal: false }),
      stderr: new TextDecoder('utf-8', { fatal: false }),
    },
  };
}

function accumulate(buffer: LogBuffer, segment: LogSegment, limit: number): void {
  buffer.segments.push(segment);
  buffer.chars += segment.text.length;
  while (
    buffer.chars > limit ||
    buffer.segments.length > LOG_SEGMENT_LIMIT
  ) {
    const oldest = buffer.segments.shift();
    if (oldest === undefined) {
      buffer.chars = 0;
      break;
    }
    buffer.chars -= oldest.text.length;
    buffer.droppedChars += oldest.text.length;
  }
}

/**
 * 把一页日志并入缓冲。序号不前进的块丢弃（防重复回放），
 * 超长的部分丢最早的段：只保证最近的输出可读，不无限占内存。
 * 该代次日志已读到底（complete && !hasMore）时收尾解码器，不悄悄丢掉残缺 UTF-8 尾部。
 */
export function appendLogPage(buffer: LogBuffer, page: LogPage, limit = LOG_TEXT_LIMIT): void {
  for (const chunk of page.chunks) {
    const sequence = readU64(chunk.sequence);
    if (sequence === undefined) {
      buffer.skippedChunks += 1;
      continue;
    }
    if (buffer.lastSequence !== null && BigInt(sequence) <= BigInt(buffer.lastSequence)) {
      buffer.skippedChunks += 1;
      continue;
    }
    const bytes = decodeBase64Bytes(chunk.dataBase64);
    if (bytes === null) {
      buffer.skippedChunks += 1;
      buffer.lastSequence = sequence;
      continue;
    }
    const decoded = buffer.decoders[chunk.stream].decode(bytes, { stream: true });
    buffer.lastSequence = sequence;
    const text = readableLogText(decoded);
    if (text === '') {
      continue;
    }
    accumulate(buffer, { sequence, stream: chunk.stream, text }, limit);
  }
  if (page.complete && !page.hasMore) {
    flushLogDecoders(buffer, limit);
  }
}

/**
 * 收尾解码：把两条流里尚未完成的字节按 UTF-8 替换字符输出，
 * 避免最后一个多字节字符被切在半截时静默消失。
 */
export function flushLogDecoders(buffer: LogBuffer, limit = LOG_TEXT_LIMIT): void {
  const sequence = buffer.lastSequence ?? '0';
  for (const stream of ['stdout', 'stderr'] as LogStream[]) {
    const tail = readableLogText(buffer.decoders[stream].decode());
    if (tail !== '') {
      accumulate(buffer, { sequence, stream, text: tail }, limit);
    }
  }
}

/** 当前缓冲的全部文本：按到达顺序合并 stdout 与 stderr，不解释任何转义 */
export function logText(buffer: LogBuffer): string {
  let text = '';
  for (const segment of buffer.segments) {
    text += segment.text;
  }
  return text;
}

export type LogPhase = 'loading' | 'following' | 'ended' | 'notRecorded' | 'noRun' | 'empty' | 'error';

export interface LogStateInput {
  /** 是否已成功读到过至少一页；false 时只可能是正在首次读取 */
  ready: boolean;
  /** 最近一次读取失败的原因；成功后清空 */
  error: string | null;
  /** 已绑定或最近一页返回的普通进程代次 */
  runId?: string;
  enabled: boolean;
  complete: boolean;
  hasMore: boolean;
  /** 已显示的段数 */
  segments: number;
  /** 该代次是否仍在运行（运行中或停止中） */
  live: boolean;
}

export interface LogState {
  phase: LogPhase;
  headline: string;
  note: string;
}

/** 状态行的口径：未读到第一页、未开启记录、没有代次、空输出、跟随中与已到末尾分别是不同情形 */
export function describeLogs(input: LogStateInput): LogState {
  if (input.error !== null) {
    return { phase: 'error', headline: '读取日志失败', note: input.error };
  }
  if (!input.ready) {
    return {
      phase: 'loading',
      headline: '正在读取进程日志',
      note: '首次读取不指定代次，取最新一代普通进程的输出。',
    };
  }
  if (input.runId === undefined) {
    return {
      phase: 'noRun',
      headline: '还没有普通进程运行代次',
      note: '启动实例后，这里会显示节点已记录的 stdout / stderr。',
    };
  }
  if (!input.enabled) {
    return {
      phase: 'notRecorded',
      headline: '该代次未记录日志',
      note: '在「编辑实例」勾选「记录进程日志」后，下一次启动的代次才会记录输出。',
    };
  }
  if (input.hasMore && !input.live) {
    return {
      phase: 'following',
      headline: '正在补读剩余日志',
      note: '还有未读取的分页，读完会停在末尾。',
    };
  }
  if (input.segments === 0) {
    return input.live
      ? {
          phase: 'following',
          headline: '正在等待输出',
          note: '进程已启动但还没有记录到 stdout / stderr。',
        }
      : {
          phase: 'empty',
          headline: '这个代次还没有输出',
          note: '进程没有产生 stdout / stderr，或这些输出已被节点丢弃。',
        };
  }
  if (input.live) {
    return {
      phase: 'following',
      headline: '正在跟随最新输出',
      note: '每 2 秒按序号读取新内容；只读，不发送任何输入。',
    };
  }
  return {
    phase: 'ended',
    headline: '已读取到日志末尾',
    note: input.complete
      ? '该代次已结束，这里保留最后读取到的内容。'
      : '节点仍在写这个代次的日志记录；稍后重试可读到后续内容。',
  };
}

/** 读取失败的中文说明：区分登录/权限、代次不存在、节点暂不可读与网络中断 */
export function logErrorText(status: number | undefined, reason: string): string {
  const tail = reason === '' ? '' : `（${reason}）`;
  if (status === 401 || status === 403) {
    return `登录状态已失效或没有这个实例的日志权限（HTTP ${status}${tail}）；请刷新页面，或联系管理员核对实例分配。`;
  }
  if (status === 404) {
    return `指定的运行代次不存在或无权访问（HTTP 404${tail}）；可重新读取最新代次。`;
  }
  if (status === 503) {
    return `节点插件或 Runner 暂不能读取日志（HTTP 503${tail}，可能为旧版本或未就绪）；可稍后重试。`;
  }
  if (status === undefined || status === 0) {
    return `无法连接面板后端，未读到日志${tail}；请确认服务可用后重试。`;
  }
  return `读取日志失败（HTTP ${status}${tail}）；可重试，不会重放任何操作。`;
}
