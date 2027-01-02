import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Button,
  Checkbox,
  Input,
  Modal,
  Progress,
  Radio,
  RadioGroup,
  Select,
  Tag,
  Typography,
} from '@douyinfe/semi-ui';
import { IconCopy, IconInfoCircle, IconRefresh } from '@douyinfe/semi-icons';
import { InlineNotice } from '../../../../components/InlineNotice';
import { ApiError } from '../../../../api/http';
import {
  gameDeploymentsApi,
  getSteamBranches,
  type SteamBranchesResponse,
  type SteamMaintenanceAction,
  type SteamMaintenanceInput,
  type SteamOperation,
} from '../../../../api/gameDeployments';
import { steamAuthApi, type SteamAccount } from '../../../../api/steamAuth';
import type { InstanceDetail } from '../../../../api/instances';
import { copyWithNotice } from '../../../../lib/clipboard';
import { formatBytes, messageOf } from '../../../../lib/format';
import { NODE_UNRESPONSIVE_TEXT, steamOperationProgressView } from '../../../../lib/tasks';
import {
  BRANCH_SWITCH_VALIDATE_NOTICE,
  branchSwitchTriggersValidate,
  buildMaintenanceInput,
  catalogSupportsDeleteAppManifest,
  createRequestId,
  deleteAppManifestActionSupported,
  directoryOwnerText,
  formatSteamBranchOption,
  instanceMarketTag,
  instanceBranchQuery,
  isOperationNodeUnresponsive,
  isUncertainSubmitStatus,
  maintenanceActionMeta,
  maintenanceBlockers,
  maintenanceConfirmError,
  maintenanceExplicitNativeRuntime,
  maintenanceFingerprint,
  operationActionLabel,
  operationPhaseMeta,
  operationProgressIndeterminate,
  operationTaskNote,
  steamBranchDisplayLabel,
  steamBranchFallbackNotice,
  validateSteamBranch,
} from '../../../deployments/model';
import styles from '../detail.module.css';

interface GameDeploymentDialogProps {
  visible: boolean;
  instance: InstanceDetail;
  /** 已核实的节点系统；仅用于识别 Linux PTY 实例的分支查询方式 */
  nodeOs?: string;
  onClose: () => void;
  /** 操作进入终态或回执不明时刷新详情，用节点事实覆盖页面缓存 */
  onRefresh: () => void;
}

const ACTIONS: SteamMaintenanceAction[] = ['update', 'validate', 'reinstall'];

type DeleteAppManifestCapabilityStatus = 'checking' | 'supported' | 'unsupported' | 'error';

interface FrozenSubmission {
  instanceId: string;
  nodeId: string;
  payload: SteamMaintenanceInput;
}

/**
 * 实例的 Steam 更新 / 校验 / 重装入库。
 * 要求实例绑定可直接维护的 Steam 部署（不是仅有展示用的市场标识）且确实已停止；
 * 重装必须显式勾选确认后才能提交。
 * 同一 requestId 只对应同一输入，输入变化才换新请求号；回执不明时保留请求号供人工核对，
 * 重发需手动操作、不把 202 当成完成。
 */
