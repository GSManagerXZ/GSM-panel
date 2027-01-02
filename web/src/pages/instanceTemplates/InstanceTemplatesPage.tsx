import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Button,
  Checkbox,
  Empty,
  Modal,
  Select,
  Skeleton,
  Table,
  Tag,
} from '@douyinfe/semi-ui';
import { IconArrowLeft, IconDelete, IconEdit, IconFolderOpen, IconPlus, IconRefresh, IconSync, IconTemplate } from '@douyinfe/semi-icons';
import {
  instanceTemplatesApi,
  isOperationReceipt,
  type InstanceTemplateSpec,
  type TemplateDeletePreview,
  type TemplateMutationResult,
  type TemplateView,
} from '../../api/instanceTemplates';
import { InlineNotice } from '../../components/InlineNotice';
import { PageHeader } from '../../components/PageHeader';
import { useApiResource } from '../../hooks/useApiResource';
import { useNodeMode } from '../../state/nodeMode/NodeModeProvider';
import { messageOf } from '../../lib/format';
import { ApiError } from '../../api/http';
import { createRequestId, instanceModeLabel } from '../instances/model';
import { FilesDialog } from '../instances/detail/files/FilesDialog';
import { TemplateNameDialog } from './TemplateNameDialog';
import { TemplateSpecDialog } from './TemplateSpecDialog';
import { CreateFromTemplateWizard } from './CreateFromTemplateWizard';
import { createEmptyTemplateFailure, waitTemplateOperation } from './operation';
import { SteamTemplateUpdateDialog } from './SteamTemplateUpdateDialog';
import { steamBranchDisplayLabel } from '../deployments/model';
import { useAsyncTasks } from '../../tasks/AsyncTasksProvider';
import pageStyles from '../page.module.css';
import styles from './templates.module.css';

function sourceLabel(kind: string): string {
  switch (kind) {
    case 'empty': return '空模板';
    case 'clone': return '从实例克隆';
    case 'steam': return 'Steam 部署';
    case 'minecraftJava': return 'Minecraft Java 部署';
    case 'minecraftBedrock': return 'Minecraft Bedrock 部署';
    default: return kind || '未知来源';
  }
}

function templateCanCreate(template: TemplateView): string | undefined {
  if (template.status !== 'ready') return '模板当前不可用，请等待办理中的任务结束。';
  if (template.spec === undefined) return '尚未配置启动规格；请先编辑运行规格。';
  if (template.hasFiles !== true) return template.fileReason ?? '模板目录尚无可用文件；请先管理模板文件上传内容。';
  return undefined;
}

