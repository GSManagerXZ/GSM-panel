export type BackupMode = 'stopped' | 'stopAndResume' | 'javaBestEffort';

/**
 * 备份方式：保留 Minecraft Java 的热备选项，但以后端 allowedModes 为上限。
 * allowedModes 缺省时沿用旧版按 edition 判断的行为；未知值不参与过滤。
 */
export function backupOptions(
  edition?: string,
  allowedModes?: readonly string[],
): Array<{ value: BackupMode; label: string }> {
  const modes: Array<{ value: BackupMode; label: string }> = [
    { value: 'stopped', label: '仅在已停服时备份' },
    { value: 'stopAndResume', label: '正常停服后备份并自动恢复运行' },
  ];
  if (edition === 'java') {
    modes.push({ value: 'javaBestEffort', label: '运行中热备（可能不一致）' });
  }
  if (!Array.isArray(allowedModes)) {
    return modes;
  }
  const allowed = new Set(allowedModes);
  return modes.filter((mode) => allowed.has(mode.value));
}

export function backupModeLabel(mode: string): string {
  if (mode === 'stopped') return '仅在已停服时备份';
  if (mode === 'stopAndResume') return '正常停服后备份并自动恢复运行';
  if (mode === 'javaBestEffort') return '运行中热备（可能不一致）';
  return mode;
}

export function nextRetirement<T extends { source: string; state: string }>(items: T[], limit: number) {
  const eligible = items.filter((x) => x.state === 'ready' && ['manual', 'scheduled'].includes(x.source));
  return eligible.slice(0, Math.max(0, eligible.length - limit + 1));
}

export function orphanHint(ids: string[]) {
  if (ids.length === 0) return '';
  return `节点上存在 ${ids.length} 个面板未索引的孤儿存档：${ids.join('、')}。面板需手动删除，请核对后在节点文件管理中处理。`;
}