export function GameDeploymentDialog({
  visible,
  instance,
  nodeOs,
  onClose,
  onRefresh,
}: GameDeploymentDialogProps) {
  const [action, setAction] = useState<SteamMaintenanceAction>('update');
  const [confirmed, setConfirmed] = useState(false);
  const [deleteAppManifest, setDeleteAppManifest] = useState(false);
  const [deleteAppManifestCapability, setDeleteAppManifestCapability] = useState<{
    scope: string;
    status: DeleteAppManifestCapabilityStatus;
  } | null>(null);
  const [accounts, setAccounts] = useState<SteamAccount[]>([]);
  const [accountsError, setAccountsError] = useState<string | null>(null);
  const [accountOverride, setAccountOverride] = useState('');
  const [supportsBetaBranch, setSupportsBetaBranch] = useState(false);
  const [branchUnavailableReason, setBranchUnavailableReason] = useState('');
  const [supportsBranchLookup, setSupportsBranchLookup] = useState(false);
  const [selectedBranch, setSelectedBranch] = useState('');
  const [branchMode, setBranchMode] = useState<'select' | 'manual'>('select');
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [branchesResponse, setBranchesResponse] = useState<SteamBranchesResponse | null>(null);
  const [branchesError, setBranchesError] = useState<string | null>(null);
  const [operation, setOperation] = useState<SteamOperation | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [pollError, setPollError] = useState<string | null>(null);
  const [copyNote, setCopyNote] = useState('');
  const requestRef = useRef<{ id: string; fingerprint: string } | null>(null);
  /** 回执不明时冻结本次原始载荷与所属实例/节点；删除清单路径只读核对，不重新提交 */
  const frozenSubmissionRef = useRef<FrozenSubmission | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const successNotifiedRef = useRef('');
  const branchReqSeqRef = useRef(0);
  const branchAbortRef = useRef<AbortController | null>(null);
  const branchDirtyRef = useRef(false);

  const marketTag = instanceMarketTag(instance);
  // 公开分支查询按实例已登记的真实 AppID（不带市场键）：清单更新或本地清单变化后，
  // marketGameId 对应的 AppID 可能不再是这个实例安装的那款；旧后端没有 steamAppId 时才回退。
  const branchAppId = (instance.steamAppId ?? '').trim();
  const branchMarketId = (instance.marketGameId ?? '').trim();
  const branchQueryReady = branchAppId !== '' || branchMarketId !== '';
  // 仅公开分支查询按已核实的 Linux PTY 显式传 runtime；维护提交本体不传，由后端按原提供方推导
  const branchRuntime = maintenanceExplicitNativeRuntime(instance.mode, nodeOs);
  const blockers = maintenanceBlockers({
    status: instance.status,
    state: instance.state,
    marketGameId: instance.marketGameId,
    steamMaintenanceAvailable: instance.steamMaintenanceAvailable,
  });
  const meta = maintenanceActionMeta(action);
  const phaseMeta = operationPhaseMeta(operation?.phase);
  const { percent, message: progressCopy } = steamOperationProgressView(operation?.progress, formatBytes);
  const nodeUnresponsive = isOperationNodeUnresponsive(operation ?? undefined);
  const progressIndeterminate = operationProgressIndeterminate(operation ?? undefined, percent);
  const operationId = operation?.operationId ?? '';
  const targetRef = useRef('');
  const targetKey = `${instance.id}\n${instance.nodeId}`;
  const formLocked = submitting || uncertain;
  const deleteAppManifestScope = `${instance.id}\n${instance.nodeId}\n${branchRuntime ?? ''}`;
  const deleteAppManifestStatus =
    deleteAppManifestCapability?.scope === deleteAppManifestScope
      ? deleteAppManifestCapability.status
      : 'checking';
  const manifestSupported = deleteAppManifestStatus === 'supported';
  const frozenSubmission = frozenSubmissionRef.current;
  const deleteManifestLookupOnly =
    uncertain &&
    frozenSubmission !== null &&
    frozenSubmission.instanceId === instance.id &&
    frozenSubmission.nodeId === instance.nodeId &&
    frozenSubmission.payload.deleteAppManifest === true;
  const deleteAppManifestChecked = deleteAppManifest && (manifestSupported || deleteManifestLookupOnly);

  useEffect(() => {
    if (!visible) {
      return;
    }
    // 同一实例与绑定节点重开：保留原操作继续查询，避免在节点任务未结束时再起一次
    if (targetRef.current === targetKey) {
      setCopyNote('');
      return;
    }
    targetRef.current = targetKey;
    setAction('update');
    setConfirmed(false);
    setDeleteAppManifest(false);
    setDeleteAppManifestCapability(null);
    setOperation(null);
    setFailure(null);
    setUncertain(false);
    setPollError(null);
    setCopyNote('');
    setAccountOverride('');
    setSelectedBranch('');
    setBranchMode('select');
    setBranchesResponse(null);
    setBranchesError(null);
    setBranchesLoading(false);
    branchDirtyRef.current = false;
    requestRef.current = null;
    frozenSubmissionRef.current = null;
    successNotifiedRef.current = '';
  }, [visible, targetKey]);

  // 同一预检请求同时检测节点分支与删除清单能力；旧节点或读取失败不阻塞既有维护流程
  useEffect(() => {
    setBranchUnavailableReason('');
    if (!visible) {
      setSupportsBetaBranch(false);
      setSupportsBranchLookup(false);
      setDeleteAppManifestCapability(null);
      return;
    }
    const scope = `${instance.id}\n${instance.nodeId}\n${branchRuntime ?? ''}`;
    setDeleteAppManifestCapability({ scope, status: 'checking' });
    if (!branchQueryReady) {
      setSupportsBetaBranch(false);
      setSupportsBranchLookup(false);
    }
    let cancelled = false;
    gameDeploymentsApi
      .catalog(instance.nodeId, branchRuntime === undefined ? {} : { runtime: branchRuntime })
      .then((catalog) => {
        if (cancelled) {
          return;
        }
        // 只采用当前实例绑定节点的回执，迟到的其它节点能力一律丢弃
        if (catalog.nodeId !== instance.nodeId) {
          setSupportsBetaBranch(false);
          setSupportsBranchLookup(false);
          setDeleteAppManifestCapability({ scope, status: 'error' });
          return;
        }
        const canBranch = branchQueryReady && catalog.supportsBetaBranch === true;
        const canLookup = canBranch && catalog.supportsBranchLookup === true;
        setSupportsBetaBranch(canBranch);
        setBranchUnavailableReason((catalog.branchUnavailableReason ?? '').trim());
        setSupportsBranchLookup(canLookup);
        if (branchQueryReady && !canLookup) {
          setBranchMode('manual');
        }
        setDeleteAppManifestCapability({
          scope,
          status: catalogSupportsDeleteAppManifest(catalog) ? 'supported' : 'unsupported',
        });
      })
      .catch(() => {
        if (!cancelled) {
          setSupportsBetaBranch(false);
          setSupportsBranchLookup(false);
          setDeleteAppManifestCapability({ scope, status: 'error' });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [visible, instance.id, instance.nodeId, branchQueryReady, branchRuntime]);

  // 未确认支持或预检失败时不保留勾选；仅当前实例/节点的删除清单待核查请求保留锁定显示
  useEffect(() => {
    if (!submitting && !deleteManifestLookupOnly && !manifestSupported) {
      setDeleteAppManifest(false);
    }
  }, [manifestSupported, submitting, deleteManifestLookupOnly]);

  const loadBranches = useCallback(
    (refresh: boolean) => {
      branchAbortRef.current?.abort();
      const query = instanceBranchQuery({ steamAppId: branchAppId, marketGameId: branchMarketId });
      if (!visible || !supportsBranchLookup || query === undefined) {
        setBranchesLoading(false);
        return;
      }
      const controller = new AbortController();
      branchAbortRef.current = controller;
      const seq = branchReqSeqRef.current + 1;
      branchReqSeqRef.current = seq;
      setBranchesLoading(true);
      setBranchesError(null);
      getSteamBranches(
        instance.nodeId,
        {
          ...query,
          refresh,
          ...(branchRuntime === undefined ? {} : { runtime: branchRuntime }),
        },
        controller.signal,
      )
        .then((response) => {
          if (!visibleRef.current || branchReqSeqRef.current !== seq || controller.signal.aborted) {
            return;
          }
          setBranchesResponse(response);
          setBranchesError(null);
          const list = response.branches ?? [];
          if (response.supported && response.available && list.length > 0) {
            setBranchMode((current) => (branchDirtyRef.current ? current : 'select'));
          } else {
            setBranchMode('manual');
          }
        })
        .catch((error: unknown) => {
          if (!visibleRef.current || branchReqSeqRef.current !== seq || controller.signal.aborted) {
            return;
          }
          setBranchesError(messageOf(error));
          setBranchMode('manual');
        })
        .finally(() => {
          if (branchReqSeqRef.current === seq) {
            setBranchesLoading(false);
          }
        });
    },
    [visible, supportsBranchLookup, instance.nodeId, branchAppId, branchMarketId, branchRuntime],
  );

  useEffect(() => {
    if (!visible || !supportsBranchLookup) {
      branchAbortRef.current?.abort();
      setBranchesLoading(false);
      return;
    }
    loadBranches(false);
    return () => {
      branchAbortRef.current?.abort();
    };
  }, [visible, supportsBranchLookup, loadBranches]);

  // 节点账号只用于本次操作的可选覆盖；读取失败不影响按实例原绑定提交
  useEffect(() => {
    if (!visible) {
      return;
    }
    let cancelled = false;
    setAccountsError(null);
    steamAuthApi
      .list(instance.nodeId)
      .then((data) => {
        if (!cancelled) {
          setAccounts(data.accounts ?? []);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setAccounts([]);
          setAccountsError(messageOf(error));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [visible, instance.nodeId]);

  // 原操作轮询：只读查询；终态或需人工核查时停止；页面隐藏时暂停，不重发任务
  useEffect(() => {
    if (!visible || operationId === '') {
      return;
    }
    if (phaseMeta.stopPolling) {
      return;
    }
    let cancelled = false;
    let timer = 0;
    const tick = async () => {
      if (cancelled) {
        return;
      }
      if (document.visibilityState === 'hidden') {
        timer = window.setTimeout(tick, 2_000);
        return;
      }
      try {
        const next = await gameDeploymentsApi.operation(operationId);
        if (cancelled) {
          return;
        }
        setOperation(next);
        setPollError(null);
        if (!operationPhaseMeta(next.phase).stopPolling) {
          timer = window.setTimeout(tick, 1_500);
        }
      } catch (error: unknown) {
        if (cancelled) {
          return;
        }
        setPollError(messageOf(error));
        timer = window.setTimeout(tick, 4_000);
      }
    };
    timer = window.setTimeout(tick, 1_200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // phaseMeta.stopPolling 由 operation.phase 决定；这里只随操作编号与阶段变化重建
  }, [visible, operationId, phaseMeta.stopPolling]);

  useEffect(() => {
    if (!phaseMeta.success || operationId === '' || successNotifiedRef.current === operationId) {
      return;
    }
    successNotifiedRef.current = operationId;
    onRefresh();
  }, [phaseMeta.success, operationId, onRefresh]);

  const copyOperationId = useCallback(async () => {
    if (operationId === '') {
      return;
    }
    setCopyNote(await copyWithNotice(operationId, '操作编号', null));
  }, [operationId]);

  /** 删除清单的未知回执只按原请求号只读核对；无回执或失败保持待核查，绝不重新提交或换号 */
  const lookupOriginalOperation = async () => {
    if (!deleteManifestLookupOnly || submitting) {
      return;
    }
    const frozen = frozenSubmissionRef.current;
    const requestId = requestRef.current?.id ?? '';
    if (
      frozen === null ||
      requestId === '' ||
      frozen.instanceId !== instance.id ||
      frozen.nodeId !== instance.nodeId ||
      frozen.payload.requestId !== requestId
    ) {
      setFailure('原请求号不可用，无法核对原操作；请刷新实例详情与「异步任务」核对，不会重新提交。');
      return;
    }
    setSubmitting(true);
    setFailure(null);
    try {
      const next = await gameDeploymentsApi.operation(requestId);
      if (!visibleRef.current) {
        return;
      }
      const actionMatches =
        next.action === frozen.payload.action ||
        (frozen.payload.action === 'update' && next.action === 'validate');
      if (
        next.operationId !== requestId ||
        !actionMatches ||
        next.nodeId !== instance.nodeId
      ) {
        setFailure(
          `核对原操作失败：返回的回执与原请求不一致。未重新提交，请求号 ${requestId} 保持不变；请刷新实例详情与「异步任务」核对。`,
        );
        return;
      }
      frozenSubmissionRef.current = null;
      setUncertain(false);
      setPollError(null);
      setCopyNote('');
      setOperation(next);
    } catch (error: unknown) {
      if (!visibleRef.current) {
        return;
      }
      const notFound = error instanceof ApiError && error.status === 404;
      setFailure(
        notFound
          ? `尚未查到原请求的回执：${messageOf(error)}。操作可能尚未入库或已经受理；未重新提交，请求号 ${requestId} 保持不变。请稍后再次「核对原操作」或刷新「异步任务」。`
          : `核对原操作失败：${messageOf(error)}。未重新提交，请求号 ${requestId} 保持不变；请稍后再次核对或刷新「异步任务」。`,
      );
    } finally {
      setSubmitting(false);
    }
  };

  const submit = async () => {
    if (submitting || (operation !== null && !phaseMeta.stopPolling)) {
      return;
    }
    if (deleteManifestLookupOnly) {
      return;
    }
    let payload: SteamMaintenanceInput;
    if (uncertain) {
      const frozen = frozenSubmissionRef.current;
      if (
        frozen === null ||
        frozen.instanceId !== instance.id ||
        frozen.nodeId !== instance.nodeId ||
        requestRef.current === null
      ) {
        setFailure('原提交内容不可用，无法按原请求核对重试；请刷新实例详情与「异步任务」核对状态。');
        return;
      }
      // 未知回执只允许按原请求号、原载荷人工重试；不因节点能力重读或界面锁定而改写原提交
      payload = frozen.payload;
    } else {
      const confirmError = maintenanceConfirmError(action, confirmed);
      if (confirmError !== undefined) {
        setFailure(confirmError);
        return;
      }
      const branchError = supportsBetaBranch ? validateSteamBranch(selectedBranch) : undefined;
      if (branchError !== undefined) {
        setFailure(branchError);
        return;
      }
      const draft = buildMaintenanceInput({
        requestId: '',
        action,
        confirmReinstall: action === 'reinstall',
        steamAccountId: accountOverride,
        branch: supportsBetaBranch ? selectedBranch.trim() : '',
        deleteAppManifest,
        supportsDeleteAppManifest: manifestSupported,
      });
      const fingerprint = maintenanceFingerprint(draft);
      if (requestRef.current === null || requestRef.current.fingerprint !== fingerprint) {
        requestRef.current = { id: createRequestId(), fingerprint };
      }
      payload = { ...draft, requestId: requestRef.current.id };
    }

    setSubmitting(true);
    setFailure(null);
    setUncertain(false);
    setPollError(null);
    setCopyNote('');
    try {
      const accepted = await gameDeploymentsApi.instanceAction(instance.id, payload);
      if (!visibleRef.current) {
        return;
      }
      frozenSubmissionRef.current = null;
      setOperation(accepted);
    } catch (error: unknown) {
      if (!visibleRef.current) {
        return;
      }
      if (error instanceof ApiError && isUncertainSubmitStatus(error.status)) {
        frozenSubmissionRef.current = { instanceId: instance.id, nodeId: instance.nodeId, payload };
        setUncertain(true);
        onRefresh();
      } else {
        frozenSubmissionRef.current = null;
        setFailure(`提交${meta.label}失败：${messageOf(error)}`);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const busy = submitting || (operation !== null && !phaseMeta.stopPolling);
  const currentBranchLabel = steamBranchDisplayLabel(instance.steamBranch);
  const branchIssue = supportsBetaBranch ? validateSteamBranch(selectedBranch) : undefined;
  const branchList =
    branchesResponse?.supported === true && branchesResponse.available === true
      ? (branchesResponse.branches ?? [])
      : [];
  const hasBranchSelect = supportsBranchLookup && branchList.length > 0;
  const maintenanceBranchOptions = [
    { value: '', label: `保持当前分支（${currentBranchLabel}）` },
    ...branchList.map((item) => {
      const formatted = formatSteamBranchOption(item);
      return { value: formatted.value, label: formatted.label };
    }),
  ];
  const branchFallbackText = supportsBetaBranch
    ? !supportsBranchLookup
      ? '当前节点暂不支持自动获取公开分支列表，可留空保持当前分支或手动输入目标分支名称。'
      : steamBranchFallbackNotice(branchesResponse ?? undefined, branchesError)
    : undefined;
  const willAutoValidate =
    supportsBetaBranch && branchSwitchTriggersValidate(action, instance.steamBranch, selectedBranch);
  const primaryActionDisabled = deleteManifestLookupOnly
    ? submitting
    : busy || blockers.length > 0 || branchIssue !== undefined;

  return (
    <Modal
      visible={visible}
      title="更新、校验或重装游戏"
      width={640}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      bodyStyle={{ maxHeight: 'calc(100vh - 260px)', overflowY: 'auto', overscrollBehavior: 'contain' }}
      maskClosable={false}
      closable={!busy}
      closeOnEsc={!busy}
      onCancel={() => {
        if (!busy) {
          onClose();
        }
      }}
      footer={
        <div className={styles.dialogFooter}>
          <span className={styles.dialogNote}>
            操作由节点异步执行；关闭页面后继续运行。完成后实例保持停止。
          </span>
          <Button onClick={onClose} disabled={busy}>
            关闭
          </Button>
          <Button
            type={meta.danger ? 'danger' : 'primary'}
            theme="solid"
            loading={submitting}
            disabled={primaryActionDisabled}
            onClick={() => void (deleteManifestLookupOnly ? lookupOriginalOperation() : submit())}
          >
            {deleteManifestLookupOnly ? '核对原操作' : meta.label}
          </Button>
        </div>
      }
    >
      <dl className={styles.dialogFacts}>
        <div>
          <dt>实例</dt>
          <dd>
            {instance.name}
            <span className={styles.mono}> · {instance.id}</span>
          </dd>
        </div>
        <div>
          <dt>节点</dt>
          <dd>{instance.nodeName ?? instance.nodeId}</dd>
        </div>
        <div>
          <dt>市场游戏</dt>
          <dd>
            {marketTag === undefined ? (
              '未绑定市场游戏'
            ) : (
              <>
                {marketTag.label}
                <span className={styles.mono}> · {marketTag.id}</span>
              </>
            )}
          </dd>
        </div>
        <div>
          <dt>部署目录（宿主）</dt>
          <dd className={styles.mono}>
            {(instance.workDir ?? '').trim() === '' ? '未读取' : instance.workDir}
          </dd>
        </div>
        <div>
          <dt>当前分支</dt>
          <dd className={styles.mono}>{currentBranchLabel}</dd>
        </div>
      </dl>

      {blockers.length > 0 ? (
        <InlineNotice
          type="warning"
          title="当前不能提交 Steam 维护操作"
          description={
            <div className={styles.infoList}>
              {blockers.map((text) => (
                <p key={text}>{text}</p>
              ))}
            </div>
          }
        />
      ) : null}

      {uncertain ? (
        <InlineNotice
          type="danger"
          title="提交回执未确认"
          description={
            deleteManifestLookupOnly ? (
              <div>
                网络中断或后端未确认，操作可能已经受理。删除 Steam 游戏文件清单不会自动重试或重新提交；请求号{' '}
                <span className={styles.mono}>{requestRef.current?.id ?? '未生成'}</span>{' '}
                与原提交内容保持锁定。请点击「核对原操作」或刷新实例详情与「异步任务」核对实际状态；未查到回执时仍保持待核查，不会换号重发。
              </div>
            ) : (
              <div>
                网络中断或后端未确认，操作可能已经受理。面板没有自动重发；请求号{' '}
                <span className={styles.mono}>{requestRef.current?.id ?? '未生成'}</span>{' '}
                与原提交内容已锁定并继续沿用。请刷新实例详情与「异步任务」核对实际状态，再决定是否用同一请求号重试。
              </div>
            )
          }
        />
      ) : null}

      {operation === null ? (
        <>
          <div className={styles.field}>
            <span className={styles.fieldLabel}>选择操作</span>
            <RadioGroup
              type="card"
              direction="vertical"
              value={action}
              aria-label="选择 Steam 维护操作"
              disabled={formLocked}
              onChange={(event) => {
                const value = String(event.target.value ?? '');
                if (value === 'update' || value === 'validate' || value === 'reinstall') {
                  setAction(value);
                  setConfirmed(false);
                  setDeleteAppManifest(false);
                  setFailure(null);
                }
              }}
            >
              {ACTIONS.map((item) => {
                const itemMeta = maintenanceActionMeta(item);
                return (
                  <Radio key={item} value={item} style={{ width: '100%' }}>
                    <span className={styles.accountRow}>
                      <strong>{itemMeta.label}</strong>
                      <Typography.Text type="tertiary" size="small" className={styles.wrapAny}>
                        {itemMeta.description}
                      </Typography.Text>
                    </span>
                  </Radio>
                );
              })}
            </RadioGroup>
          </div>

          {deleteAppManifestActionSupported(action) ? (
            <div className={styles.field}>
              <Checkbox
                checked={deleteAppManifestChecked}
                disabled={formLocked || !manifestSupported}
                aria-describedby="steam-maintenance-delete-manifest-hint"
                onChange={(event) => {
                  if (formLocked || !manifestSupported) {
                    return;
                  }
                  setDeleteAppManifest(Boolean(event.target.checked));
                  setFailure(null);
                }}
              >
                删除 Steam 游戏文件清单
              </Checkbox>
              <p id="steam-maintenance-delete-manifest-hint" className={styles.fieldHint} role="status">
                {deleteManifestLookupOnly
                  ? '回执未确认，本选项已随原请求锁定；不会重新提交。'
                  : uncertain
                    ? '回执未确认，本选项已随原请求锁定。'
                  : deleteAppManifestStatus === 'supported'
                    ? '只移出当前游戏的旧 Steam 安装清单，并在原目录保留备份；不会删除游戏文件、存档或配置。Steam 可能因此重新校验或下载较多文件。'
                    : deleteAppManifestStatus === 'checking'
                      ? '正在核对当前节点是否支持此选项；普通更新和校验不受影响。'
                      : deleteAppManifestStatus === 'unsupported'
                        ? '当前节点不支持此选项，请升级节点后重试；不勾选仍可正常更新或校验。'
                        : '未能确认当前节点是否支持此选项，请稍后重新打开弹窗或升级节点；不勾选仍可正常更新或校验。'}
              </p>
            </div>
          ) : null}

          {supportsBetaBranch ? (
            <div className={styles.field}>
              <div className={styles.branchHead}>
                <div className={styles.branchHeadMeta}>
                  <label className={styles.fieldLabel} htmlFor="steam-maintenance-branch">
                    目标 Steam 分支（可选）
                  </label>
                  {branchesLoading ? (
                    <Tag size="small" type="light" color="blue">
                      正在获取公开分支
                    </Tag>
                  ) : hasBranchSelect ? (
                    <Tag size="small" type="light" color={branchesResponse?.cached ? 'grey' : 'green'}>
                      {branchesResponse?.cached
                        ? `已加载 ${branchList.length} 个分支（缓存）`
                        : `已加载 ${branchList.length} 个分支`}
                    </Tag>
                  ) : null}
                </div>
                {supportsBranchLookup ? (
                  <Button
                    size="small"
                    icon={<IconRefresh />}
                    loading={branchesLoading}
                    disabled={formLocked || branchesLoading}
                    onClick={() => loadBranches(true)}
                  >
                    刷新分支
                  </Button>
                ) : null}
              </div>

              {hasBranchSelect ? (
                <RadioGroup
                  type="button"
                  buttonSize="small"
                  value={branchMode}
                  aria-label="选择维护目标分支输入方式"
                  disabled={formLocked}
                  onChange={(event) => {
                    const next = String(event.target.value) === 'manual' ? 'manual' : 'select';
                    branchDirtyRef.current = true;
                    setBranchMode(next);
                    if (
                      next === 'select' &&
                      selectedBranch.trim() !== '' &&
                      !branchList.some((item) => item.name === selectedBranch.trim())
                    ) {
                      setSelectedBranch('');
                    }
                    setFailure(null);
                  }}
                >
                  <Radio value="select">公开分支列表</Radio>
                  <Radio value="manual">手动输入其他分支</Radio>
                </RadioGroup>
              ) : null}

              {hasBranchSelect && branchMode === 'select' ? (
                <Select
                  id="steam-maintenance-branch"
                  value={selectedBranch}
                  disabled={formLocked}
                  filter
                  style={{ width: '100%' }}
                  optionList={maintenanceBranchOptions}
                  onChange={(value) => {
                    setSelectedBranch(value === undefined ? '' : String(value));
                    setFailure(null);
                  }}
                />
              ) : (
                <Input
                  id="steam-maintenance-branch"
                  value={selectedBranch}
                  disabled={formLocked}
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={64}
                  className={styles.mono}
                  placeholder={`留空保持当前（${currentBranchLabel}）；输入 public 切回默认分支`}
                  validateStatus={branchIssue === undefined ? 'default' : 'error'}
                  aria-invalid={branchIssue !== undefined}
                  onChange={(value: string) => {
                    branchDirtyRef.current = true;
                    setBranchMode('manual');
                    setSelectedBranch(value);
                    setFailure(null);
                  }}
                />
              )}

              {branchIssue === undefined ? null : (
                <p className={styles.fieldError} role="alert">
                  {branchIssue}
                </p>
              )}

              {willAutoValidate ? (
                <InlineNotice
                  type="info"
                  title="将自动执行文件校验"
                  description={BRANCH_SWITCH_VALIDATE_NOTICE}
                />
              ) : null}

              {branchesLoading && !hasBranchSelect ? (
                <p className={styles.fieldHint}>
                  正在向节点查询公开分支列表；等待期间仍可留空保持当前分支或手动输入目标分支。
                </p>
              ) : null}

              {branchFallbackText === undefined || branchesLoading ? null : (
                <InlineNotice type="info" description={branchFallbackText} />
              )}

              <p className={styles.fieldHint}>
                留空将沿用实例当前分支（<span className={styles.mono}>{currentBranchLabel}</span>）；选择 <span className={styles.mono}>public</span> 可显式切回主线分支。
              </p>
            </div>
          ) : branchUnavailableReason !== '' ? (
            <InlineNotice type="info" title="Steam 分支切换暂不可用" description={branchUnavailableReason} />
          ) : null}

          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor="steam-maintenance-account">
              Steam 账号（可选）
            </label>
            <Select
              id="steam-maintenance-account"
              value={accountOverride}
              disabled={formLocked}
              showClear
              placeholder={
                (instance.steamAccountId ?? '').trim() === ''
                  ? '按原部署登录方式（未绑定节点账号）'
                  : `使用实例绑定账号 ${instance.steamAccountId}`
              }
              style={{ width: '100%' }}
              optionList={accounts.map((account) => ({
                value: account.accountId,
                label: `${account.loginName} · ${account.accountId}`,
              }))}
              onChange={(value) => setAccountOverride(value === undefined ? '' : String(value))}
            />
            <p className={styles.fieldHint}>
              默认沿用该实例部署时绑定的账号；切换节点当前账号不会改写实例归属。这里选择其它账号并成功后，会更新该实例的账号绑定。
              {accountsError === null ? null : `读取节点账号失败：${accountsError}；仍按原绑定提交。`}
            </p>
          </div>

          {action === 'reinstall' ? (
            <div className={styles.confirmGate}>
              <InlineNotice
                type="danger"
                title="重装会清空部署目录"
                description={
                  <div>
                    将删除 <span className={styles.mono}>{directoryOwnerText(instance.name, instance.workDir ?? '')}</span>{' '}
                    的全部内容（含存档、配置和日志），再重新下载。节点、游戏与实例 ID 会保留，实例保持停止。
                  </div>
                }
              />
              <Checkbox
                checked={confirmed}
                disabled={formLocked}
                onChange={(event) => setConfirmed(Boolean(event.target.checked))}
              >
                我已核对节点、游戏、实例和部署目录，确认清空该目录并重装
              </Checkbox>
            </div>
          ) : null}

          {failure === null ? null : <InlineNotice type="danger" description={failure} />}
        </>
      ) : (
        <div className={styles.operationBox} aria-live="polite">
          <div className={styles.operationHeadRow}>
            <Tag size="small" type="light" color={phaseMeta.tone}>
              {phaseMeta.label}
            </Tag>
            <span className={styles.operationText}>
              {operationActionLabel(operation.action)} · 操作编号{' '}
              <span className={styles.mono}>{operation.operationId}</span>
            </span>
            <Button
              theme="borderless"
              size="small"
              icon={<IconCopy />}
              aria-label="复制操作编号"
              onClick={() => void copyOperationId()}
            />
          </div>

          {progressIndeterminate ? (
            <Progress
              indeterminate
              size="small"
              aria-label={
                nodeUnresponsive
                  ? 'Steam 操作节点无响应，暂时无法取得最新进度'
                  : 'Steam 操作进行中'
              }
            />
          ) : percent === undefined ? null : (
            <Progress percent={percent} showInfo size="small" aria-label="Steam 操作进度" />
          )}
          <p className={styles.fieldHint}>
            {nodeUnresponsive ? (
              <>
                <Typography.Text type="warning" size="small">
                  {NODE_UNRESPONSIVE_TEXT}
                </Typography.Text>
                <br />
              </>
            ) : null}
            {progressCopy === ''
              ? '节点尚未给出可解析的下载/校验字节；这里不显示估算百分比。'
              : nodeUnresponsive
                ? `最后已知：${progressCopy}`
                : progressCopy}
          </p>

          {copyNote === '' ? null : (
            <p className={styles.fieldHint} role="status">
              {copyNote}
            </p>
          )}

          {operation.taskId === undefined || operation.taskId === '' ? null : (
            <p className={styles.fieldHint}>
              节点任务号 <span className={styles.mono}>{operation.taskId}</span>；可在「异步任务」查看关联任务。
            </p>
          )}

          {pollError === null ? null : (
            <InlineNotice
              type="warning"
              description={`读取原操作失败：${pollError}。操作仍在节点上执行；重试需手动操作。`}
            />
          )}

          {phaseMeta.needsReview ? (
            <InlineNotice
              type="warning"
              title="结果需要人工核查"
              description="节点没有给出确定的成功或失败结果。请按操作编号和任务号核对节点实际目录与进程，不要重放操作。"
            />
          ) : null}

          {phaseMeta.failure ? (
            <InlineNotice
              type="danger"
              title={`${operationActionLabel(operation.action)}失败`}
              description={operation.error?.trim() || '节点没有给出失败原因；请按操作编号核对。'}
            />
          ) : null}

          {phaseMeta.success ? (
            <InlineNotice
              type="success"
              title={`${operationActionLabel(operation.action)}已完成`}
              description={
                operation.instanceId === undefined || operation.instanceId === ''
                  ? '实例保持停止；可刷新详情核对已保存配置。'
                  : `实例 ${operation.instanceId} 保持停止；可刷新详情核对已保存配置。`
              }
            />
          ) : null}

          {operationTaskNote(operation) === '' ? null : (
            <p className={styles.fieldHint}>
              <IconInfoCircle aria-hidden="true" /> {operationTaskNote(operation)}
            </p>
          )}

          {phaseMeta.stopPolling ? (
            <div className={styles.dialogFooter}>
              <Button onClick={onRefresh}>刷新实例详情</Button>
              {phaseMeta.failure ? (
                <Button
                  type={meta.danger ? 'danger' : 'primary'}
                  theme="solid"
                  onClick={() => {
                    // 终态失败后再次提交属于新的业务尝试，必须换新请求号
                    requestRef.current = null;
                    frozenSubmissionRef.current = null;
                    setDeleteAppManifest(false);
                    setOperation(null);
                    setFailure(null);
                    setUncertain(false);
                  }}
                >
                  重新选择操作
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
    </Modal>
  );
}
