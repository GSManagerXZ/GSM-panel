/**
 * 节点端口池编辑的纯逻辑：范围草稿、闭区间校验、对外显示主机校验、脏检查与台账状态词。
 * 不依赖 React、不发请求，也不做运行时 import（便于 `node --test` 直接加载）；后端仍会重新校验。
 */
import type { NodePortPool, PortRange } from '../../api/portPool';

export const MAX_PORT = 65535;

export interface RangeDraft {
  start?: number;
  end?: number;
}

export interface PoolDraft {
  tcp: RangeDraft[];
  udp: RangeDraft[];
  displayHost: string;
}

export type PoolProtocol = 'tcp' | 'udp';
export type PoolTone = 'green' | 'amber' | 'grey' | 'red';

export function emptyPoolDraft(): PoolDraft {
  return { tcp: [], udp: [], displayHost: '' };
}

export function draftFromPool(pool: NodePortPool | undefined): PoolDraft {
  if (pool === undefined) {
    return emptyPoolDraft();
  }
  return {
    tcp: (pool.tcp ?? []).map((range) => ({ start: range.start, end: range.end })),
    udp: (pool.udp ?? []).map((range) => ({ start: range.start, end: range.end })),
    displayHost: pool.displayHost ?? '',
  };
}

export function addRangeDraft(draft: PoolDraft, protocol: PoolProtocol): PoolDraft {
  const rows = draft[protocol];
  return {
    ...draft,
    [protocol]: [...rows, { start: undefined, end: undefined }],
  };
}

export function updateRangeDraft(
  draft: PoolDraft,
  protocol: PoolProtocol,
  index: number,
  patch: Partial<RangeDraft>,
): PoolDraft {
  return {
    ...draft,
    [protocol]: draft[protocol].map((row, cursor) =>
      cursor === index ? { ...row, ...patch } : row,
    ),
  };
}

export function removeRangeDraft(
  draft: PoolDraft,
  protocol: PoolProtocol,
  index: number,
): PoolDraft {
  return {
    ...draft,
    [protocol]: draft[protocol].filter((_row, cursor) => cursor !== index),
  };
}

function validPort(value: number | undefined): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_PORT
  );
}

/** 只判断能否作为显示主机：IPv4/IPv6 字面量或 ASCII 主机名；端口、协议与路径另行拒绝 */
export function isHostLiteral(value: string): boolean {
  const text = value.trim();
  if (text === '') {
    return false;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) {
    return text.split('.').every((part) => Number(part) <= 255);
  }
  if (!text.includes(':') || !/^[0-9A-Fa-f:.]+$/.test(text)) {
    return false;
  }
  try {
    const url = new URL(`http://[${text}]/`);
    return url.hostname.startsWith('[');
  } catch {
    return false;
  }
}

function hostnameError(host: string): string | undefined {
  if (host.length > 253) {
    return '主机名最多 253 个字符';
  }
  const trimmed = host.endsWith('.') ? host.slice(0, -1) : host;
  if (trimmed === '') {
    return '请填写主机名或 IP';
  }
  for (const label of trimmed.split('.')) {
    if (label === '' || label.length > 63) {
      return '主机名每段须为 1–63 个字符';
    }
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label)) {
      return '主机名只能包含字母、数字和连字符，且不能以连字符开头或结尾';
    }
  }
  return undefined;
}

/**
 * 对外显示地址：只接受主机名或 IP，不含 scheme、路径和端口。
 * 允许 `[IPv6]` 写法并去掉方括号；带作用域的 IPv6 与国际化域名不接受。
 */
export function normalizeDisplayHost(raw: string): { host?: string; error?: string } {
  const host = raw.trim();
  if (host === '') {
    return { host: '' };
  }
  if (/\s/.test(host)) {
    return { error: '对外显示地址不能包含空白字符' };
  }
  if (/:\/\//.test(host) || /[/?#@]/.test(host)) {
    return { error: '只填主机名或 IP，不要带 http://、路径、查询或管理端口' };
  }
  if (host.startsWith('[') || host.endsWith(']')) {
    if (!(host.startsWith('[') && host.endsWith(']'))) {
      return { error: 'IPv6 方括号不成对；可以只填地址本身' };
    }
    const inner = host.slice(1, -1);
    if (!inner.includes(':') || !isHostLiteral(inner) || inner.includes('%')) {
      return { error: '方括号内必须是未带作用域的 IPv6 地址' };
    }
    return { host: inner };
  }
  if (host.includes('%')) {
    return { error: '不要带 IPv6 作用域（% 后面的接口名）' };
  }
  if (isHostLiteral(host)) {
    return { host };
  }
  if (/[^\x20-\x7E]/.test(host)) {
    return { error: '只接受 ASCII 主机名；国际化域名请填写 ASCII 形式' };
  }
  const error = hostnameError(host);
  return error === undefined ? { host } : { error };
}

export interface PoolValue {
  tcp: PortRange[];
  udp: PortRange[];
  displayHost: string;
}

export interface PoolValidation {
  /** key: `tcp.0.start` / `udp.1.end` / `displayHost` */
  errors: Record<string, string>;
  /** 整体有效时才给出按起点排序、可直接提交的范围 */
  value?: PoolValue;
}

