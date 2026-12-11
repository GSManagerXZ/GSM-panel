/**
 * 实例端口变量、自动宿主端口、端口归属与连接地址的纯逻辑。
 * 不依赖 React、不发请求；提交形状与后端 internal/ports 的约定一致，
 * 服务端仍会重新校验并分配，前端只负责把规则说清楚、把明显错误挡在提交前。
 */
import type {
  InstanceConfig,
  InstanceConnection,
  InstancePort,
  InstancePortAssignment,
  PortChange,
} from '../../api/instances';

export const MAX_PORT = 65535;
export const PORT_VARIABLE_SOURCE = String.raw`\{gsm_port([1-9][0-9]{0,4})(?:_(tcp|udp))?\}`;

export type VariableProtocol = 'both' | 'tcp' | 'udp';

export interface PortVariable {
  raw: string;
  id: number;
  protocol: VariableProtocol;
}

/** 变量编号 N 不是范围偏移；N 只区分变量组 */
export function portVariableName(id: number, protocol: VariableProtocol): string {
  const suffix = protocol === 'tcp' ? '_tcp' : protocol === 'udp' ? '_udp' : '';
  return `{gsm_port${id}${suffix}}`;
}

/** 只识别保留前缀；其他花括号、转义和 Shell 语法不解释 */
export function parsePortVariables(command: string): PortVariable[] {
  const pattern = new RegExp(PORT_VARIABLE_SOURCE, 'g');
  const found: PortVariable[] = [];
  const seen = new Set<string>();
  for (const match of command.matchAll(pattern)) {
    const raw = match[0];
    const id = Number(match[1]);
    // 后端同样要求编号 1–65535；超出范围视为无效变量，留给提交时由服务端报错
    if (!Number.isInteger(id) || id < 1 || id > MAX_PORT) {
      continue;
    }
    if (seen.has(raw)) {
      continue;
    }
    seen.add(raw);
    found.push({
      raw,
      id,
      protocol: match[2] === 'tcp' ? 'tcp' : match[2] === 'udp' ? 'udp' : 'both',
    });
  }
  return found;
}

export interface AutoPortHint {
  containerPort?: number;
  /** 按容器端口生成的专用变量，推荐直接复用 */
  dedicated?: string;
  /** 同一容器端口的 TCP/UDP 都自动分配时，才可能共用一个号码 */
  generic?: string;
  bothProtocols: boolean;
}

/**
 * Docker 自动宿主端口的稳定变量：编号取容器端口（N=containerPort）。
 * 两协议同目标共用号码时才有通用 `{gsm_portN}`；拆分时只有专用变量可用。
 */
export function autoPortHint(ports: InstancePort[], index: number): AutoPortHint {
  const port = ports[index];
  if (port === undefined) {
    return { bothProtocols: false };
  }
  const n = port.containerPort;
  if (!Number.isInteger(n) || n < 1 || n > MAX_PORT) {
    return { bothProtocols: false };
  }
  const protocol: 'tcp' | 'udp' = port.protocol === 'udp' ? 'udp' : 'tcp';
  const paired = ports.some((item, cursor) => {
    if (cursor === index || item.autoHostPort !== true || item.containerPort !== n) {
      return false;
    }
    return (item.protocol === 'udp' ? 'udp' : 'tcp') !== protocol;
  });
  return {
    containerPort: n,
    dedicated: portVariableName(n, protocol),
    ...(paired ? { generic: portVariableName(n, 'both') } : {}),
    bothProtocols: paired,
  };
}

/** 自动分配行必须省略 hostPort；手动行保持数字端口 */
export function submissionConfig(config: InstanceConfig): InstanceConfig {
  if (config.mode !== 'docker') {
    return config;
  }
  return {
    ...config,
    ports: (config.ports ?? []).map((port) => {
      const hostIp =
        port.hostIp === undefined || port.hostIp.trim() === ''
          ? {}
          : { hostIp: port.hostIp.trim() };
      const protocol = port.protocol === 'udp' ? { protocol: 'udp' as const } : {};
      if (port.autoHostPort === true) {
        return { containerPort: port.containerPort, ...hostIp, ...protocol, autoHostPort: true };
      }
      return {
        hostPort: port.hostPort ?? 0,
        containerPort: port.containerPort,
        ...hostIp,
        ...protocol,
      };
    }),
  };
}

/**
 * 编辑时复核 Docker 端口行：自动行要求容器端口有效且同目标同协议只自动一次；
 * 手动行要求宿主端口有效并避免同一主机/端口/协议重复。服务端仍会重新校验。
 */
