import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  Checkbox,
  Empty,
  Input,
  List,
  Modal,
  Select,
  Skeleton,
} from '@douyinfe/semi-ui';
import { IconPlus, IconRefresh, IconSearch } from '@douyinfe/semi-icons';
import {
  instanceTemplatesApi,
  isOperationReceipt,
  type InstanceTemplateSpec,
  type TemplateDeletePreview,
  type TemplateMutationResult,
  type TemplateView,
} from '../../api/instanceTemplates';
import { ApiError } from '../../api/http';
import { InlineNotice } from '../../components/InlineNotice';
import { PageHeader } from '../../components/PageHeader';
import { useApiResource } from '../../hooks/useApiResource';
import { messageOf } from '../../lib/format';
import { useNodeMode } from '../../state/nodeMode/NodeModeProvider';
import { useAsyncTasks } from '../../tasks/AsyncTasksProvider';
import { createRequestId } from '../instances/model';
import { FilesDialog } from '../instances/detail/files/FilesDialog';
import { CreateFromTemplateWizard } from './CreateFromTemplateWizard';
import { createEmptyTemplateFailure, waitTemplateOperation } from './operation';
import { TemplateListCard } from './TemplateListCard';
import {
  matchesTemplateKeyword,
  mergeTemplateWithDetail,
  orderTemplateIdsForDetailFetch,
  type TemplateDetailState,
} from './templateListModel';
import { TemplateNameDialog } from './TemplateNameDialog';
import { TemplateSpecDialog } from './TemplateSpecDialog';
import pageStyles from '../page.module.css';
import styles from './templates.module.css';

const DETAIL_FETCH_CONCURRENCY = 4;

export interface InstanceTemplatesPageProps {
  /** 从外部入口（如部署完成后的「打开模板」）传入的目标节点，仅用于选中该节点，不再进入独立子页面。 */
  explicitNodeId?: string;
  /** 从外部入口传入的目标模板，用于在当前列表内定位高亮，不再进入独立子页面。 */
  explicitTemplateId?: string;
  onOpenInstance: (instanceId: string) => void;
  /** 清除 URL 中的模板定位锚点，回到 #/instance-templates。 */
  onClearFocus: () => void;
  /** 当正式模式不允许使用模板时，提供返回概览的入口。 */
  onExitUnavailable?: () => void;
}

/**
 * 实例模板管理页（单页列表，不设详情子页面）：
 * 每个模板以全宽管理卡片呈现在列表内，直接完成文件管理、编辑运行规格、Steam 游戏更新、
 * 从模板创建实例并绑定以及删除模板等全部操作。
 */
