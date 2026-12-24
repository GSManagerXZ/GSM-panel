import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Button, Input, Modal } from '@douyinfe/semi-ui';
import { IconBox, IconChevronRight, IconRefresh } from '@douyinfe/semi-icons';
import type { InstanceDetail } from '../../../../api/instances';
import { InlineNotice } from '../../../../components/InlineNotice';
import { DocsGuideButton } from '../../../../components/docsGuide/DocsGuideButton';
import {
  joinClassNames,
  useMinecraftTheme,
} from '../../../../components/minecraftTheme/MinecraftThemeContext';
import { useApiResource } from '../../../../hooks/useApiResource';
import { messageOf } from '../../../../lib/format';
import { useNodeMode } from '../../../../state/nodeMode/NodeModeProvider';
import { findRegisteredNode } from '../../../../state/nodeMode/model';
import { instanceStateMeta } from '../../model';
import detail from '../detail.module.css';
import { modApi, type ModApi } from './api';
import { ModMarket } from './ModMarket';
import {
  canCancelOperation, coreLabel, installProblem, modDialogPhase, pending, recall, sameTarget, statusText, storageKey, supported,
  targetFolder, targetProblem, verifyAssignedTarget,
  type Maintenance, type Selection, type Target,
} from './model';
import { useModOperation } from './useModOperation';
import styles from './mods.module.css';

interface Props {
  instance: InstanceDetail;
  username: string;
  detailError?: string;
}

function readSaved(key: string) {
  try {
    return { saved: recall(key) };
  } catch (error) {
    return { problem: `无法读取原操作：${messageOf(error)}。请检查浏览器存储，并核对任务中心。` };
  }
}

function selectionText(item: Selection & { minecraftVersion?: string }) {
  const base = `${item.source} · 项目 ${item.projectId} · 版本 ${item.versionId} · 文件 ${item.fileId}`;
  return item.minecraftVersion ? `${base} · Minecraft ${item.minecraftVersion}` : base;
}

function Inventory({ data }: { data: Maintenance }) {
  return (
    <section aria-label="已安装清单">
      <h3 className={styles.heading}>目录清单{data.folder && ` · ${data.folder}`}</h3>
      {!data.entries ? <p>节点未返回清单，请重新核对。</p> : !data.entries.length ? <p>目录中暂无 JAR 文件。</p> :
        data.entries.map(entry => (
          <div key={entry.name} className={styles.row}>
            <div className={styles.grow}>
              <strong>{entry.name}</strong>
              <div>{entry.installed ? `已安装 · ${selectionText(entry.installed)}` : '未识别来源'}</div>
              <div className={styles.note}>SHA-256：<code>{entry.sha256 || '未返回'}</code></div>
            </div>
          </div>
        ))}
    </section>
  );
}

function Content(props: Props & { open: boolean }) {
  const { instance } = props;
  const [denied, setDenied] = useState(false);
  const target = useMemo(() => ({ nodeId: instance.nodeId, instanceId: instance.id }), [instance.nodeId, instance.id]);
  const api = useMemo(() => modApi(target, () => setDenied(true)), [target]);
  if (denied) return <InlineNotice type="danger" title="无法访问模组与插件"
    description="会话或权限已失效，或实例不存在。若已提交安装，浏览器已保留待查的原操作编号。请恢复访问后按原号或在任务中心查证，不要重复安装。" />;
  return <Workspace {...props} api={api} target={target} />;
}

