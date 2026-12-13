import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Input, Steps, Tag } from '@douyinfe/semi-ui';
import { IconRefresh, IconSearch } from '@douyinfe/semi-icons';
import { PageHeader } from '../../components/PageHeader';
import { ToastNotice } from '../../components/ToastNotice';
import { useApiResource } from '../../hooks/useApiResource';
import { nodesApi } from '../../api/nodes';
import {
  gameDeploymentsApi,
  type GameDeploymentType,
  type SteamLoginMode,
  type SteamOperation,
} from '../../api/gameDeployments';
import { messageOf } from '../../lib/format';
import type { PanelRoute } from '../../routes';
import { useSteamOperation } from './useSteamOperation';
import { useNodeDeployData } from './useNodeDeployData';
import { OperationCard } from './OperationCard';
import { DeployStepType } from './DeployStepType';
import { DeployStepNode } from './DeployStepNode';
import { DeployStepAccount } from './DeployStepAccount';
import { DeployStepGames } from './DeployStepGames';
import {
  canProceedFromAccountStep,
  canProceedFromNodeStep,
  canProceedFromTypeStep,
  environmentCheckView,
  isSteamTypeSupported,
  maxReachableDeployStep,
  operationPhaseMeta,
  resolveSelectedAccountId,
  type DeployWizardStep,
} from './model';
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
 * 引导式游戏部署页面（四步）：
 * 1. 选择部署游戏类型（Steam）
 * 2. 选择部署目标节点并执行实时环境检测（环境检测：就绪后放行）
 * 3. 选择 Steam 账户（匿名登录 / 绑定 Steam 账号）
 * 4. 浏览并部署适配该节点的可部署游戏
 *
 * 已提交的异步操作留在底部「已提交操作」按原编号跟踪，切换步骤或节点不会取消、迁移或重放。
 * 仅超级管理可见；本页不直连 Agent，也不保存任何 Steam 密码或验证码。
 */
