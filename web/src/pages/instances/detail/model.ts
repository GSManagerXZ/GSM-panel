/**
 * 实例详情页的展示型纯逻辑：身份元信息、已保存配置的只读行。
 * 依赖格式化与共享状态词（instances/model.ts）的部分留在这里；
 * 可独立用 node --test 跑的判定逻辑在 power.ts，由本文件转出。
 */
import { formatBytes } from '../../../lib/format';
import type { InstanceConfig, InstanceLimits, InstanceSummary } from '../../../api/instances';
import { cpuCoresLabel, instanceModeLabel, networkModeLabel } from '../model';

export * from './power';

/** 身份行的元信息：只放后端给出的字段，空值不占位 */
export function metaParts(instance: InstanceSummary): string[] {
  const parts: string[] = [];
  const node = instance.nodeName ?? instance.nodeId;
  if (node !== undefined && node !== '') {
    parts.push(node);
  }
  const mode = instanceModeLabel(instance.mode);
  if (mode !== '') {
    parts.push(mode);
  }
  if (instance.runId !== undefined && instance.runId !== '') {
    parts.push(`代次 ${instance.runId}`);
  }
  parts.push(`实例 ${instance.id}`);
  return parts;
}

/** 已保存配置的只读行；Docker 与原生共用同一渲染，不猜未知字段 */
export function savedConfigRows(config: InstanceConfig | undefined): Array<[string, string]> {
  if (config === undefined) {
    return [];
  }
  const command = config.startCommand?.trim() ? config.startCommand : config.mode === 'docker' ? '（镜像默认）' : '（未返回）';
  if (config.mode === 'docker') {
    const ports =
      config.ports.length === 0
        ? '（无）'
        : config.ports
            .map((port) => {
              const host = port.hostIp === undefined || port.hostIp === '' ? '' : `${port.hostIp}:`;
              const hostPort =
                port.autoHostPort === true
                  ? port.hostPort === undefined
                    ? '自动分配'
                    : `自动分配 ${port.hostPort}`
                  : (port.hostPort ?? '—');
              return `${host}${hostPort} → ${port.containerPort}/${port.protocol ?? 'tcp'}`;
            })
            .join('；');
    const mounts =
      config.mounts.length === 0
        ? '（无持久挂载）'
        : config.mounts
            .map((mount) => `${mount.useWorkDir ? '使用工作目录' : mount.source ?? '（未返回宿主路径）'} → ${mount.target}${mount.readOnly === true ? '（只读）' : ''}`)
            .join('；');
    const envCount = Object.keys(config.env ?? {}).length;
    return [
      ['镜像', config.image],
      ['网络类型', networkModeLabel(config.networkMode)],
      ['启动命令', command],
      ['端口', ports],
      ['挂载', mounts],
      ['环境变量', envCount === 0 ? '（未配置）' : `${envCount} 个（值不显示）`],
      ['容器内工作目录', config.workingDir ?? '（镜像默认）'],
      ['CPU 核心', cpuCoresLabel(config.cpuCores)],
      ['启动限额', limitsText(config.limits)],
    ];
  }
  return [
    ['启动命令', command],
    ['工作目录', config.cwd ?? '（实例工作目录）'],
    ['记录日志', config.recordLogs === true ? '是' : config.recordLogs === false ? '否' : '未设置'],
    ['关闭标准输入即停止', config.stopOnStdinEof === true ? '是' : '否'],
    ['CPU 核心', cpuCoresLabel(config.cpuCores)],
    ['启动限额', limitsText(config.limits)],
  ];
}

function limitsText(limits: InstanceLimits | undefined): string {
  if (limits === undefined) {
    return '未设置';
  }
  const parts: string[] = [];
  if (limits.cpuMillicores !== undefined) {
    parts.push(`CPU ${limits.cpuMillicores} 毫核`);
  }
  if (limits.memoryBytes !== undefined) {
    const bytes = Number(limits.memoryBytes);
    parts.push(`内存 ${Number.isSafeInteger(bytes) && bytes >= 0 ? formatBytes(bytes) : `${limits.memoryBytes} 字节`}`);
  }
  if (limits.taskLimit !== undefined) {
    parts.push(`任务数 ${limits.taskLimit}`);
  }
  return parts.length === 0 ? '未设置' : parts.join(' · ');
}