export function InstanceTemplatesPage({
  explicitNodeId,
  explicitTemplateId,
  onOpenTemplate,
  onOpenInstance,
  onBack,
}: {
  explicitNodeId?: string;
  explicitTemplateId?: string;
  onOpenTemplate: (nodeId: string, templateId: string) => void;
  onOpenInstance: (instanceId: string) => void;
  onBack: () => void;
}) {
  const nodeMode = useNodeMode();
  const { refresh: refreshTasks } = useAsyncTasks();
  const allowed =
    nodeMode.viewPhase === 'ready' &&
    nodeMode.view?.mode === 'multi' &&
    nodeMode.preview.active !== true;
  const nodes = nodeMode.nodes;
  const [selectedNodeId, setSelectedNodeId] = useState(explicitNodeId ?? '');
  const [view, setView] = useState<'browse' | 'createFromTemplate' | 'wizard'>(explicitTemplateId === undefined ? 'browse' : 'browse');
  const [createOpen, setCreateOpen] = useState(false);
  const [specOpen, setSpecOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [steamOpen, setSteamOpen] = useState(false);
  const [deletePreview, setDeletePreview] = useState<TemplateDeletePreview | null>(null);
  const [deleteChecked, setDeleteChecked] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{
    tone: 'success' | 'info' | 'warning';
    text: string;
  } | null>(null);
  const cancelled = useRef(false);
  const pendingCreate = useRef<{ fingerprint: string; id: string } | null>(null);
  useEffect(() => () => { cancelled.current = true; }, []);

  useEffect(() => {
    if (explicitNodeId !== undefined && explicitNodeId !== '') {
      setSelectedNodeId(explicitNodeId);
      return;
    }
    setSelectedNodeId((current) => current !== '' ? current : nodes.length === 1 ? nodes[0].id : '');
  }, [explicitNodeId, nodes]);
  useEffect(() => { cancelled.current = false; }, [selectedNodeId]);
  // 路由切到其它模板时收起 Steam 更新窗口；模板详情刷新不会关闭它，避免中断原操作回执。
  useEffect(() => { setSteamOpen(false); }, [explicitNodeId, explicitTemplateId]);

  const loadList = useCallback(
    () => selectedNodeId === ''
      ? Promise.resolve({ templates: [] as TemplateView[] })
      : instanceTemplatesApi.list(selectedNodeId),
    [selectedNodeId],
  );
  const listResource = useApiResource(loadList, `templates:${selectedNodeId}`);
  const loadDetail = useCallback(
    () => explicitNodeId !== undefined && explicitTemplateId !== undefined && allowed
      ? instanceTemplatesApi.get(explicitNodeId, explicitTemplateId)
      : Promise.resolve(undefined),
    [explicitNodeId, explicitTemplateId, allowed],
  );
  const detailResource = useApiResource(loadDetail, `template:${explicitNodeId}:${explicitTemplateId}`);
  const detail = detailResource.data;
  const templates = listResource.data?.templates ?? [];

  const pollAccepted = async (accepted: TemplateMutationResult, requestId: string) => {
    const operationId = isOperationReceipt(accepted) ? accepted.id || requestId : '';
    if (operationId === '') return { ok: true as const, templateId: isOperationReceipt(accepted) ? undefined : accepted.id };
    const outcome = await waitTemplateOperation(operationId, () => cancelled.current);
    if (outcome.kind === 'success') return { ok: true as const, templateId: outcome.templateId };
    return { ok: false as const, message: `${outcome.message}（操作编号 ${outcome.operationId}）` };
  };

  const createEmpty = async (value: { name: string; description: string; nodeId?: string }): Promise<string | null> => {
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
        requestId, name: value.name, ...(value.description === '' ? {} : { description: value.description }),
      });
      const result = await pollAccepted(accepted, requestId);
      if (!result.ok) return result.message;
      if (result.templateId === undefined || result.templateId === '') {
        return `操作已结束但回执缺少模板编号，不能确认空模板已创建；请按原操作编号 ${isOperationReceipt(accepted) ? accepted.id || requestId : requestId} 核对。`;
      }
      pendingCreate.current = null;
      setCreateOpen(false);
      setSelectedNodeId(targetNode);
      listResource.reload();
      onOpenTemplate(targetNode, result.templateId);
      return null;
    } catch (error: unknown) {
      if (error instanceof ApiError && error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)) {
        pendingCreate.current = null;
      }
      return createEmptyTemplateFailure(error, requestId);
    }
  };

  const saveSpec = async (spec: InstanceTemplateSpec, name: string, description: string): Promise<string | null> => {
    if (detail === undefined) return '模板尚未读取成功。';
    if (detail.status !== 'ready') return '模板正在办理其他操作，暂不能保存。';
    const requestId = createRequestId();
    try {
      const verified = await nodeMode.verifyTargetContext(nodeMode.contextSignature());
      if (!verified.ok) return verified.reason ?? '正式节点模式已变化，本次没有保存模板。';
      const accepted = await instanceTemplatesApi.update(detail.nodeId, detail.id, {
        version: detail.version, name, description, spec,
      });
      const result = await pollAccepted(accepted, requestId);
      if (!result.ok) return result.message;
      setSpecOpen(false);
      detailResource.reload();
      listResource.reload();
      setNotice({ tone: 'success', text: '运行规格已保存；内容仅更新模板，不会推送到已绑定实例。' });
      return null;
    } catch (error: unknown) {
      return `保存模板失败：${messageOf(error)}。已保留当前输入；请刷新后重试。`;
    }
  };

  const openDelete = async () => {
    if (detail === undefined) return;
    setDeleteError(null);
    setDeletePreview(null);
    setDeleteChecked(false);
    setDeleteBusy(true);
    try {
      const preview = await instanceTemplatesApi.previewDelete(detail.nodeId, detail.id, detail.version);
      setDeletePreview(preview);
    } catch (error: unknown) {
      setDeleteError(`读取删除预览失败：${messageOf(error)}；未提交删除。`);
    } finally {
      setDeleteBusy(false);
    }
  };

  const confirmDelete = async () => {
    if (detail === undefined || deletePreview === null || !deleteChecked || deleteBusy) return;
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
      const accepted = await instanceTemplatesApi.remove(detail.nodeId, detail.id, {
        requestId, confirmation: deletePreview.confirmation,
      });
      const result = await pollAccepted(accepted, requestId);
      if (!result.ok) {
        setDeleteError(result.message);
        setDeletePreview(null);
        setDeleteChecked(false);
        setDeleteBusy(false);
        return;
      }
      if (result.templateId !== detail.id) {
        setDeleteError(`操作已结束但模板编号与当前模板不一致（原操作编号 ${isOperationReceipt(accepted) ? accepted.id || requestId : requestId}）；不能确认删除或解绑，请到异步任务核对。`);
        setDeletePreview(null);
        setDeleteChecked(false);
        setDeleteBusy(false);
        return;
      }
      setDeletePreview(null);
      setDeleteBusy(false);
      setNotice({ tone: 'success', text: `已删除模板「${detail.name}」；模板目录已清理，绑定实例已解除且实例文件保留。` });
      onBack();
      listResource.reload();
    } catch (error: unknown) {
      setDeleteError(`删除请求未确认完成：${messageOf(error)}。原请求编号 ${requestId}；请到异步任务核对，未核实前不解绑。`);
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
          <InlineNotice type="danger" title="读取正式节点模式失败" description={`${nodeMode.viewError ?? '面板没有返回原因'}；请刷新或重试。`} />
        ) : <div role="status" aria-busy="true"><Skeleton active placeholder={<Skeleton.Paragraph rows={5} />} loading /><span>正在核对正式节点模式…</span></div>}
        <Button onClick={() => nodeMode.refresh()}>重新读取</Button>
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
        <Button onClick={onBack}>返回</Button>
      </div>
    );
  }
  if (view === 'wizard' && detail !== undefined) {
    return (
      <CreateFromTemplateWizard
        template={detail}
        onCancel={() => { setView('browse'); detailResource.reload(); }}
        onCreated={(instanceId, name) => {
          setView('browse');
          setNotice({ tone: 'success', text: `已创建实例「${name}」并绑定到模板，实例保持停止。` });
          onOpenInstance(instanceId);
        }}
        onAccepted={(operationId, name) => {
          setView('browse');
          setNotice({
            tone: 'info',
            text: `已提交从模板创建实例「${name}」（原操作编号 ${operationId}）；后台正在核对并创建，任务中心会显示对应任务的结果与失败原因；创建完成前不会提前跳转到新实例。`,
          });
          void refreshTasks();
          detailResource.reload();
          listResource.reload();
        }}
      />
    );
  }

  if (explicitTemplateId !== undefined && explicitNodeId !== undefined) {
    if (detailResource.phase === 'loading' && detail === undefined) {
      return <div className={pageStyles.page} role="status" aria-busy="true"><Skeleton active placeholder={<Skeleton.Paragraph rows={7} />} loading /><span>正在读取模板详情…</span></div>;
    }
    if (detail === undefined) {
      return (
        <div className={pageStyles.page}>
          <PageHeader title="实例模板" description="无法读取该模板。" />
          <InlineNotice type="danger" title="模板详情未读取成功" description={`${detailResource.error ?? '模板不存在或当前账号无权访问。'}；可返回列表重试。`} />
          <Button onClick={onBack}>返回模板列表</Button>
        </div>
      );
    }
    const blocked = templateCanCreate(detail);
    return (
      <div className={pageStyles.page}>
        <PageHeader
          title={detail.name}
          badge={<Tag size="small" type="light" color={detail.status === 'ready' ? 'blue' : 'amber'}>{detail.status === 'ready' ? '就绪' : detail.status === 'deleting' ? '删除中' : '待核查'}</Tag>}
          description={`节点 ${detail.nodeId} · 版本 ${detail.version} · ${sourceLabel(detail.source.kind)}`}
          actions={
            <>
              <Button icon={<IconArrowLeft />} theme="borderless" onClick={onBack}>返回列表</Button>
              <Button onClick={detailResource.reload}>刷新</Button>
              <Button onClick={() => setSpecOpen(true)} disabled={detail.status !== 'ready'} icon={<IconEdit />}>编辑运行规格</Button>
              <Button type="danger" theme="light" icon={<IconDelete />} disabled={detail.status !== 'ready' || deleteBusy} loading={deleteBusy && deletePreview === null} onClick={() => void openDelete()}>删除模板</Button>
            </>
          }
        />
        {notice === null ? null : <InlineNotice type={notice.tone} description={notice.text} onClose={() => setNotice(null)} />}
        <section className={pageStyles.surfaceCard}>
          <div className={pageStyles.surfaceHead}>
            <h2 className={pageStyles.surfaceTitle}>模板目录与运行规格</h2>
            <Tag size="small" type="light" color={detail.hasFiles === true ? 'green' : 'amber'}>{detail.hasFiles === true ? '已有内容' : '尚无内容或未核实'}</Tag>
          </div>
          {detail.description ? <p className={pageStyles.fieldDesc}>{detail.description}</p> : null}
          <dl className={styles.facts}>
            <div><dt>独占目录</dt><dd className={styles.mono}>{detail.workDir}</dd></div>
            <div><dt>本节点绑定实例</dt><dd>{detail.instanceCount} 个</dd></div>
            <div><dt>运行方式</dt><dd>{detail.spec === undefined ? '未配置' : instanceModeLabel(detail.spec.mode)}</dd></div>
            <div><dt>最近更新</dt><dd>{detail.updatedAt}</dd></div>
          </dl>
          {detail.spec === undefined ? (
            <InlineNotice type="warning" title="尚未配置启动规格" description="可以先上传模板文件；创建或维护实例前必须保存有效运行规格。" />
          ) : null}
          {detail.fileReason ? <InlineNotice type="warning" description={detail.fileReason} /> : null}
          <div className={pageStyles.actions} style={{ marginTop: 16 }}>
            <Button icon={<IconFolderOpen />} onClick={() => setFilesOpen(true)}>管理模板文件</Button>
            <Button icon={<IconTemplate />} theme="solid" type="primary" disabled={blocked !== undefined || detail.status !== 'ready'} onClick={() => setView('wizard')}>创建实例并绑定</Button>
            {blocked === undefined ? null : <span className={pageStyles.fieldDesc}>{blocked}</span>}
          </div>
          <p className={pageStyles.fieldDesc} style={{ marginTop: 12 }}>
            从模板创建的实例自动绑定；后续按模板更新或清空重装只在对应实例详情维护。模板改动不会自动推送，本页不提供解绑或推送其他实例。
          </p>
        </section>
        <TemplateSpecDialog visible={specOpen} template={detail} onCancel={() => setSpecOpen(false)} onSave={saveSpec} />
        {detail.steam === undefined ? null : (
          <section className={pageStyles.surfaceCard} aria-labelledby="template-steam-title">
            <div className={pageStyles.surfaceHead}>
              <h2 id="template-steam-title" className={pageStyles.surfaceTitle}>Steam 游戏更新</h2>
              <Tag size="small" type="light" color={detail.steam.requiresAccount ? 'amber' : 'teal'}>
                {detail.steam.requiresAccount ? '需要节点已认证账号' : '支持匿名更新'}
              </Tag>
            </div>
            <dl className={styles.facts}>
              <div><dt>Steam AppID</dt><dd className={styles.mono}>{detail.steam.appId}</dd></div>
              <div><dt>更新分支</dt><dd>{steamBranchDisplayLabel(detail.steam.branch)}</dd></div>
              <div>
                <dt>登录方式</dt>
                <dd>{detail.steam.requiresAccount ? '使用该节点已认证的 Steam 账号（每次选择）' : '匿名，或选择该节点已认证的 Steam 账号'}</dd>
              </div>
            </dl>
            <p className={pageStyles.fieldDesc}>
              通过该节点上的 SteamCMD 更新模板自身目录中的游戏文件，沿用原分支。只更新模板，已创建实例保持原状，模板目录不会被清空。
            </p>
            <div className={pageStyles.actions} style={{ marginTop: 16 }}>
              <Button
                icon={<IconSync />}
                theme="solid"
                type="primary"
                disabled={detail.status !== 'ready'}
                onClick={() => setSteamOpen(true)}
              >
                更新模板游戏
              </Button>
              {detail.status === 'ready' ? null : (
                <span className={pageStyles.fieldDesc}>模板当前不可更新，请等待办理中的任务结束后再试。</span>
              )}
            </div>
          </section>
        )}
        {detail.steam === undefined ? null : (
          <SteamTemplateUpdateDialog
            key={`steam-update:${detail.nodeId}:${detail.id}`}
            visible={steamOpen}
            template={detail}
            steam={detail.steam}
            nodeName={nodes.find((node) => node.id === detail.nodeId)?.name ?? detail.nodeId}
            onClose={() => setSteamOpen(false)}
            onChanged={() => { detailResource.reload(); listResource.reload(); }}
          />
        )}
        {filesOpen ? (
          <FilesDialog
            key={`template-files:${detail.nodeId}:${detail.id}`}
            fileScope={{ kind: 'template', nodeId: detail.nodeId, id: detail.id }}
            instanceName={detail.name}
            onClose={() => { setFilesOpen(false); detailResource.reload(); listResource.reload(); }}
          />
        ) : null}
        <Modal
          visible={deletePreview !== null || deleteError !== null}
          title={`删除模板：${detail.name}`}
          width={560}
          style={{ maxWidth: 'calc(100vw - 24px)' }}
          maskClosable={false}
          closable={!deleteBusy}
          closeOnEsc={!deleteBusy}
          onCancel={() => { if (!deleteBusy) { setDeletePreview(null); setDeleteError(null); } }}
          footer={
            <div className={styles.dialogFooter}>
              <Button disabled={deleteBusy} onClick={() => { setDeletePreview(null); setDeleteError(null); }}>取消</Button>
              <Button type="danger" theme="solid" loading={deleteBusy} disabled={!deleteChecked || deletePreview === null} onClick={() => void confirmDelete()}>删除模板与自身文件</Button>
            </div>
          }
        >
          {deleteError === null ? null : <InlineNotice type="danger" description={deleteError} />}
          {deletePreview === null ? null : (
            <>
              <InlineNotice
                type="warning"
                title="此操作不可撤销"
                description={`将删除模板及节点 ${detail.nodeId} 上的独占目录，再在成功核实后解除 ${deletePreview.instanceCount ?? detail.instanceCount} 个实例的绑定。实例本身和实例工作目录文件保留；不会删除外部挂载或历史备份。`}
              />
              <p className={styles.mono}>{deletePreview.workDir}</p>
              <p>确认有效期至 {deletePreview.expiresAt}。失败、待核查或结果不明时不会解绑。</p>
              <Checkbox checked={deleteChecked} disabled={deleteBusy} onChange={(event) => setDeleteChecked(event.target.checked === true)}>
                我已核对：删除模板「{deletePreview.templateName}」及其自身文件，成功后解绑实例
              </Checkbox>
            </>
          )}
        </Modal>
      </div>
    );
  }

  const columns = [
    {
      title: '模板',
      dataIndex: 'name',
      render: (_: unknown, record: TemplateView) => (
        <div>
          <Button theme="borderless" onClick={() => onOpenTemplate(record.nodeId, record.id)}>{record.name}</Button>
          <div className={pageStyles.fieldDesc}>{sourceLabel(record.source.kind)}{record.description ? ` · ${record.description}` : ''}</div>
        </div>
      ),
    },
    {
      title: '规格',
      dataIndex: 'spec',
      width: 150,
      render: (_: unknown, record: TemplateView) => record.spec === undefined ? <Tag size="small" type="light" color="amber">未配置</Tag> : instanceModeLabel(record.spec.mode),
    },
    {
      title: '绑定实例',
      dataIndex: 'instanceCount',
      width: 100,
      render: (value: number) => `${value} 个`,
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 110,
      render: (value: string) => <Tag size="small" type="light" color={value === 'ready' ? 'green' : value === 'deleting' ? 'amber' : 'red'}>{value === 'ready' ? '就绪' : value === 'deleting' ? '删除中' : value === 'needsReview' ? '待核查' : value}</Tag>,
    },
    {
      title: '操作',
      dataIndex: 'id',
      width: 210,
      render: (_: unknown, record: TemplateView) => {
        const blocked = templateCanCreate(record);
        return (
          <div className={pageStyles.actions}>
            <Button size="small" onClick={() => onOpenTemplate(record.nodeId, record.id)}>详情</Button>
            <Button
              size="small"
              theme="solid"
              type="primary"
              disabled={blocked !== undefined}
              title={blocked}
              onClick={() => onOpenTemplate(record.nodeId, record.id)}
            >
              打开并创建
            </Button>
          </div>
        );
      },
    },
  ];

  return (
    <div className={pageStyles.page}>
      <PageHeader
        title="实例模板"
        description="按节点维护同节点的运行规格与文件。模板只能创建全新实例，或由该实例详情按模板更新与重装。"
        actions={
          <>
            <Button icon={<IconRefresh />} loading={listResource.phase === 'loading'} onClick={listResource.reload}>刷新</Button>
            <Button icon={<IconPlus />} theme="solid" type="primary" onClick={() => setCreateOpen(true)}>创建空模板</Button>
          </>
        }
      />
      {notice === null ? null : <InlineNotice type={notice.tone} description={notice.text} onClose={() => setNotice(null)} />}
      <section className={pageStyles.surfaceCard}>
        <div className={styles.nodeBar}>
          <label htmlFor="template-node-select">节点</label>
          <Select
            id="template-node-select"
            style={{ minWidth: 260, maxWidth: '100%' }}
            value={selectedNodeId === '' ? undefined : selectedNodeId}
            placeholder="选择节点"
            optionList={nodes.map((node) => ({ value: node.id, label: `${node.name}（${node.id}）` }))}
            onChange={(value) => {
              setSelectedNodeId(String(value ?? ''));
              setNotice(null);
            }}
            aria-label="选择实例模板所在节点"
          />
          <span className={pageStyles.fieldDesc}>仅显示所选节点的模板；模板不能跨节点复制。</span>
        </div>
        {nodes.length === 0 ? (
          <Empty title="还没有登记节点" description="正式多节点模式需要至少登记一个节点；登记后这里可按节点创建空模板。" />
        ) : selectedNodeId === '' ? (
          <Empty title="请选择节点" description="只显示选定节点的模板。登记一台时可自动选中；多台节点需要明确选择，不按名称或排序猜测。" />
        ) : listResource.phase === 'error' && listResource.dataKey !== `templates:${selectedNodeId}` ? (
          <>
            <InlineNotice type="danger" title="读取模板失败" description={`${listResource.error ?? '节点没有返回原因'}；未显示其他节点的缓存。`} />
            <Button onClick={listResource.reload}>重试</Button>
          </>
        ) : (
          <>
            {listResource.phase === 'error' ? (
              <InlineNotice type="danger" title="模板列表刷新失败" description={`${listResource.error ?? '节点没有返回原因'}；下方是最近一次读取，可重试。`} />
            ) : null}
            <Table<TemplateView>
              rowKey="id"
              columns={columns}
              dataSource={listResource.dataKey === `templates:${selectedNodeId}` ? templates : []}
              loading={listResource.phase === 'loading'}
              pagination={false}
              scroll={{ x: 840 }}
              empty={<Empty title="这个节点还没有模板" description="可创建空模板后用文件管理上传内容，再配置运行规格；也可从实例列表右键或「更多」克隆为模板，或在游戏部署最后一步选择仅创建为模板。" />}
            />
          </>
        )}
      </section>
      <TemplateNameDialog
        visible={createOpen}
        title="创建空模板"
        description="在所选节点创建模板登记和独立空目录。创建完成后在模板详情打开文件管理上传服务端内容，并配置运行规格。空模板尚不能创建实例。"
        confirmLabel="创建空模板"
        nodes={nodes}
        initialNodeId={selectedNodeId}
        requireNode
        onCancel={() => setCreateOpen(false)}
        onSubmit={createEmpty}
      />
    </div>
  );
}