export function InstanceTemplatesPage({
  explicitNodeId,
  explicitTemplateId,
  onOpenInstance,
  onClearFocus,
  onExitUnavailable,
}: InstanceTemplatesPageProps) {
  const nodeMode = useNodeMode();
  const { refresh: refreshTasks } = useAsyncTasks();
  const allowed =
    nodeMode.viewPhase === 'ready' &&
    nodeMode.view?.mode === 'multi' &&
    nodeMode.preview.active !== true;
  const nodes = nodeMode.nodes;

  const [selectedNodeId, setSelectedNodeId] = useState(explicitNodeId ?? '');
  const [focusedTemplateId, setFocusedTemplateId] = useState(explicitTemplateId ?? '');
  const [keyword, setKeyword] = useState('');
  const [detailsById, setDetailsById] = useState<Record<string, TemplateDetailState>>({});

  const [createOpen, setCreateOpen] = useState(false);
  const [wizardTarget, setWizardTarget] = useState<TemplateView | null>(null);
  const [specTarget, setSpecTarget] = useState<TemplateView | null>(null);
  const [filesTarget, setFilesTarget] = useState<TemplateView | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<TemplateView | null>(null);
  const [deletePreview, setDeletePreview] = useState<TemplateDeletePreview | null>(null);
  const [deleteChecked, setDeleteChecked] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{
    tone: 'success' | 'info' | 'warning';
    text: string;
  } | null>(null);

  const mountedRef = useRef(true);
  const opScopeRef = useRef(0);
  const detailEpochRef = useRef(0);
  const detailSeqRef = useRef<Map<string, number>>(new Map());
  const focusedTemplateRef = useRef(focusedTemplateId);
  focusedTemplateRef.current = focusedTemplateId;
  const priorityDetailIdRef = useRef('');
  const cardElementsRef = useRef<Map<string, HTMLElement>>(new Map());
  const scrolledFocusRef = useRef('');
  const pendingCreate = useRef<{ fingerprint: string; id: string } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      detailEpochRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (explicitNodeId !== undefined && explicitNodeId !== '') {
      setSelectedNodeId(explicitNodeId);
    } else {
      setSelectedNodeId((current) => (current !== '' ? current : nodes.length === 1 ? nodes[0].id : ''));
    }
    if (explicitTemplateId !== undefined && explicitTemplateId !== '') {
      setFocusedTemplateId(explicitTemplateId);
      setKeyword('');
      scrolledFocusRef.current = '';
    }
  }, [explicitNodeId, explicitTemplateId, nodes]);

  useEffect(() => {
    opScopeRef.current += 1;
    detailEpochRef.current += 1;
    detailSeqRef.current.clear();
    priorityDetailIdRef.current = '';
    setDetailsById({});
    setKeyword('');
    setWizardTarget(null);
    setSpecTarget(null);
    setFilesTarget(null);
    setDeleteTarget(null);
    setDeletePreview(null);
    setDeleteChecked(false);
    setDeleteBusy(false);
    setDeleteError(null);
  }, [selectedNodeId]);

  const expectedListKey = `templates:${allowed ? selectedNodeId : ''}`;
  const loadList = useCallback(
    () =>
      !allowed || selectedNodeId === ''
        ? Promise.resolve({ templates: [] as TemplateView[] })
        : instanceTemplatesApi.list(selectedNodeId),
    [allowed, selectedNodeId],
  );
  const listResource = useApiResource(loadList, expectedListKey);
  const listMatchesSelectedNode = selectedNodeId !== '' && listResource.dataKey === expectedListKey;
  const rawTemplates = useMemo(
    () => (listMatchesSelectedNode ? listResource.data?.templates ?? [] : []),
    [listMatchesSelectedNode, listResource.data],
  );

  const fetchTemplateDetail = useCallback(
    async (nodeId: string, templateId: string, epoch: number): Promise<void> => {
      const seq = (detailSeqRef.current.get(templateId) ?? 0) + 1;
      detailSeqRef.current.set(templateId, seq);
      setDetailsById((previous) => {
        const existing = previous[templateId];
        return {
          ...previous,
          [templateId]: {
            phase: 'loading',
            nodeId,
            ...(existing !== undefined && existing.nodeId === nodeId && existing.data !== undefined
              ? { data: existing.data }
              : {}),
          },
        };
      });
      try {
        const data = await instanceTemplatesApi.get(nodeId, templateId);
        if (
          !mountedRef.current ||
          detailEpochRef.current !== epoch ||
          detailSeqRef.current.get(templateId) !== seq
        ) {
          return;
        }
        setDetailsById((previous) => ({
          ...previous,
          [templateId]: { phase: 'ready', nodeId, data },
        }));
      } catch (error: unknown) {
        if (
          !mountedRef.current ||
          detailEpochRef.current !== epoch ||
          detailSeqRef.current.get(templateId) !== seq
        ) {
          return;
        }
        const reason = messageOf(error);
        setDetailsById((previous) => {
          const existing = previous[templateId];
          return {
            ...previous,
            [templateId]: {
              phase: 'error',
              nodeId,
              ...(existing !== undefined && existing.nodeId === nodeId && existing.data !== undefined
                ? { data: existing.data }
                : {}),
              error: reason,
            },
          };
        });
      }
    },
    [],
  );

  const reloadTemplateDetail = useCallback(
    (nodeId: string, templateId: string) => {
      if (!allowed || nodeId === '' || nodeId !== selectedNodeId) return;
      void fetchTemplateDetail(nodeId, templateId, detailEpochRef.current);
    },
    [allowed, selectedNodeId, fetchTemplateDetail],
  );

  // 列表每次就绪或刷新后，为当前节点各模板按受限并发核实文件状态与 Steam 可更新目标。
  useEffect(() => {
    if (!allowed || !listMatchesSelectedNode || selectedNodeId === '') {
      return;
    }
    const epoch = ++detailEpochRef.current;
    const validIds = new Set(rawTemplates.map((item) => item.id));
    setDetailsById((previous) => {
      const next: Record<string, TemplateDetailState> = {};
      for (const [id, entry] of Object.entries(previous)) {
        if (entry.nodeId === selectedNodeId && validIds.has(id)) {
          next[id] = entry;
        }
      }
      return next;
    });
    if (rawTemplates.length === 0) {
      return;
    }
    const priorityId = priorityDetailIdRef.current || focusedTemplateRef.current;
    priorityDetailIdRef.current = '';
    const orderedIds = orderTemplateIdsForDetailFetch(rawTemplates, priorityId);
    let cursor = 0;
    const workerCount = Math.min(DETAIL_FETCH_CONCURRENCY, orderedIds.length);
    const runWorker = async () => {
      while (cursor < orderedIds.length) {
        if (!mountedRef.current || detailEpochRef.current !== epoch) return;
        const nextId = orderedIds[cursor];
        cursor += 1;
        await fetchTemplateDetail(selectedNodeId, nextId, epoch);
      }
    };
    for (let index = 0; index < workerCount; index += 1) {
      void runWorker();
    }
  }, [
    allowed,
    listMatchesSelectedNode,
    selectedNodeId,
    rawTemplates,
    listResource.updatedAt,
    fetchTemplateDetail,
  ]);

  const templates = useMemo(
    () => rawTemplates.map((item) => mergeTemplateWithDetail(item, detailsById[item.id])),
    [rawTemplates, detailsById],
  );

  const visibleTemplates = useMemo(
    () => templates.filter((item) => matchesTemplateKeyword(item, keyword)),
    [templates, keyword],
  );

  useEffect(() => {
    if (focusedTemplateId === '' || !listMatchesSelectedNode) return;
    if (!visibleTemplates.some((item) => item.id === focusedTemplateId)) return;
    const focusKey = `${selectedNodeId}:${focusedTemplateId}`;
    if (scrolledFocusRef.current === focusKey) return;
    scrolledFocusRef.current = focusKey;
    const node = cardElementsRef.current.get(focusedTemplateId);
    if (node !== undefined && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [focusedTemplateId, listMatchesSelectedNode, selectedNodeId, visibleTemplates]);

  const selectedNodeName = useMemo(
    () => nodes.find((node) => node.id === selectedNodeId)?.name ?? selectedNodeId,
    [nodes, selectedNodeId],
  );

  const pollAccepted = async (accepted: TemplateMutationResult, requestId: string) => {
    const operationId = isOperationReceipt(accepted) ? accepted.id || requestId : '';
    if (operationId === '') {
      return { ok: true as const, templateId: isOperationReceipt(accepted) ? undefined : accepted.id };
    }
    const scope = opScopeRef.current;
    const outcome = await waitTemplateOperation(
      operationId,
      () => !mountedRef.current || opScopeRef.current !== scope,
    );
    if (outcome.kind === 'success') return { ok: true as const, templateId: outcome.templateId };
    return { ok: false as const, message: `${outcome.message}（操作编号 ${outcome.operationId}）` };
  };

  const createEmpty = async (value: {
    name: string;
    description: string;
    nodeId?: string;
  }): Promise<string | null> => {
    const targetNode = value.nodeId ?? selectedNodeId;
    if (targetNode === '') return '请选择节点。';
    if (!nodes.some((node) => node.id === targetNode)) return '所选节点已不在当前登记名册中，请重新选择。';
    const fingerprint = `${targetNode}\n${value.name}\n${value.description}`;
    if (pendingCreate.current?.fingerprint !== fingerprint) {
      pendingCreate.current = { fingerprint, id: createRequestId() };
    }
    const requestId = pendingCreate.current.id;
    try {
      const verified = await nodeMode.verifyTargetContext(nodeMode.contextSignature());
      if (!verified.ok) return verified.reason ?? '正式节点模式已变化，本次没有创建模板。';
      const accepted = await instanceTemplatesApi.create(targetNode, {
        requestId,
        name: value.name,
        ...(value.description === '' ? {} : { description: value.description }),
      });
      const result = await pollAccepted(accepted, requestId);
      if (!result.ok) return result.message;
      if (result.templateId === undefined || result.templateId === '') {
        return `操作已结束但回执缺少模板编号，不能确认空模板已创建；请按原操作编号 ${isOperationReceipt(accepted) ? accepted.id || requestId : requestId} 核对。`;
      }
      pendingCreate.current = null;
      setCreateOpen(false);
      setKeyword('');
      setFocusedTemplateId(result.templateId);
      scrolledFocusRef.current = '';
      setNotice({
        tone: 'success',
        text: `已创建空模板「${value.name}」；可直接在下方对应模板卡片中管理模板文件并编辑运行规格。`,
      });
      if (targetNode !== selectedNodeId) {
        setSelectedNodeId(targetNode);
      } else {
        listResource.reload();
      }
      return null;
    } catch (error: unknown) {
      if (error instanceof ApiError && error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)) {
        pendingCreate.current = null;
      }
      return createEmptyTemplateFailure(error, requestId);
    }
  };

  const saveSpec = async (
    spec: InstanceTemplateSpec,
    name: string,
    description: string,
  ): Promise<string | null> => {
    const target = specTarget;
    if (target === null) return '模板尚未读取成功。';
    if (target.status !== 'ready') return '模板正在办理其他操作，暂不能保存。';
    const requestId = createRequestId();
    try {
      const verified = await nodeMode.verifyTargetContext(nodeMode.contextSignature());
      if (!verified.ok) return verified.reason ?? '正式节点模式已变化，本次没有保存模板。';
      const accepted = await instanceTemplatesApi.update(target.nodeId, target.id, {
        version: target.version,
        name,
        description,
        spec,
      });
      const result = await pollAccepted(accepted, requestId);
      if (!result.ok) return result.message;
      setSpecTarget(null);
      priorityDetailIdRef.current = target.id;
      listResource.reload();
      setNotice({ tone: 'success', text: `已保存模板「${name}」的运行规格；内容仅更新模板，不会推送到已绑定实例。` });
      return null;
    } catch (error: unknown) {
      return `保存模板失败：${messageOf(error)}。已保留当前输入；请刷新后重试。`;
    }
  };

  const openDelete = async (template: TemplateView) => {
    if (deleteBusy) return;
    setDeleteTarget(template);
    setDeleteError(null);
    setDeletePreview(null);
    setDeleteChecked(false);
    setDeleteBusy(true);
    try {
      const preview = await instanceTemplatesApi.previewDelete(template.nodeId, template.id, template.version);
      if (!mountedRef.current) return;
      setDeletePreview(preview);
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setDeleteError(`读取删除预览失败：${messageOf(error)}；未提交删除。`);
    } finally {
      if (mountedRef.current) {
        setDeleteBusy(false);
      }
    }
  };

  const closeDeleteModal = () => {
    if (deleteBusy) return;
    setDeleteTarget(null);
    setDeletePreview(null);
    setDeleteChecked(false);
    setDeleteError(null);
  };

  const confirmDelete = async () => {
    const target = deleteTarget;
    if (target === null || deletePreview === null || !deleteChecked || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    const requestId = createRequestId();
    try {
      const verified = await nodeMode.verifyTargetContext(nodeMode.contextSignature());
      if (!verified.ok) {
        setDeleteError(verified.reason ?? '正式节点模式已变化，本次没有删除模板。');
        setDeleteBusy(false);
        return;
      }
      const accepted = await instanceTemplatesApi.remove(target.nodeId, target.id, {
        requestId,
        confirmation: deletePreview.confirmation,
      });
      const result = await pollAccepted(accepted, requestId);
      if (!result.ok) {
        setDeleteError(result.message);
        setDeletePreview(null);
        setDeleteChecked(false);
        setDeleteBusy(false);
        return;
      }
      if (result.templateId !== target.id) {
        setDeleteError(
          `操作已结束但模板编号与当前模板不一致（原操作编号 ${isOperationReceipt(accepted) ? accepted.id || requestId : requestId}）；不能确认删除或解绑，请到异步任务核对。`,
        );
        setDeletePreview(null);
        setDeleteChecked(false);
        setDeleteBusy(false);
        return;
      }
      setDeleteTarget(null);
      setDeletePreview(null);
      setDeleteChecked(false);
      setDeleteBusy(false);
      setDetailsById((previous) => {
        if (!(target.id in previous)) return previous;
        const next = { ...previous };
        delete next[target.id];
        return next;
      });
      if (focusedTemplateId === target.id) {
        setFocusedTemplateId('');
        if (explicitTemplateId === target.id) {
          onClearFocus();
        }
      }
      setNotice({
        tone: 'success',
        text: `已删除模板「${target.name}」；模板目录已清理，绑定实例已解除且实例文件保留。`,
      });
      listResource.reload();
    } catch (error: unknown) {
      setDeleteError(
        `删除请求未确认完成：${messageOf(error)}。原请求编号 ${requestId}；请到异步任务核对，未核实前不解绑。`,
      );
      // 结果不明时关闭本次预览与确认，重新操作必须重新读取删除影响，不能连点重发。
      setDeletePreview(null);
      setDeleteChecked(false);
      setDeleteBusy(false);
    }
  };

  if (nodeMode.viewPhase !== 'ready') {
    return (
      <div className={pageStyles.page}>
        {nodeMode.viewPhase === 'error' ? (
          <InlineNotice
            type="danger"
            title="读取正式节点模式失败"
            description={`${nodeMode.viewError ?? '面板没有返回原因'}；请刷新或重试。`}
          />
        ) : (
          <div className={pageStyles.skeletonBox} role="status" aria-busy="true">
            <Skeleton active placeholder={<Skeleton.Paragraph rows={5} />} loading />
            <span>正在核对正式节点模式…</span>
          </div>
        )}
        <div>
          <Button onClick={() => nodeMode.refresh()}>重新读取</Button>
        </div>
      </div>
    );
  }

  if (!allowed) {
    return (
      <div className={pageStyles.page}>
        <PageHeader title="实例模板" description="实例模板仅在正式多节点模式可用。" />
        <InlineNotice
          type="warning"
          title="当前不能使用实例模板"
          description="正式单节点或临时预览不提供实例模板；临时预览不会改变正式模式。请退出预览，并由管理员在正式多节点模式使用。"
        />
        <div>
          <Button onClick={onExitUnavailable ?? onClearFocus}>返回概览</Button>
        </div>
      </div>
    );
  }

  if (wizardTarget !== null) {
    const activeWizard = wizardTarget;
    return (
      <CreateFromTemplateWizard
        template={activeWizard}
        onCancel={() => {
          setWizardTarget(null);
          priorityDetailIdRef.current = activeWizard.id;
          listResource.reload();
        }}
        onCreated={(instanceId, name) => {
          setWizardTarget(null);
          setNotice({ tone: 'success', text: `已创建实例「${name}」并绑定到模板，实例保持停止。` });
          onOpenInstance(instanceId);
        }}
        onAccepted={(operationId, name) => {
          setWizardTarget(null);
          setNotice({
            tone: 'info',
            text: `已提交从模板创建实例「${name}」（原操作编号 ${operationId}）；后台正在核对并创建，任务中心会显示对应任务的结果与失败原因；创建完成前不会提前跳转到新实例。`,
          });
          void refreshTasks();
          priorityDetailIdRef.current = activeWizard.id;
          listResource.reload();
        }}
      />
    );
  }

  const firstLoading = selectedNodeId !== '' && listResource.phase === 'loading' && !listMatchesSelectedNode;
  const focusedMissing =
    explicitTemplateId !== undefined &&
    explicitTemplateId !== '' &&
    explicitNodeId === selectedNodeId &&
    listMatchesSelectedNode &&
    listResource.phase === 'ready' &&
    !rawTemplates.some((item) => item.id === explicitTemplateId);

  const countBadge =
    selectedNodeId !== '' && listMatchesSelectedNode ? (
      <span className={pageStyles.countBadge}>
        {keyword.trim() !== ''
          ? `匹配 ${visibleTemplates.length} / ${templates.length} 个模板`
          : `共 ${templates.length} 个模板`}
      </span>
    ) : null;

  return (
    <div className={pageStyles.page}>
      <PageHeader
        title="实例模板"
        badge={countBadge}
        description="按节点维护同节点的运行规格与文件。模板只能创建全新实例，或由该实例详情按模板更新与重装。"
        actions={
          <>
            <Button
              icon={<IconRefresh />}
              loading={listResource.phase === 'loading'}
              disabled={selectedNodeId === ''}
              onClick={listResource.reload}
            >
              刷新
            </Button>
            <Button icon={<IconPlus />} theme="solid" type="primary" onClick={() => setCreateOpen(true)}>
              创建空模板
            </Button>
          </>
        }
      />

      {notice === null ? null : (
        <InlineNotice type={notice.tone} description={notice.text} onClose={() => setNotice(null)} />
      )}

      {focusedMissing ? (
        <InlineNotice
          type="warning"
          title="未找到指定模板"
          description={`节点「${selectedNodeName}」当前列表中没有编号为 ${explicitTemplateId} 的模板（可能已删除或尚未完成登记）；下方显示该节点的全部模板。`}
          onClose={() => {
            setFocusedTemplateId('');
            onClearFocus();
          }}
        />
      ) : null}

      <section className={`${pageStyles.surfaceCard} ${styles.toolbarCard}`} aria-label="节点选择与模板说明">
        <div className={styles.nodeBar}>
          <div className={styles.nodeBarLeft}>
            <label className={styles.nodeLabel} htmlFor="template-node-select">
              节点
            </label>
            <Select
              id="template-node-select"
              className={styles.nodeSelect}
              value={selectedNodeId === '' ? undefined : selectedNodeId}
              placeholder="选择节点"
              optionList={nodes.map((node) => ({ value: node.id, label: `${node.name}（${node.id}）` }))}
              onChange={(value) => {
                const nextNodeId = String(value ?? '');
                setSelectedNodeId(nextNodeId);
                setFocusedTemplateId('');
                setNotice(null);
                if (
                  (explicitNodeId !== undefined && explicitNodeId !== '') ||
                  (explicitTemplateId !== undefined && explicitTemplateId !== '')
                ) {
                  onClearFocus();
                }
              }}
              aria-label="选择实例模板所在节点"
            />
            <span className={pageStyles.fieldDesc}>仅显示所选节点的模板；模板不能跨节点复制。</span>
          </div>
          {templates.length > 1 ? (
            <Input
              className={styles.searchInput}
              prefix={<IconSearch />}
              value={keyword}
              showClear
              placeholder="筛选模板名称、来源或路径"
              aria-label="筛选当前节点的实例模板"
              onChange={(value) => setKeyword(value)}
            />
          ) : null}
        </div>
        <p className={styles.policyHint}>
          所有模板操作均直接在下方卡片完成。从模板创建的实例自动绑定；后续按模板更新或清空重装只在对应实例详情维护，模板改动不会自动推送，本页不提供解绑或推送其他实例。
        </p>
      </section>

      {nodes.length === 0 ? (
        <section className={`${pageStyles.surfaceCard} ${styles.emptyCard}`}>
          <Empty
            title="还没有登记节点"
            description="正式多节点模式需要至少登记一个节点；登记后这里可按节点创建空模板。"
          />
        </section>
      ) : selectedNodeId === '' ? (
        <section className={`${pageStyles.surfaceCard} ${styles.emptyCard}`}>
          <Empty
            title="请选择节点"
            description="只显示选定节点的模板。登记一台时可自动选中；多台节点需要明确选择，不按名称或排序猜测。"
          />
        </section>
      ) : listResource.phase === 'error' && !listMatchesSelectedNode ? (
        <section className={pageStyles.surfaceCard}>
          <InlineNotice
            type="danger"
            title="读取模板失败"
            description={`${listResource.error ?? '节点没有返回原因'}；未显示其他节点的缓存。`}
          />
          <div>
            <Button onClick={listResource.reload}>重试</Button>
          </div>
        </section>
      ) : firstLoading ? (
        <div className={styles.skeletonStack} role="status" aria-busy="true">
          <div className={pageStyles.skeletonBox}>
            <Skeleton active placeholder={<Skeleton.Paragraph rows={4} />} loading />
          </div>
          <div className={pageStyles.skeletonBox}>
            <Skeleton active placeholder={<Skeleton.Paragraph rows={4} />} loading />
          </div>
        </div>
      ) : (
        <>
          {listResource.phase === 'error' ? (
            <InlineNotice
              type="danger"
              title="模板列表刷新失败"
              description={`${listResource.error ?? '节点没有返回原因'}；下方是最近一次读取，可重试。`}
            />
          ) : null}

          {templates.length === 0 ? (
            <section className={`${pageStyles.surfaceCard} ${styles.emptyCard}`}>
              <Empty
                title="这个节点还没有模板"
                description="可创建空模板后直接在列表中管理模板文件并配置运行规格；也可从实例列表右键或「更多」克隆为模板，或在游戏部署最后一步选择仅创建为模板。"
              />
              <div>
                <Button icon={<IconPlus />} theme="solid" type="primary" onClick={() => setCreateOpen(true)}>
                  创建空模板
                </Button>
              </div>
            </section>
          ) : visibleTemplates.length === 0 ? (
            <section className={`${pageStyles.surfaceCard} ${styles.emptyCard}`}>
              <Empty
                title="没有匹配的模板"
                description={`当前节点没有名称、说明或路径包含「${keyword.trim()}」的模板。`}
              />
              <div>
                <Button theme="light" type="primary" onClick={() => setKeyword('')}>
                  清除筛选
                </Button>
              </div>
            </section>
          ) : (
            <List<TemplateView>
              className={styles.templateList}
              split={false}
              loading={listResource.phase === 'loading'}
              dataSource={visibleTemplates}
              renderItem={(item) => (
                <List.Item key={item.id} className={styles.templateListItem}>
                  <TemplateListCard
                    template={item}
                    detailState={detailsById[item.id]}
                    nodeName={selectedNodeName}
                    focused={focusedTemplateId === item.id}
                    deleteBusy={deleteBusy}
                    deleteLoadingThis={deleteBusy && deleteTarget?.id === item.id && deletePreview === null}
                    cardRef={(element) => {
                      if (element === null) {
                        cardElementsRef.current.delete(item.id);
                      } else {
                        cardElementsRef.current.set(item.id, element);
                      }
                    }}
                    onRefresh={() => reloadTemplateDetail(item.nodeId, item.id)}
                    onManageFiles={(target) => setFilesTarget(target)}
                    onEditSpec={(target) => setSpecTarget(target)}
                    onCreateInstance={(target) => setWizardTarget(target)}
                    onDelete={(target) => void openDelete(target)}
                    onSteamChanged={() => {
                      priorityDetailIdRef.current = item.id;
                      listResource.reload();
                    }}
                  />
                </List.Item>
              )}
            />
          )}
        </>
      )}

      <TemplateNameDialog
        visible={createOpen}
        title="创建空模板"
        description="在所选节点创建模板登记和独立空目录。创建完成后直接在模板列表项中打开文件管理上传服务端内容，并配置运行规格。空模板尚不能创建实例。"
        confirmLabel="创建空模板"
        nodes={nodes}
        initialNodeId={selectedNodeId}
        requireNode
        onCancel={() => setCreateOpen(false)}
        onSubmit={createEmpty}
      />

      {specTarget === null ? null : (
        <TemplateSpecDialog
          visible
          template={specTarget}
          onCancel={() => setSpecTarget(null)}
          onSave={saveSpec}
        />
      )}

      {filesTarget === null ? null : (
        <FilesDialog
          key={`template-files:${filesTarget.nodeId}:${filesTarget.id}`}
          fileScope={{ kind: 'template', nodeId: filesTarget.nodeId, id: filesTarget.id }}
          instanceName={filesTarget.name}
          onClose={() => {
            const closed = filesTarget;
            setFilesTarget(null);
            priorityDetailIdRef.current = closed.id;
            listResource.reload();
          }}
        />
      )}

      <Modal
        visible={deleteTarget !== null && (deletePreview !== null || deleteError !== null)}
        title={deleteTarget === null ? '删除模板' : `删除模板：${deleteTarget.name}`}
        width={560}
        style={{ maxWidth: 'calc(100vw - 24px)' }}
        maskClosable={false}
        closable={!deleteBusy}
        closeOnEsc={!deleteBusy}
        onCancel={closeDeleteModal}
        footer={
          <div className={styles.dialogFooter}>
            <Button disabled={deleteBusy} onClick={closeDeleteModal}>
              取消
            </Button>
            <Button
              type="danger"
              theme="solid"
              loading={deleteBusy}
              disabled={!deleteChecked || deletePreview === null}
              onClick={() => void confirmDelete()}
            >
              删除模板与自身文件
            </Button>
          </div>
        }
      >
        {deleteError === null ? null : <InlineNotice type="danger" description={deleteError} />}
        {deletePreview === null || deleteTarget === null ? null : (
          <>
            <InlineNotice
              type="warning"
              title="此操作不可撤销"
              description={`将删除模板及节点 ${deleteTarget.nodeId} 上的独占目录，再在成功核实后解除 ${deletePreview.instanceCount ?? deleteTarget.instanceCount} 个实例的绑定。实例本身和实例工作目录文件保留；不会删除外部挂载或历史备份。`}
            />
            <p className={styles.mono}>{deletePreview.workDir}</p>
            <p>确认有效期至 {deletePreview.expiresAt}。失败、待核查或结果不明时不会解绑。</p>
            <Checkbox
              checked={deleteChecked}
              disabled={deleteBusy}
              onChange={(event) => setDeleteChecked(event.target.checked === true)}
            >
              我已核对：删除模板「{deletePreview.templateName}」及其自身文件，成功后解绑实例
            </Checkbox>
          </>
        )}
      </Modal>
    </div>
  );
}