function Workspace({ instance, username, detailError, api, target, open }: Props & { api: ModApi; target: Target; open: boolean }) {
  const mc = useMinecraftTheme();
  const mode = useNodeMode();
  const [lookup, setLookup] = useState('');
  const key = storageKey(username, target);
  const [{ saved, problem }] = useState(() => readSaved(key));
  const preflight = useApiResource(api.maintenance);
  const data = preflight.phase === 'ready' ? preflight.data : undefined;
  const history = (data?.operations ?? []).filter(item => sameTarget(target, item) && item.operationId && item.operationId === item.requestId);
  const task = useModOperation(api, target, key, saved, history, preflight.reload, open);
  const { op, original, busy } = task;
  const current = original ?? op;
  // 预设匹配出核心后即可展示；目标目录由核心类别决定，没有原部署构建也可安装。
  const core = data?.core || instance.minecraftCore;
  const folder = data?.folder || targetFolder(core);
  const resultRef = useRef<HTMLElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (task.error) errorRef.current?.focus();
    else if (task.id) resultRef.current?.focus();
  }, [task.error, task.id]);
  // 普通用户没有节点名册；单、多节点都由实例预检核对原登记和可安装状态。
  const isAdmin = mode.role === 'admin';
  const nodeProblem = isAdmin && (mode.targetBlockers[0] || mode.viewError || mode.nodesError ||
    targetProblem(mode.view, target.nodeId, mode.target.nodeId) ||
    (!findRegisteredNode(mode.nodes, target.nodeId) ? '实例节点不在登记名册中，请刷新节点信息。' : ''));
  const blocked = problem || detailError || nodeProblem ||
    (data ? installProblem(data, instance.minecraftCore) : '');
  return (
    <div className={joinClassNames(styles.stack, mc.active && styles.mc)} inert={!open}>
      <dl className={detail.dialogFacts}>
        <div><dt>节点</dt><dd>{data?.nodeName || instance.nodeName} <code>{target.nodeId}</code></dd></div>
        <div><dt>实例</dt><dd>{data?.instanceName || instance.name} <code>{target.instanceId}</code></dd></div>
        <div><dt>预设 / 加载器</dt><dd>{coreLabel(core) || '未核实'}{folder && ` · ${folder}/`}</dd></div>
        <div><dt>Minecraft 版本</dt><dd>{data?.minecraftVersion || '无默认版本，搜索和安装前须在下方选择'}{data?.build && ` · 构建 ${data.build}`}</dd></div>
        <div><dt>运行状态</dt><dd>{instanceStateMeta(data?.runningState ?? instance.state).label}</dd></div>
      </dl>
      <div className={styles.line}>
        <div className={styles.grow} role="status">
          {preflight.phase === 'loading' ? '正在核对实例预设与节点清单…'
            : !supported(core) ? '预设核对' : folder === 'plugins' ? '服务端插件' : data?.eligible ? '服务端模组' : '预设核对'}
        </div>
        <Button icon={<IconRefresh aria-hidden="true" />} disabled={busy || preflight.phase === 'loading'} onClick={() => {
          if (isAdmin) mode.refresh();
          preflight.reload();
        }}>重新核对</Button>
      </div>
      {preflight.error && <InlineNotice type="danger" description={`预检失败：${preflight.error}。可重新核对，不会重发安装。`} />}
      {blocked && <InlineNotice type="warning" title="暂不能安装" description={blocked} />}
      {task.notice && <InlineNotice type="warning" description={task.notice} />}
      {task.error && <div ref={errorRef} tabIndex={-1} role="alert"><InlineNotice type="danger" description={task.error} /></div>}
      {current && (
        <section ref={resultRef} tabIndex={-1} className={styles.stack} aria-label="安装操作">
          <div className={styles.line}>
            <strong className={styles.grow}>操作编号：<code>{task.id}</code></strong>
            <Button disabled={busy} onClick={() => void task.check(current)}>按原号查证</Button>
            {op && op.operationId === task.id && canCancelOperation(op) && (
              <Button type="danger" disabled={busy || !!task.error} onClick={() => void task.check(op, true)}>请求取消</Button>
            )}
          </div>
          <div className={styles.note}>{selectionText(current)}</div>
          <div role="status">
            {op && op.operationId === task.id ? (
              <>
                <strong>{op.alreadyInstalled && op.status === 'installed' && '文件已存在，'}{statusText[op.status]}</strong>
                {op.phase && ` · ${op.phase}`}
                {op.cancelRequested && pending(op) && ' · 已请求取消，等待节点确认'}
                {op.message && <div>{op.message}</div>}
                {op.taskId && <div>节点任务：<code>{op.taskId}</code></div>}
                {op.installed && <div>{op.installed.name} · SHA-256：<code>{op.installed.sha256}</code></div>}
              </>
            ) : busy ? '正在等待回执…' : '结果尚未确认'}
          </div>
        </section>
      )}
      {data && !original && supported(instance.minecraftCore) && data.eligible && data.core === instance.minecraftCore && (
        <ModMarket data={data} api={api} busy={busy} blocked={blocked}
          install={selection => {
            if (!blocked) void task.install(selection, async () => isAdmin
              ? mode.verifyTargetContext(mode.contextSignature())
              : verifyAssignedTarget(data, await api.maintenance()));
          }} />
      )}
      {data && <Inventory data={data} />}
      <section aria-label="安装记录">
          <h3 className={styles.heading}>安装记录</h3>
          {!original && <form className={styles.line} onSubmit={event => {
            event.preventDefault();
            if (!busy && lookup.trim()) void task.check(lookup.trim());
          }}>
            <div className={styles.grow}>
              <Input aria-label="操作编号" placeholder="输入原操作编号…" name="operationId" autoComplete="off" spellCheck={false}
                value={lookup} onChange={setLookup} disabled={busy} />
            </div>
            <Button htmlType="submit" disabled={!lookup.trim() || busy}>按编号查证</Button>
          </form>}
          {history.map(item => (
            <div key={item.operationId} className={styles.row}>
              <div className={styles.grow}>
                {Object.hasOwn(statusText, item.status) ? statusText[item.status] : '未核实'} · <code>{item.operationId}</code>
                <div className={styles.note}>{selectionText(item)}</div>
              </div>
              <Button disabled={busy || (!!original && item.requestId !== task.id)}
                aria-label={`查证操作 ${item.operationId}`} onClick={() => void task.check(original ?? item)}>查证</Button>
            </div>
          ))}
      </section>
    </div>
  );
}

