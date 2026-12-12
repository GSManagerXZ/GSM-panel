import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Empty, Input, Radio, RadioGroup, Skeleton, Tag } from '@douyinfe/semi-ui';
import { IconRefresh, IconSearch } from '@douyinfe/semi-icons';
import { InlineNotice } from '../../components/InlineNotice';
import { PageHeader } from '../../components/PageHeader';
import { ToastNotice } from '../../components/ToastNotice';
import { useApiResource } from '../../hooks/useApiResource';
import { nodesApi } from '../../api/nodes';
import {
  gameDeploymentsApi,
  type GameDeploymentType,
  type SteamOperation,
} from '../../api/gameDeployments';
import { messageOf } from '../../lib/format';
import { formatUtcTimestamp, nodeChoiceMeta } from '../instances/model';
import type { PanelRoute } from '../../routes';
import { useSteamOperation } from './useSteamOperation';
import { OperationCard } from './OperationCard';
import { NodeWorkspace } from './NodeWorkspace';
import { operationPhaseMeta } from './model';
import pageStyles from '../page.module.css';
import styles from './deployments.module.css';

type NoticeTone = 'success' | 'warning' | 'danger' | 'info';

interface Notice {
  tone: NoticeTone;
  text: string;
}

interface TrackedOperation {
  operation: SteamOperation;
  title: string;
  /** 提交时的节点显示名快照；切换页面节点不改写 */
  nodeName: string;
}

export interface GameDeployPageProps {
  onNavigate: (route: PanelRoute) => void;
  onOpenInstance: (instanceId: string) => void;
}

const MAX_TRACKED = 6;

/**
 * 游戏部署（首期 Steam）：第一步必须选择目标节点，之后目录、账号、游戏清单与部署都绑定该节点。
 * 已提交的异步操作留在「已提交操作」里继续绑定原节点，切换节点不取消、不迁移、不重放。
 * 仅超级管理可见；本页不直连 Agent，也不保存任何认证秘密。
 */
