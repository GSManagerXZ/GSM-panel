export function backupOptions(edition?: string) {
  const modes = [
    { value: 'stopped', label: '仅在已停服时备份' },
    { value: 'stopAndResume', label: '正常停服后备份并自动恢复运行' },
  ];
  if (edition === 'java') modes.push({ value: 'javaBestEffort', label: '运行中热备（可能不一致）' });
  return modes;
}

export function nextRetirement<T extends { source: string; state: string }>(items: T[], limit: number) {
  const eligible = items.filter((x) => x.state === 'ready' && ['manual', 'scheduled'].includes(x.source));
  return eligible.slice(0, Math.max(0, eligible.length - limit + 1));
}

export function orphanHint(ids: string[]) {
  if (ids.length === 0) return '';
  return `节点上存在 ${ids.length} 个面板未索引的孤儿存档：${ids.join('、')}。面板不会自动删除，请核对后在节点文件管理中处理。`;
}