export function validateDockerPorts(config: InstanceConfig | undefined): Record<string, string> {
  const errors: Record<string, string> = {};
  if (config === undefined || config.mode !== 'docker') {
    return errors;
  }
  const autoKeys = new Set<string>();
  const manualKeys = new Set<string>();
  (config.ports ?? []).forEach((port, index) => {
    const containerOk =
      Number.isInteger(port.containerPort) &&
      port.containerPort >= 1 &&
      port.containerPort <= MAX_PORT;
    if (!containerOk) {
      errors[`ports.${index}.containerPort`] = '容器端口必须是 1–65535 的整数';
    }
    const protocol = port.protocol === 'udp' ? 'udp' : 'tcp';
    if (port.autoHostPort === true) {
      if (!containerOk) {
        errors[`ports.${index}.containerPort`] =
          '自动分配需要 1–65535 的整数容器端口，变量编号取自它';
        return;
      }
      const key = `${port.containerPort}|${protocol}`;
      if (autoKeys.has(key)) {
        errors[`ports.${index}.containerPort`] =
          '同一容器端口的同协议映射只能启用一次自动分配；额外映射请手动填写宿主端口';
      }
      autoKeys.add(key);
      return;
    }
    const hostOk =
      typeof port.hostPort === 'number' &&
      Number.isInteger(port.hostPort) &&
      port.hostPort >= 1 &&
      port.hostPort <= MAX_PORT;
    if (!hostOk) {
      errors[`ports.${index}.hostPort`] = '宿主端口必须是 1–65535 的整数';
    }
    const key = `${port.hostIp?.trim() ?? ''}|${port.hostPort ?? ''}|${protocol}`;
    if (manualKeys.has(key)) {
      errors[`ports.${index}.hostPort`] = '同一主机地址、端口和协议重复映射';
    }
    manualKeys.add(key);
  });
  return errors;
}

export interface AssignmentUsage {
  used: boolean;
  reasons: string[];
}

/** 该归属是否仍被当前（未保存的）配置引用：引用时不能只释放，只能换号或先移除引用 */
export function assignmentUsage(
  assignment: InstancePortAssignment,
  config: InstanceConfig | undefined,
): AssignmentUsage {
  if (config === undefined) {
    return {
      used: true,
      reasons: ['没有读取到已保存配置，无法确认该端口是否仍被引用；请刷新实例后再操作。'],
    };
  }
  const reasons: string[] = [];
  const command = config.startCommand ?? '';
  for (const variable of assignment.variables ?? []) {
    if (variable !== '' && command.includes(variable)) {
      reasons.push(`启动命令仍引用 ${variable}`);
    }
  }
  if (config.mode === 'docker') {
    for (const port of config.ports ?? []) {
      if (port.hostPort !== assignment.port) {
        continue;
      }
      const target = `${port.containerPort}/${port.protocol === 'udp' ? 'udp' : 'tcp'}`;
      reasons.push(
        port.autoHostPort === true
          ? `端口映射 ${target} 仍使用自动分配的宿主端口 ${assignment.port}`
          : `端口映射 ${target} 仍使用宿主端口 ${assignment.port}`,
      );
    }
  }
  return { used: reasons.length > 0, reasons: Array.from(new Set(reasons)) };
}

export interface AssignmentDraft {
  /** 用途输入；保存时与已保存值比较，变化才提交 */
  purpose: string;
  released: boolean;
  /** 换到的新端口；不填表示不换号 */
  replacement?: number;
}

export type AssignmentDrafts = Record<number, AssignmentDraft>;

export function draftForAssignment(assignment: InstancePortAssignment): AssignmentDraft {
  return {
    purpose: assignment.purpose ?? '',
    released: false,
    replacement: undefined,
  };
}

export function draftsFromAssignments(
  assignments: InstancePortAssignment[],
): AssignmentDrafts {
  const drafts: AssignmentDrafts = {};
  for (const assignment of assignments) {
    drafts[assignment.port] = draftForAssignment(assignment);
  }
  return drafts;
}

export interface PortChangesSuccess {
  ok: true;
  changes: PortChange[];
}

export interface PortChangesFailure {
  ok: false;
  /** key: `port.<端口>` */
  errors: Record<string, string>;
}

/**
 * 把界面上的释放弃用、换号与用途修改合成 portChanges。
 * 仍被当前配置引用的端口只允许换号；换号目标不能是此实例已有的端口。
 */