export function GameDeployPage({ onNavigate, onOpenInstance }: GameDeployPageProps) {
  const loadNodes = useCallback(() => nodesApi.list(), []);
  const nodesResource = useApiResource(loadNodes, 'game-deploy-nodes');
  const loadTypes = useCallback(() => gameDeploymentsApi.types(), []);
  const typesResource = useApiResource(loadTypes, 'game-deploy-types');

  const [step, setStep] = useState<DeployWizardStep>(0);
  const [typeId, setTypeId] = useState('steam');
  const [nodeId, setNodeId] = useState('');
  const [loginMode, setLoginMode] = useState<SteamLoginMode>('anonymous');
  const [selectedAccountId, setSelectedAccountId] = useState('');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [tracked, setTracked] = useState<TrackedOperation[]>([]);
  const [probeTitle, setProbeTitle] = useState('');
  const [probeNodeName, setProbeNodeName] = useState('');
  const [catalogSignal, setCatalogSignal] = useState(0);
  const [lookupValue, setLookupValue] = useState('');
  const [lookupBusy, setLookupBusy] = useState(false);
  const handledProbeRef = useRef<Set<string>>(new Set());
  const operationsRef = useRef<HTMLElement | null>(null);

  const nodes = nodesResource.data?.nodes ?? [];
  const types: GameDeploymentType[] = typesResource.data?.types ?? [];
  const typesLoading = typesResource.phase === 'loading' && typesResource.data === undefined;
  const steamSupported = isSteamTypeSupported(
    typesResource.data?.types,
    typesLoading,
    typesResource.error,
  );
  const selectedNode = nodes.find((node) => node.id === nodeId);

  const nodeData = useNodeDeployData(selectedNode?.id ?? '', catalogSignal);
  const probeTracker = useSteamOperation(gameDeploymentsApi.operation, true);
  const probeOperation = probeTracker.operation;

  const effectiveAccountId = resolveSelectedAccountId(nodeData.accounts, selectedAccountId);
  const effectiveAccount = (nodeData.accounts?.accounts ?? []).find(
    (item) => item.accountId === effectiveAccountId,
  );

  const catalogReady = nodeData.catalog?.ready === true;
  const envView = environmentCheckView(
    nodeData.catalog,
    nodeData.catalogPhase,
    nodeData.catalogError,
  );

  const canNextFromType = canProceedFromTypeStep(typeId, steamSupported, typesLoading);
  const canNextFromNode = canProceedFromNodeStep({
    typeId,
    steamSupported,
    typesLoading,
    nodeSelected: selectedNode !== undefined,
    catalogReady,
  });
  const canNextFromAccount = canProceedFromAccountStep(
    loginMode,
    nodeData.accounts,
    effectiveAccountId,
  );

  const maxReachable = maxReachableDeployStep({
    typeId,
    steamSupported,
    typesLoading,
    nodeSelected: selectedNode !== undefined,
    catalogReady,
    loginMode,
    accounts: nodeData.accounts,
    selectedAccountId: effectiveAccountId,
  });

  // 后端类型列表加载后若当前 typeId 不在列表中，回落到第一个可用类型
  useEffect(() => {
    if (types.length === 0) {
      return;
    }
    if (!types.some((item) => item.id === typeId)) {
      setTypeId(types[0].id);
    }
  }, [types, typeId]);

  // 所选节点刚被移除时，退回到目标节点步骤，不继续展示旧节点的账号或游戏清单
  useEffect(() => {
    if (nodesResource.data !== undefined && nodeId !== '' && selectedNode === undefined && step > 1) {
      setStep(1);
    }
  }, [nodesResource.data, nodeId, selectedNode, step]);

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
    // 切换节点必须清空节点专属账号选择，避免把旧节点的账号带到新节点
    setLoginMode('anonymous');
    setSelectedAccountId('');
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

  const handleStepSelect = (nextIndex: number) => {
    if (nextIndex < 0 || nextIndex > 3) {
      return;
    }
    if (nextIndex <= maxReachable) {
      setStep(nextIndex as DeployWizardStep);
    }
  };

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

  const activeOpsCount = (probeOperation === undefined ? 0 : 1) + tracked.length;
  const selectedTypeLabel = types.find((item) => item.id === typeId)?.label ?? 'Steam';

  const nodeStepStatus =
    step > 1 && catalogReady
      ? 'finish'
      : step === 1
        ? envView.status === 'error'
          ? 'error'
          : envView.status === 'notReady'
            ? 'warning'
            : 'process'
        : catalogReady
          ? 'finish'
          : 'wait';

  const nodeStepDesc =
    selectedNode === undefined
      ? '选择节点并检测环境'
      : `${selectedNode.name} · ${envView.label}`;

  const accountStepDesc =
    !canNextFromNode
      ? '匿名或绑定账号'
      : loginMode === 'anonymous'
        ? '匿名登录'
        : effectiveAccount !== undefined
          ? `绑定 · ${effectiveAccount.loginName}`
          : '待选择绑定账号';

  const gamesStepDesc =
    catalogReady && nodeData.catalog !== undefined
      ? `可部署 ${nodeData.catalog.games.length} 款游戏`
      : '浏览并部署游戏';

  return (
    <div className={pageStyles.page}>
      <PageHeader
        title="游戏部署"
        description="仅超级管理。按步骤选择部署类型、目标节点与 Steam 账户，环境检测就绪后即可部署适配游戏；本页不直连节点，也不保存 Steam 密码或验证码。"
        actions={
          <div className={pageStyles.actions}>
            {activeOpsCount > 0 ? (
              <Button
                onClick={() => operationsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
              >
                已提交操作
                <Tag size="small" type="solid" color="blue" style={{ marginLeft: 6 }}>
                  {activeOpsCount}
                </Tag>
              </Button>
            ) : null}
            <Button
              icon={<IconRefresh />}
              loading={nodesResource.phase === 'loading'}
              onClick={() => {
                nodesResource.reload();
                typesResource.reload();
                if (selectedNode !== undefined) {
                  nodeData.reloadAll();
                }
              }}
            >
              刷新状态
            </Button>
          </div>
        }
      />

      {notice === null ? null : (
        <ToastNotice
          type={notice.tone}
          theme="light"
          description={notice.text}
          onClose={() => setNotice(null)}
        />
      )}

      <nav className={`${pageStyles.surfaceCard} ${styles.stepperCard}`} aria-label="游戏部署向导步骤">
        <Steps
          type="basic"
          size="small"
          current={step}
          onChange={handleStepSelect}
          className={styles.stepsBar}
          aria-label="游戏部署步骤进度"
        >
          <Steps.Step
            title="选择部署类型"
            description={selectedTypeLabel}
            status={step > 0 ? 'finish' : 'process'}
          />
          <Steps.Step
            title="目标节点与检测"
            description={nodeStepDesc}
            status={nodeStepStatus}
            className={maxReachable < 1 ? styles.stepLocked : undefined}
          />
          <Steps.Step
            title="选择 Steam 账户"
            description={accountStepDesc}
            status={step > 2 && canNextFromAccount ? 'finish' : step === 2 ? 'process' : 'wait'}
            className={maxReachable < 2 ? styles.stepLocked : undefined}
          />
          <Steps.Step
            title="可部署游戏"
            description={gamesStepDesc}
            status={step === 3 ? 'process' : 'wait'}
            className={maxReachable < 3 ? styles.stepLocked : undefined}
          />
        </Steps>
      </nav>

      {step === 0 ? (
        <DeployStepType
          types={types}
          typesLoading={typesLoading}
          typesError={typesResource.error}
          selectedTypeId={typeId}
          canNext={canNextFromType}
          onSelectType={(next) => {
            setTypeId(next);
            setNotice(null);
          }}
          onRetryTypes={() => typesResource.reload()}
          onNext={() => setStep(1)}
        />
      ) : null}

      {step === 1 ? (
        <DeployStepNode
          nodes={nodes}
          nodesPhase={nodesResource.phase}
          nodesError={nodesResource.error}
          selectedNodeId={nodeId}
          selectedNode={selectedNode}
          catalog={nodeData.catalog}
          catalogPhase={nodeData.catalogPhase}
          catalogError={nodeData.catalogError}
          options={nodeData.options}
          steamSupported={steamSupported}
          typesLoading={typesLoading}
          canNext={canNextFromNode}
          onSelectNode={handleSwitchNode}
          onReloadNodes={() => nodesResource.reload()}
          onReloadCatalog={() => nodeData.reloadAll()}
          onNavigate={onNavigate}
          onNotice={showNotice}
          onProbeSubmitted={(operation) => {
            if (selectedNode === undefined) {
              return;
            }
            setProbeTitle('环境探测');
            setProbeNodeName(selectedNode.name);
            probeTracker.track(operation);
            setNotice({ tone: 'info', text: '环境探测已受理；页面会继续查询原操作，不自动重发。' });
          }}
          onBack={() => setStep(0)}
          onNext={() => setStep(2)}
        />
      ) : null}

      {step === 2 && selectedNode !== undefined && nodeData.catalog !== undefined ? (
        <DeployStepAccount
          node={selectedNode}
          catalog={nodeData.catalog}
          accounts={nodeData.accounts}
          accountsPhase={nodeData.accountsPhase}
          accountsError={nodeData.accountsError}
          loginMode={loginMode}
          selectedAccountId={effectiveAccountId}
          canNext={canNextFromNode && canNextFromAccount}
          onSelectLoginMode={(mode) => {
            setLoginMode(mode);
            if (mode === 'account' && effectiveAccountId !== '') {
              setSelectedAccountId(effectiveAccountId);
            }
          }}
          onSelectAccount={(accountId) => setSelectedAccountId(accountId)}
          onReloadAccounts={nodeData.reloadAccounts}
          onNotice={showNotice}
          onBack={() => setStep(1)}
          onNext={() => setStep(3)}
        />
      ) : null}

      {step === 3 && selectedNode !== undefined ? (
        <DeployStepGames
          node={selectedNode}
          catalog={nodeData.catalog}
          catalogPhase={nodeData.catalogPhase}
          catalogError={nodeData.catalogError}
          options={nodeData.options}
          accounts={nodeData.accounts}
          steamSupported={steamSupported}
          typesLoading={typesLoading}
          typeId={typeId}
          loginMode={loginMode}
          selectedAccountId={effectiveAccountId}
          onJumpStep={(target) => {
            if (target <= maxReachable || target < step) {
              setStep(target);
            }
          }}
          onReloadAll={nodeData.reloadAll}
          onDeploySubmitted={(operation, context) => {
            trackOperation(operation, context.gameName, context.nodeName);
            setNotice({
              tone: 'success',
              text: `已受理「${context.gameName}」部署；完成前可在下方「已提交操作」按原编号查看进度，关闭页面不会取消任务。`,
            });
          }}
        />
      ) : null}

      <section
        ref={operationsRef}
        className={pageStyles.surfaceCard}
        aria-label="已提交的 Steam 操作"
      >
        <div className={pageStyles.surfaceHead}>
          <div className={styles.sectionTitleGroup}>
            <h2 className={pageStyles.surfaceTitle}>已提交操作</h2>
            {activeOpsCount === 0 ? null : (
              <Tag size="small" type="light" color="blue">
                {activeOpsCount} 条记录
              </Tag>
            )}
          </div>
          <span className={pageStyles.fieldDesc}>
            按原操作编号只读查询；切换步骤或节点不会取消、迁移或重放。刷新页面后可按编号恢复查看。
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
            还没有提交过 Steam 操作。提交游戏部署或环境探测后，会在这里按原编号实时展示阶段、任务号与进度。
          </p>
        ) : null}
      </section>
    </div>
  );
}