function validateRanges(
  protocol: PoolProtocol,
  rows: RangeDraft[],
): { errors: Record<string, string>; ranges?: PortRange[] } {
  const errors: Record<string, string> = {};
  const valid: Array<{ index: number; range: PortRange }> = [];
  rows.forEach((row, index) => {
    const start = row.start;
    const end = row.end;
    const startOk = validPort(start);
    const endOk = validPort(end);
    if (!startOk) {
      errors[`${protocol}.${index}.start`] = '起始端口必须是 1–65535 的整数';
    }
    if (!endOk) {
      errors[`${protocol}.${index}.end`] = '结束端口必须是 1–65535 的整数';
    }
    if (startOk && endOk) {
      if (start > end) {
        errors[`${protocol}.${index}.start`] = '起始端口不能大于结束端口';
      } else {
        valid.push({ index, range: { start, end } });
      }
    }
  });
  if (Object.keys(errors).length > 0) {
    return { errors };
  }
  valid.sort((left, right) => left.range.start - right.range.start);
  for (let cursor = 1; cursor < valid.length; cursor += 1) {
    if (valid[cursor].range.start <= valid[cursor - 1].range.end) {
      errors[`${protocol}.${valid[cursor].index}.start`] =
        '与上一段范围重叠，请合并或调整后再保存';
    }
  }
  if (Object.keys(errors).length > 0) {
    return { errors };
  }
  return { errors, ranges: valid.map((item) => item.range) };
}

export function validatePoolDraft(draft: PoolDraft): PoolValidation {
  const errors: Record<string, string> = {};
  const tcp = validateRanges('tcp', draft.tcp);
  const udp = validateRanges('udp', draft.udp);
  Object.assign(errors, tcp.errors, udp.errors);
  const host = normalizeDisplayHost(draft.displayHost);
  if (host.error !== undefined) {
    errors.displayHost = host.error;
  }
  if (Object.keys(errors).length > 0 || tcp.ranges === undefined || udp.ranges === undefined) {
    return { errors };
  }
  return {
    errors,
    value: { tcp: tcp.ranges, udp: udp.ranges, displayHost: host.host ?? '' },
  };
}

function draftSignature(draft: PoolDraft): string {
  const rows = (items: RangeDraft[]) =>
    items.map((row) => [row.start ?? null, row.end ?? null] as const);
  return JSON.stringify({
    tcp: rows(draft.tcp),
    udp: rows(draft.udp),
    displayHost: draft.displayHost.trim(),
  });
}

function poolSignature(pool: NodePortPool | undefined): string {
  if (pool === undefined) {
    return draftSignature(emptyPoolDraft());
  }
  return draftSignature(draftFromPool(pool));
}

/** 有未保存修改；无效输入也算脏，保存时会先给出逐段错误 */
export function poolDirty(draft: PoolDraft, pool: NodePortPool | undefined): boolean {
  return draftSignature(draft) !== poolSignature(pool);
}

export function rangePortCount(ranges: PortRange[] | undefined): number {
  return (ranges ?? []).reduce((total, range) => total + (range.end - range.start + 1), 0);
}

/** 协议列表转可读标签；未知词原样显示，不猜语义 */
export function protocolNames(protocols: string[] | undefined): string {
  const list = (protocols ?? []).map((item) => item.trim()).filter((item) => item !== '');
  if (list.length === 0) {
    return '—';
  }
  return list
    .map((item) => {
      const normalized = item.toLowerCase();
      return normalized === 'tcp' || normalized === 'udp' ? normalized.toUpperCase() : item;
    })
    .join(' + ');
}

export interface PoolStatusMeta {
  label: string;
  tone: PoolTone;
  known: boolean;
}

export function portStatusMeta(status: string | undefined): PoolStatusMeta {
  switch ((status ?? '').trim()) {
    case 'available':
      return { label: '待分配', tone: 'grey', known: true };
    case 'reserved':
      return { label: '分配中', tone: 'amber', known: true };
    case 'assigned':
      return { label: '已分配', tone: 'green', known: true };
    case 'needsReview':
    case 'needs_review':
      return { label: '待核查', tone: 'amber', known: true };
    default: {
      const raw = (status ?? '').trim();
      return {
        label: raw === '' ? '未返回状态' : raw,
        tone: 'grey',
        known: false,
      };
    }
  }
}

/** 409 可能来自版本变化，也可能只是占用阻碍缩池；仅前者必须先重新读取 */
export function isPoolVersionConflict(reason: string | undefined): boolean {
  return /端口池版本|版本已变化|版本冲突|version\s*conflict/i.test(reason ?? '');
}

/** 台账为空时的说明：先区分「池未配置」和「池内数字都已占用/待核查」 */
export function ledgerEmptyText(pool: NodePortPool | undefined): string {
  const configured = rangePortCount(pool?.tcp) + rangePortCount(pool?.udp) > 0;
  return configured
    ? '端口池中没有可显示的数字，或当前页已超出总数；可刷新或回到第一页。'
    : '尚未配置端口范围。保存 TCP/UDP 范围后，这里会按端口列出协议组、状态与占用实例。';
}