export function GameDeployPage({ onNavigate, onOpenInstance }: GameDeployPageProps) {
  const loadNodes = useCallback(() => nodesApi.list(), []);
  const nodesResource = useApiResource(loadNodes, 'game-deploy-nodes');
  const loadTypes = useCallback(() => gameDeploymentsApi.types(), []);
  const typesResource = useApiResource(loadTypes, 'game-deploy-types');

  const [nodeId, setNodeId] = useState('');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [tracked, setTracked] = useState<TrackedOperation[]>([]);
  const [probeTitle, setProbeTitle] = useState('');
  const [probeNodeName, setProbeNodeName] = useState('');
  const [catalogSignal, setCatalogSignal] = useState(0);
  const [lookupValue, setLookupValue] = useState('');
  const [lookupBusy, setLookupBusy] = useState(false);
  const handledProbeRef = useRef<Set<string>>(new Set());

  const nodes = nodesResource.data?.nodes ?? [];
  const types: GameDeploymentType[] = typesResource.data?.types ?? [];
  const selectedNode = nodes.find((node) => node.id === nodeId);
  const probeTracker = useSteamOperation(gameDeploymentsApi.operation, true);
  const probeOperation = probeTracker.operation;

  const nodeNameOf = useCallback(
    (id: string) => {
      const found = nodes.find((node) => node.id === id);
      return found?.name ?? id;
    },
    [nodes],
  );

  const trackOperation = useCallback((operation: SteamOperation, title: string, nodeName: string) => {
    setTracked((previous) => {
      const rest = previous.filter((item) => item.operation.operationId !== operation.operationId);
      return [{ operation, title, nodeName }, ...rest].slice(0, MAX_TRACKED);
    });
  }, []);

  const showNotice = useCallback(
    (tone: NoticeTone, text: string) => setNotice({ tone, text }),
    [],
  );

  const handleSwitchNode = (next: string) => {
    setNotice(null);
    setNodeId(next);
  };

  // 探测完成：只有仍是当前节点时才自动重读预检，避免把旧节点结果带进新节点
  useEffect(() => {
    if (probeOperation === undefined || probeOperation.action !== 'probe') {
      return;
    }
    if (!operationPhaseMeta(probeOperation.phase).success) {
      return;
    }
    if (handledProbeRef.current.has(probeOperation.operationId)) {
      return;
    }
    handledProbeRef.current.add(probeOperation.operationId);
    if (probeOperation.nodeId === nodeId) {
      setCatalogSignal((value) => value + 1);
      setNotice({ tone: 'success', text: '环境探测已完成，已重新读取该节点预检结果。' });
    }
  }, [probeOperation, nodeId]);

  const lookupOperation = async () => {
    const id = lookupValue.trim();
    if (id === '' || lookupBusy) {
      return;
    }
    setLookupBusy(true);
    setNotice(null);
    try {
      const operation = await gameDeploymentsApi.operation(id);
      trackOperation(operation, '按编号查询', nodeNameOf(operation.nodeId));
      setLookupValue('');
      setNotice({ tone: 'success', text: `已读取操作 ${operation.operationId} 的最新回执。` });
    } catch (error: unknown) {
      setNotice({
        tone: 'danger',
        text: `读取操作 ${id} 失败：${messageOf(error)}。认证或删除账号的操作请到节点账号区查看。`,
      });
    } finally {
      setLookupBusy(false);
    }
  };

  return (
    <div className={pageStyles.page}>
      <PageHeader
        title="游戏部署"
        description="仅超级管理。先选择目标节点，再按该节点实际平台、镜像与 SteamCMD 状态部署游戏；本页不直连节点，也不保存 Steam 密码或验证码。"
        actions={
          <Button
            icon={<IconRefresh />}
            loading={nodesResource.phase === 'loading'}
            onClick={() => nodesResource.reload()}
          >
            读取节点
          </Button>
        }
      />

      {notice === null ? null : (
        <ToastNotice type={notice.tone} theme="light" description={notice.text} onClose={() => setNotice(null)} />
      )}

      <section className={pageStyles.surfaceCard} aria-label="选择目标节点">
        <div className={pageStyles.surfaceHead}>
          <h2 className={pageStyles.surfaceTitle}>目标节点</h2>
          <span className={pageStyles.fieldDesc}>
            环境、目录、账号与可部署游戏都绑定所选节点；切换会重新校验，不沿用旧结果。
          </span>
        </div>

        {nodesResource.error === undefined ? null : (
          <>
            <InlineNotice
              type="danger"
              title="读取节点失败"
              description={`${nodesResource.error}；可重试。节点名册不可用时不展示任何可部署项。`}
            />
            <div className={pageStyles.actions}>
              <Button onClick={() => nodesResource.reload()}>重试读取节点</Button>
            </div>
          </>
        )}

        {nodesResource.data === undefined && nodesResource.error === undefined ? (
          <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
            <Skeleton active placeholder={<Skeleton.Paragraph rows={3} />} loading />
          </div>
        ) : null}

        {nodesResource.data !== undefined && nodes.length === 0 ? (
          <Empty
            title="还没有可选择的节点"
            description="先在「节点管理」登记并恢复连接，再回到本页选择目标节点。"
          />
        ) : null}

        {nodes.length === 0 ? null : (
          <RadioGroup
            type="card"
            className={styles.nodeGrid}
            value={nodeId}
            aria-label="选择游戏部署的目标节点"
            onChange={(event) => handleSwitchNode(String(event.target.value ?? ''))}
          >
            {nodes.map((node) => {
              const meta = nodeChoiceMeta(node);
              const windows = /^win/i.test((node.os ?? '').trim());
              return (
                <Radio
                  key={node.id}
                  value={node.id}
                  disabled={!meta.selectable}
                  style={{ width: '100%' }}
                >
                  <div className={styles.nodeCardBody}>
                    <span className={styles.nodeCardTitle}>
                      <span className={styles.nodeCardName}>{node.name}</span>
                      <Tag size="small" type="light" color={meta.tone}>
                        {meta.label}
                      </Tag>
                    </span>
                    <span className={styles.nodeCardMeta}>
                      {node.os === undefined || node.os === '' ? '未报告系统' : node.os}
                      {node.arch === undefined || node.arch === '' ? '' : ` / ${node.arch}`}
                      {node.lastSeenAt === undefined ? '' : ` · 最后观测 ${formatUtcTimestamp(node.lastSeenAt)}`}
                    </span>
                    {windows ? (
                      <span className={styles.nodeCardMeta}>
                        SteamCMD 目录：
                        <span className={pageStyles.mono}>
                          {(node.steamcmdDirectory ?? '').trim() === '' ? '未配置' : node.steamcmdDirectory}
                        </span>
                      </span>
                    ) : null}
                    {meta.selectable ? null : (
                      <span className={styles.nodeCardReason}>{meta.reason}</span>
                    )}
                  </div>
                </Radio>
              );
            })}
          </RadioGroup>
        )}

        {nodesResource.data !== undefined && nodeId !== '' && selectedNode === undefined ? (
          <InlineNotice
            type="warning"
            description="所选节点已不在当前名册（可能刚被移除）；请重新选择目标节点，旧节点的工作区不会继续显示。"
          />
        ) : null}

        {typesResource.error === undefined ? null : (
          <InlineNotice
            type="warning"
            description={`读取部署类型失败：${typesResource.error}；Steam 部署仍可按默认类型继续，恢复后可重试。`}
          />
        )}
      </section>

      {selectedNode === undefined ? null : (
        <NodeWorkspace
          key={selectedNode.id}
          node={selectedNode}
          types={types}
          typesLoading={typesResource.phase === 'loading'}
          catalogReloadSignal={catalogSignal}
          onNavigate={onNavigate}
          onNotice={showNotice}
          onProbeSubmitted={(operation) => {
            setProbeTitle('环境探测');
            setProbeNodeName(selectedNode.name);
            probeTracker.track(operation);
            setNotice({ tone: 'info', text: '环境探测已受理；页面会继续查询原操作，不自动重发。' });
          }}
          onDeploySubmitted={(operation, context) => {
            trackOperation(operation, context.gameName, context.nodeName);
            setNotice({
              tone: 'success',
              text: `已受理「${context.gameName}」部署；完成前可在「已提交操作」按原编号查看进度，关闭页面不会取消任务。`,
            });
          }}
        />
      )}

      <section className={pageStyles.surfaceCard} aria-label="已提交的 Steam 操作">
        <div className={pageStyles.surfaceHead}>
          <h2 className={pageStyles.surfaceTitle}>已提交操作</h2>
          <span className={pageStyles.fieldDesc}>
            按原操作编号只读查询；切换节点不会取消、迁移或重放。本页记录只在本次打开期间保留，关闭后可按编号查询。
          </span>
        </div>

        <div className={styles.lookupRow}>
          <Input
            prefix={<IconSearch />}
            value={lookupValue}
            placeholder="按操作编号查询（例如刚提交但页面已刷新的操作）"
            aria-label="按操作编号查询 Steam 操作"
            onChange={setLookupValue}
            onEnterPress={() => void lookupOperation()}
            className={pageStyles.mono}
          />
          <Button loading={lookupBusy} disabled={lookupValue.trim() === ''} onClick={() => void lookupOperation()}>
            查询
          </Button>
        </div>

        {probeOperation === undefined ? null : (
          <OperationCard
            title={probeTitle === '' ? '环境探测' : probeTitle}
            nodeName={probeNodeName === '' ? nodeNameOf(probeOperation.nodeId) : probeNodeName}
            operation={probeOperation}
            read={gameDeploymentsApi.operation}
            active
            onNavigateTasks={() => onNavigate('tasks')}
          />
        )}

        {tracked.map((item) => (
          <OperationCard
            key={item.operation.operationId}
            title={item.title}
            nodeName={item.nodeName}
            operation={item.operation}
            read={gameDeploymentsApi.operation}
            active
            onOpenInstance={onOpenInstance}
            onNavigateTasks={() => onNavigate('tasks')}
            onRemove={() =>
              setTracked((previous) =>
                previous.filter((entry) => entry.operation.operationId !== item.operation.operationId),
              )
            }
          />
        ))}

        {probeOperation === undefined && tracked.length === 0 ? (
          <p className={pageStyles.fieldDesc}>
            还没有提交过 Steam 操作。游戏安装、环境探测或实例维护提交后，会在这里按原编号显示阶段、任务号与结果。
          </p>
        ) : null}
      </section>
    </div>
  );
}