export function MinecraftModsAction(props: Props) {
  const { instance, username } = props;
  const mc = useMinecraftTheme();
  const [phase, dispatch] = useReducer(modDialogPhase, 'closed');
  const open = phase === 'open';
  const [closingKey, setClosingKey] = useState('');
  const mode = useNodeMode();
  const node = findRegisteredNode(mode.nodes, instance.nodeId);
  const contextKey = open ? JSON.stringify([mode.contextSignature(), node?.endpoint, node?.fingerprint,
    node?.bootId, instance.minecraftCore, instance.version, instance.state, props.detailError]) : closingKey;
  // 绑定失效后仍让原操作者核对已提交任务，但不能进入市场。
  if (phase === 'closed' && !supported(instance.minecraftCore) && !readSaved(storageKey(username, {
    nodeId: instance.nodeId, instanceId: instance.id,
  })).saved) return null;
  return (
    <>
      <Button theme="borderless" icon={<IconBox aria-hidden="true" />} className={detail.railAction}
        aria-haspopup="dialog" aria-expanded={open} onClick={() => dispatch('open')}>
        模组与插件 <IconChevronRight className={detail.railChevron} aria-hidden="true" />
      </Button>
      <Modal
        visible={open}
        title={
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span>模组与插件</span>
            <DocsGuideButton articleId="minecraft-deploy" variant="icon" tooltipZIndex={1100} />
          </span>
        }
        centered size="medium" className={joinClassNames(styles.dialog, mc.active && mc.modalClass)} motion maskClosable={false}
        style={{ maxWidth: 'calc(100vw - 24px)' }} bodyStyle={{ height: 'min(640px, 70dvh)', overflow: 'auto', overscrollBehavior: 'contain' }}
        footer={null} afterClose={() => dispatch('afterClose')} onCancel={() => {
          if (!open) return;
          // 退出期间不因实例状态刷新而重新挂载预检；撤权仍由 Content 和详情页即时处理。
          setClosingKey(contextKey);
          dispatch('close');
        }}>
        <Content {...props} open={open} key={contextKey} />
      </Modal>
    </>
  );
}
