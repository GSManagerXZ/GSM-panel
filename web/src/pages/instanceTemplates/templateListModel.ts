import type { TemplateView } from '../../api/instanceTemplates';

export type TemplateDetailPhase = 'idle' | 'loading' | 'ready' | 'error';

export interface TemplateDetailState {
  phase: TemplateDetailPhase;
  /** 该条详情归属的节点编号，用于阻断切节点后的迟到响应跨节点合并。 */
  nodeId: string;
  data?: TemplateView;
  error?: string;
}

export interface TemplateTagMeta {
  label: string;
  color: 'green' | 'amber' | 'red' | 'grey';
}

export function sourceLabel(kind: string): string {
  switch (kind) {
    case 'empty':
      return '空模板';
    case 'clone':
      return '从实例克隆';
    case 'steam':
      return 'Steam 部署';
    case 'minecraftJava':
      return 'Minecraft Java 部署';
    case 'minecraftBedrock':
      return 'Minecraft Bedrock 部署';
    default:
      return kind || '未知来源';
  }
}

export function templateStatusMeta(status: string): TemplateTagMeta {
  if (status === 'ready') return { label: '就绪', color: 'green' };
  if (status === 'deleting') return { label: '删除中', color: 'amber' };
  if (status === 'needsReview') return { label: '待核查', color: 'red' };
  return { label: status || '未知状态', color: 'amber' };
}

/**
 * 合并列表基础项与单项详情（hasFiles / fileReason / steam）：
 * - 仅接受同节点、同模板 ID 的详情；
 * - 若详情版本不低于列表版本，直接使用详情权威视图；
 * - 若列表刚刷新出更高版本而旧详情尚未重查，保留列表新字段与已核实的 Steam 目标，不拿旧版本回滚列表，也不提前断言 hasFiles。
 */
export function mergeTemplateWithDetail(
  item: TemplateView,
  detail?: TemplateDetailState,
): TemplateView {
  const data = detail?.data;
  if (data === undefined || detail?.nodeId !== item.nodeId || data.nodeId !== item.nodeId || data.id !== item.id) {
    return item;
  }
  if (data.version >= item.version) {
    return data;
  }
  return {
    ...item,
    ...(data.steam === undefined ? {} : { steam: data.steam }),
  };
}

/**
 * 判断模板当前是否允许创建实例并绑定；返回阻塞说明，undefined 表示允许进入向导。
 * 保持与后端一致的硬门禁：仅 ready、已配置 spec 且已核实 hasFiles === true 时放行。
 */
export function templateCanCreate(
  template: TemplateView,
  detailPhase?: TemplateDetailPhase,
): string | undefined {
  if (template.status !== 'ready') {
    return '模板当前不可用，请等待办理中的任务结束。';
  }
  if (template.spec === undefined) {
    return '尚未配置启动规格；请先编辑运行规格。';
  }
  if (template.hasFiles !== true) {
    if (detailPhase === 'loading') {
      return '正在核实模板文件状态，请稍候。';
    }
    return template.fileReason ?? '模板目录尚无可用文件；请先管理模板文件上传内容。';
  }
  return undefined;
}

export function templateFilesBadge(
  template: TemplateView,
  detail?: TemplateDetailState,
): TemplateTagMeta {
  if (template.hasFiles === true) {
    return { label: '已有内容', color: 'green' };
  }
  if (detail?.phase === 'loading') {
    return { label: '核实文件中…', color: 'grey' };
  }
  if (detail?.phase === 'error' || (template.fileReason !== undefined && template.fileReason !== '')) {
    return { label: '文件未核实', color: 'amber' };
  }
  if (template.hasFiles === false) {
    return { label: '尚无内容', color: 'amber' };
  }
  return { label: '尚无内容或未核实', color: 'amber' };
}

/** 将外部定位的目标模板排在详情核实队列首位，其余保持列表原序。 */
export function orderTemplateIdsForDetailFetch(
  templates: readonly Pick<TemplateView, 'id'>[],
  focusedTemplateId?: string,
): string[] {
  const ids = templates.map((item) => item.id);
  const target = (focusedTemplateId ?? '').trim();
  if (target === '' || !ids.includes(target)) {
    return ids;
  }
  return [target, ...ids.filter((id) => id !== target)];
}

/** 列表内本地筛选：按模板名称、说明、来源中文名或模板编号匹配。 */
export function matchesTemplateKeyword(template: TemplateView, keyword: string): boolean {
  const query = keyword.trim().toLowerCase();
  if (query === '') return true;
  return (
    template.name.toLowerCase().includes(query) ||
    (template.description ?? '').toLowerCase().includes(query) ||
    template.id.toLowerCase().includes(query) ||
    sourceLabel(template.source.kind).toLowerCase().includes(query) ||
    template.workDir.toLowerCase().includes(query)
  );
}