export function buildPortChanges(
  assignments: InstancePortAssignment[],
  drafts: AssignmentDrafts,
  config: InstanceConfig | undefined,
): PortChangesSuccess | PortChangesFailure {
  const errors: Record<string, string> = {};
  const changes: PortChange[] = [];
  const owned = new Set(assignments.map((assignment) => assignment.port));
  const replacements = new Set<number>();

  for (const assignment of assignments) {
    const draft = drafts[assignment.port];
    if (draft === undefined) {
      continue;
    }
    const key = `port.${assignment.port}`;
    if (draft.released && draft.replacement !== undefined) {
      errors[key] = '不能同时释放和换号；请只选择其中一种。';
      continue;
    }
    if (draft.released) {
      const usage = assignmentUsage(assignment, config);
      if (usage.used) {
        errors[key] = `该端口仍被当前配置使用（${usage.reasons.join('；')}）；请先移除引用，或改用换号。`;
        continue;
      }
      changes.push({ port: assignment.port, release: true });
      continue;
    }

    const change: PortChange = { port: assignment.port };
    let touched = false;
    if (draft.replacement !== undefined) {
      const next = draft.replacement;
      if (!Number.isInteger(next) || next < 1 || next > MAX_PORT) {
        errors[key] = '换号必须填写 1–65535 的整数端口。';
        continue;
      }
      if (next === assignment.port) {
        errors[key] = '换号必须填写与当前不同的端口。';
        continue;
      }
      if (owned.has(next)) {
        errors[key] = `端口 ${next} 已归属此实例；要使用它请直接修改原归属，而不是重复占号。`;
        continue;
      }
      if (replacements.has(next)) {
        errors[key] = `端口 ${next} 已在另一次换号中使用。`;
        continue;
      }
      replacements.add(next);
      change.replacementPort = next;
      touched = true;
    }

    const purpose = draft.purpose.trim();
    const original = (assignment.purpose ?? '').trim();
    if (purpose !== original) {
      if (Array.from(purpose).length > 120 || /[\u0000-\u001F\u007F-\u009F]/.test(purpose)) {
        errors[key] = '用途最多 120 个字符，且不能包含控制字符。';
        continue;
      }
      change.purpose = purpose;
      touched = true;
    }
    if (touched) {
      changes.push(change);
    }
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  changes.sort((left, right) => left.port - right.port);
  return { ok: true, changes };
}

export function protocolsLabel(protocols: string[] | undefined): string {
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

export interface ConnectionText {
  /** 可直接复制的 host:port；缺少主机时为空串 */
  address: string;
  host: string;
  port: number;
  missingHost: boolean;
}

/**
 * 连接地址只做拼接：panelHost 用浏览器访问面板的主机名，否则用后端给出的主机；
 * IPv6 统一加一对方括号，并去掉后端或人工输入里多余的方括号。
 */
export function connectionAddress(
  connection: InstanceConnection,
  browserHost: string,
): ConnectionText {
  const raw = connection.panelHost === true ? browserHost : (connection.host ?? '');
  const host = raw.trim().replace(/^\[+/, '').replace(/\]+$/, '');
  if (host === '') {
    return { address: '', host: '', port: connection.port, missingHost: true };
  }
  // 主机名不会包含冒号；带冒号的一律按 IPv6 加方括号
  const hostText = host.includes(':') ? `[${host}]` : host;
  return {
    address: `${hostText}:${connection.port}`,
    host,
    port: connection.port,
    missingHost: false,
  };
}

/** 连接地址的说明口径：只有明确 stopped/exited 才能说「未运行」，未知与异常一律「未核实」 */
export type ConnectionStateKind = 'running' | 'stopped' | 'unverified';

export interface ConnectionStateNote {
  kind: ConnectionStateKind;
  text: string;
}

export function connectionStateNote(state: string | undefined): ConnectionStateNote {
  const normalized = (state ?? '').trim().toLowerCase();
  if (normalized === 'running' || normalized === 'starting' || normalized === 'stopping') {
    return {
      kind: 'running',
      text: '地址来自面板保存的端口分配。实例最近一次读取处于运行相关状态；节点离线或连接中断时该状态可能已过期，只保存而未重启的端口改动也可能尚未在当前运行代次生效。端口是否真正可连接受游戏监听、防火墙和节点实际状态影响，以客户端连接结果与节点日志为准。',
    };
  }
  if (normalized === 'stopped' || normalized === 'exited') {
    return {
      kind: 'stopped',
      text: '实例未运行：以下地址来自已保存的端口分配，下次启动会继续使用，但不代表当前可连接。',
    };
  }
  return {
    kind: 'unverified',
    text: '当前运行状态未核实：以下地址来自面板保存的端口分配，不代表当前可连接；请以实例状态、节点日志和实际客户端连接为准。',
  };
}

/** Docker 配置里是否启用了自动宿主端口；用于摘要与提示 */
export function autoHostPortCount(config: InstanceConfig | undefined): number {
  if (config === undefined || config.mode !== 'docker') {
    return 0;
  }
  return (config.ports ?? []).filter((port) => port.autoHostPort === true).length;
}
