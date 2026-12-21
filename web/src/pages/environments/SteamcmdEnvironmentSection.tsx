import { useEffect, useRef, useState } from 'react';
import { Button, Tag, Tooltip } from '@douyinfe/semi-ui';
import { IconRefresh } from '@douyinfe/semi-icons';
import {
  environmentsApi,
  type EnvironmentOperation,
  type NodeEnvironments,
} from '../../api/environments';
import { InlineNotice } from '../../components/InlineNotice';
import { createRequestId } from '../instances/model';
import {
  blockingSteamcmdOperation,
  retainedEnvironmentRequestCleared,
  retainedEnvironmentOperation,
  reuseRequestId,
  steamcmdInstallGate,
  steamcmdReceiptNotice,
  steamcmdRequestKey,
  steamcmdStatusMeta,
  submitFailureMeta,
  type PendingRequest,
} from './model';
import pageStyles from '../page.module.css';
import styles from './environments.module.css';

type NoticeTone = 'success' | 'warning' | 'danger' | 'info';

interface SteamcmdEnvironmentSectionProps {
  nodeId: string;
  env: NodeEnvironments;
  /** 环境快照成功读取序号；用于确认重读发生在本次提交之后 */
  snapshotSeq: number;
  /** 目标节点不可提交（未确定、撤销、离线、维护下线或快照读取失败） */
  blocked: boolean;
  onNotice: (tone: NoticeTone, text: string) => void;
  onSubmitted: (operation: EnvironmentOperation) => void;
  onReload: () => void;
}

/**
 * Windows x86_64 的受管 SteamCMD：状态与安装资格由节点回报，页面只提交请求号。
 * 只有节点明确报告 missing 且动作 enabled 时才显示安装；旧插件缺省、unavailable、
 * 未知状态、临时读取失败与在途操作都不能当作缺失重发。
 * 受理只代表进入节点任务；结果沿用环境快照、原操作编号与页面轮询核对。
 */
export function SteamcmdEnvironmentSection({
  nodeId,
  env,
  snapshotSeq,
  blocked,
  onNotice,
  onSubmitted,
  onReload,
}: SteamcmdEnvironmentSectionProps) {
  const steamcmd = env.steamcmd;
  const status = steamcmdStatusMeta(steamcmd);
  const state = typeof steamcmd?.state === 'string' ? steamcmd.state.trim() : '';
  const directory = (steamcmd?.directory ?? '').trim();
  const nodeReason = (steamcmd?.reason ?? '').trim();
  const showInstall = state === 'missing';
  const [submitting, setSubmitting] = useState(false);
  const [pending, setPending] = useState<
    PendingRequest & { operationId?: string; baseSeq: number }
  >();
  /** 工作区在提交期间被重建（换节点/换模式）时，迟到的回执不得写进新工作区 */
  const mounted = useRef(true);
  const snapshotSeqRef = useRef(snapshotSeq);
  snapshotSeqRef.current = snapshotSeq;

  useEffect(() => {
    // StrictMode 会重放 effect：重布置时复位为 true，否则开发环境会把迟到回执全部丢弃
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // 按原操作编号核对：回执丢失时 requestId 即服务端操作编号；确认过原编号后，
  // 必须由提交之后完成的当前节点可信快照确认它已结束或不再占用，才释放请求号。
  useEffect(() => {
    if (pending === undefined) {
      return;
    }
    if (
      retainedEnvironmentRequestCleared({
        pending,
        operations: env.operations,
        snapshotReady: snapshotSeq > pending.baseSeq,
      })
    ) {
      setPending(undefined);
      return;
    }
    const observed = retainedEnvironmentOperation(pending, env.operations);
    if (observed !== undefined && pending.operationId !== observed.operationId) {
      setPending((current) =>
        current === undefined ? current : { ...current, operationId: observed.operationId },
      );
    }
  }, [env.operations, pending, snapshotSeq]);

  const blockingOperation = blockingSteamcmdOperation(env.operations);
  const gate = steamcmdInstallGate({
    ...(steamcmd === undefined ? {} : { steamcmd }),
    submitting,
    blocked,
    ...(blockingOperation === undefined ? {} : { blockingOperation }),
  });
  const actionHint = gate.allowed
    ? '由目标节点下载、校验并发布到受管目录；不改系统 PATH、服务、手工配置或已有游戏。'
    : (gate.reason ?? '当前不能安装 SteamCMD。');

  const submit = async () => {
    if (!gate.allowed) {
      return;
    }
    const key = steamcmdRequestKey(nodeId);
    const next = reuseRequestId(pending, key, createRequestId);
    setPending({ key, requestId: next.requestId, baseSeq: snapshotSeqRef.current });
    setSubmitting(true);
    try {
      const operation = await environmentsApi.installSteamcmd(nodeId, {
        requestId: next.requestId,
      });
      if (!mounted.current) {
        return;
      }
      setPending({
        key,
        requestId: next.requestId,
        operationId: operation.operationId,
        baseSeq: snapshotSeqRef.current,
      });
      onSubmitted(operation);
      // 只读重读一次：作废提交前发出的旧 GET，避免它晚到覆盖受理结果并停掉轮询；不重发 POST
      onReload();
      const receipt = steamcmdReceiptNotice(operation);
      onNotice(receipt.tone, receipt.text);
    } catch (error: unknown) {
      if (!mounted.current) {
        return;
      }
      const failure = submitFailureMeta(error);
      setPending(
        failure.unknown
          ? { key, requestId: next.requestId, baseSeq: snapshotSeqRef.current }
          : undefined,
      );
      onNotice(
        failure.unknown ? 'warning' : 'danger',
        failure.unknown
          ? `提交 SteamCMD 安装的结果未知：${failure.text}。请点「刷新」核对原操作；重试沿用同一请求号，不会重复派发。`
          : `提交 SteamCMD 安装被拒绝：${failure.text}。本次没有安装；修正后重新提交会使用新请求号。`,
      );
      onReload();
    } finally {
      if (mounted.current) {
        setSubmitting(false);
      }
    }
  };

  return (
    <>
      <div className={pageStyles.surfaceHead}>
        <h2 className={pageStyles.surfaceTitle}>SteamCMD 运行环境</h2>
        <div className={pageStyles.actions}>
          <Button
            theme="borderless"
            size="small"
            icon={<IconRefresh aria-hidden="true" />}
            onClick={onReload}
            aria-label="重新读取 SteamCMD 状态"
          >
            重新读取
          </Button>
        </div>
      </div>

      <div className={styles.queryRow}>
        <Tag size="small" type="light" color={status.tone}>
          {status.label}
        </Tag>
        <span className={styles.rowMeta}>{status.hint}</span>
      </div>

      {directory === '' ? null : (
        <p className={styles.rowMeta}>
          SteamCMD 目录（节点回报） <span className={styles.monoId}>{directory}</span>
        </p>
      )}

      {steamcmd === undefined ? (
        <InlineNotice
          type="info"
          title="节点未提供受管 SteamCMD 状态"
          description="可能是旧节点或旧插件。原有 SteamCMD 目录配置、部署检测与持久探测仍按原流程使用；这种情况不视为缺失，本页也不显示安装入口。"
        />
      ) : null}

      {nodeReason === '' ? null : (
        <InlineNotice
          type={state === 'unavailable' ? 'warning' : 'info'}
          title="节点说明"
          description={nodeReason}
        />
      )}

      {showInstall ? (
        <div className={styles.actionRow}>
          <Tooltip content={actionHint} trigger="hover">
            <Button
              theme="solid"
              type="primary"
              loading={submitting}
              disabled={!gate.allowed && !submitting}
              aria-busy={submitting}
              onClick={() => void submit()}
              aria-describedby={`${nodeId}-steamcmd-install-note`}
            >
              安装 SteamCMD
            </Button>
          </Tooltip>
          <p className={styles.actionNote} id={`${nodeId}-steamcmd-install-note`}>
            {actionHint}
          </p>
        </div>
      ) : null}
    </>
  );
}
