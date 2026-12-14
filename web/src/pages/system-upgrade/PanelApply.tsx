import { useCallback, useEffect, useState } from 'react';
import { Button, Progress, Skeleton, Tag } from '@douyinfe/semi-ui';
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconCheckCircleStroked,
  IconRefresh,
  IconVersionStroked,
} from '@douyinfe/semi-icons';
import {
  PanelApplyError,
  applyPanelUpgrade,
  type InspectionResult,
  type PanelUpgradeApplication,
} from '../../api/systemUpgrade';
import { StatusDot } from '../../components/StatusDot';
import { useApplicationPolling } from '../../hooks/useApplicationPolling';
import { messageOf } from '../../lib/format';
import {
  applicationStatusMeta,
  clearApplyReconciliation,
  readApplyReconciliationFor,
  storeApplyReconciliation,
  textOr,
  type ApplyFailureOutcome,
  type ApplyReconciliation,
} from '../../lib/systemUpgrade';
import type { UpgradeStepBarStatus } from '../../lib/systemUpgradeFlow';
import { useUpgradeBlockReason } from '../../status/StatusProvider';
import { shortId } from '../../lib/systemUpgradeNode';
import pageStyles from '../page.module.css';
import styles from './upgrade.module.css';

interface PanelConfirmProps {
  mode: 'confirm';
  inspectionId: string;
  result: InspectionResult;
  onStarted: (
    reconciliation: ApplyReconciliation,
    receipt?: PanelUpgradeApplication,
    uncertainMessage?: string,
  ) => void;
  onReset: () => void;
}

interface PanelResultProps {
  mode: 'result';
  inspectionId: string;
  initialApplication?: PanelUpgradeApplication;
  initialUncertainMessage?: string;
  stored?: ApplyReconciliation;
  canBackToConfirm?: boolean;
  onStatusChange?: (status: UpgradeStepBarStatus) => void;
  onBackToConfirm?: () => void;
  onFinish: () => void;
}

export type PanelApplyProps = PanelConfirmProps | PanelResultProps;

function withoutPeriod(text: string): string {
  return text.trim().replace(/[。！？.!?]+$/u, '');
}

/**
 * 面板自升级：
 * - mode="confirm"：在步骤二底部展示确认操作，提交前先保存本机对账记录再发请求。
 * - mode="result"：在步骤三按原编号轮询持久回执，断线或刷新不重发确认。
 */
export function PanelApply(props: PanelApplyProps) {
  if (props.mode === 'confirm') {
    return <PanelConfirmAction {...props} />;
  }
  return <PanelResultView {...props} />;
}

function PanelConfirmAction({ inspectionId, result, onStarted, onReset }: PanelConfirmProps) {
  const applyAvailable = useUpgradeBlockReason() === undefined && result.applyAvailable === true;
  const targetVersion = (result.panel?.version ?? '').trim();
  const archiveSha256 = (result.archiveSha256 ?? '').trim();
  const [submitting, setSubmitting] = useState(false);
  const [rejectedText, setRejectedText] = useState<string | null>(null);

  const submitConfirm = useCallback(async () => {
    if (submitting || !applyAvailable) {
      return;
    }
    setSubmitting(true);
    setRejectedText(null);
    // 先写本地对账记录再发请求：断线或重载后只按原编号核对，不重发确认
    const reconciliation: ApplyReconciliation = {
      inspectionId,
      version: targetVersion,
      archiveSha256,
      startedAt: Date.now(),
    };
    storeApplyReconciliation(reconciliation);
    try {
      const receipt = await applyPanelUpgrade(inspectionId);
      onStarted(reconciliation, receipt);
    } catch (error: unknown) {
      const outcome: ApplyFailureOutcome =
        error instanceof PanelApplyError ? error.outcome : 'uncertain';
      const text = messageOf(error);
      if (outcome === 'rejected') {
        clearApplyReconciliation();
        setRejectedText(text);
      } else {
        onStarted(reconciliation, undefined, text);
      }
    } finally {
      setSubmitting(false);
    }
  }, [applyAvailable, archiveSha256, inspectionId, onStarted, submitting, targetVersion]);

  return (
    <>
      {rejectedText === null ? null : (
        <div className={`${styles.inlineAlert} ${styles.inlineAlertDanger}`} role="alert">
          <IconAlertCircle className={styles.inlineAlertIcon} aria-hidden="true" />
          <div className={styles.inlineAlertBody}>
            <span className={styles.inlineAlertTitle}>确认未受理</span>
            <p className={styles.inlineAlertText}>{rejectedText}</p>
          </div>
        </div>
      )}

      <div className={styles.stepFooter}>
        <Button theme="borderless" disabled={submitting} onClick={onReset}>
          重新上传
        </Button>
        <div className={styles.footerRight}>
          {applyAvailable ? <span className={styles.footerHint}>更新期间面板将短暂重启</span> : null}
          <Button
            type="primary"
            theme="solid"
            icon={<IconVersionStroked />}
            loading={submitting}
            disabled={!applyAvailable || submitting}
            onClick={submitConfirm}
          >
            确认更新
          </Button>
        </div>
      </div>
    </>
  );
}

function PanelResultView({
  inspectionId,
  initialApplication,
  initialUncertainMessage,
  stored,
  canBackToConfirm = false,
  onStatusChange,
  onBackToConfirm,
  onFinish,
}: PanelResultProps) {
  const readOnly = useUpgradeBlockReason() !== undefined;
  const record = stored ?? readApplyReconciliationFor(inspectionId);
  const polling = useApplicationPolling(inspectionId, true);
  const application = polling.data ?? initialApplication;
  const statusMeta = application === undefined ? undefined : applicationStatusMeta(application.status);
  const missing = polling.failureKind === 'missing';

  const stepStatus: UpgradeStepBarStatus = (() => {
    if (missing || polling.failureKind === 'auth' || polling.failureKind === 'forbidden') {
      return 'warning';
    }
    if (application === undefined) {
      return polling.exhausted ? 'error' : 'process';
    }
    switch (application.status) {
      case 'succeeded':
        return 'finish';
      case 'failed':
      case 'recovery_required':
        return 'error';
      case 'rolled_back':
        return 'warning';
      case 'pending':
        return polling.exhausted ? 'warning' : 'process';
      default:
        return 'warning';
    }
  })();

  useEffect(() => {
    onStatusChange?.(stepStatus);
  }, [onStatusChange, stepStatus]);

  const handleFinish = useCallback(() => {
    clearApplyReconciliation();
    onFinish();
  }, [onFinish]);

  const handleAllowReconfirm = useCallback(() => {
    clearApplyReconciliation();
    onBackToConfirm?.();
  }, [onBackToConfirm]);

  const targetVersion = textOr(application?.version ?? record?.version, '—');
  const displayId = application?.id ?? record?.inspectionId ?? inspectionId;
  const pending = application?.status === 'pending';

  return (
    <>
      <div className={styles.resultHeader}>
        <div className={styles.resultTitleBlock}>
          <h2 className={styles.resultTitle}>面板更新</h2>
          <span className={styles.statusInline}>
            <StatusDot tone={statusMeta?.tone ?? 'blue'} pulse={pending || application === undefined} />
            <Tag type="light" color={statusMeta?.tone ?? 'grey'}>
              {missing ? '未找到记录' : statusMeta?.label ?? '读取中'}
            </Tag>
          </span>
        </div>
        <Button
          size="small"
          icon={<IconRefresh />}
          loading={polling.phase === 'loading'}
          onClick={polling.reload}
        >
          刷新
        </Button>
      </div>

      <span className={styles.srOnly} aria-live="polite">
        {statusMeta === undefined ? '' : `面板更新状态：${statusMeta.label}`}
      </span>

      <div className={styles.factRow}>
        <span className={styles.factItem}>
          <span>目标版本</span>
          <span className={`${styles.factValue} ${pageStyles.mono}`}>{targetVersion}</span>
        </span>
        <span className={styles.factItem}>
          <span>编号</span>
          <span className={`${styles.factValue} ${pageStyles.mono}`} title={displayId}>
            {shortId(displayId, 16)}
          </span>
        </span>
      </div>

      {initialUncertainMessage !== undefined && application === undefined && !missing ? (
        <div className={`${styles.inlineAlert} ${styles.inlineAlertWarning}`} role="status">
          <IconAlertTriangle className={styles.inlineAlertIcon} aria-hidden="true" />
          <div className={styles.inlineAlertBody}>
            <span className={styles.inlineAlertTitle}>正在按原编号核对回执</span>
            <p className={styles.inlineAlertText}>{withoutPeriod(initialUncertainMessage)}。</p>
          </div>
        </div>
      ) : null}

      {missing ? (
        <div className={`${styles.inlineAlert} ${styles.inlineAlertWarning}`} role="alert">
          <IconAlertTriangle className={styles.inlineAlertIcon} aria-hidden="true" />
          <div className={styles.inlineAlertBody}>
            <span className={styles.inlineAlertTitle}>未找到该编号的升级回执</span>
            <p className={styles.inlineAlertText}>
              确认可能未送达或不属于当前账号，请核对后决定是否重新操作。
            </p>
          </div>
        </div>
      ) : polling.failureKind === 'auth' ? (
        <div className={`${styles.inlineAlert} ${styles.inlineAlertDanger}`} role="alert">
          <IconAlertCircle className={styles.inlineAlertIcon} aria-hidden="true" />
          <div className={styles.inlineAlertBody}>
            <span className={styles.inlineAlertTitle}>登录状态已失效</span>
            <p className={styles.inlineAlertText}>请重新登录后再刷新核对结果。</p>
          </div>
        </div>
      ) : polling.failureKind === 'forbidden' ? (
        <div className={`${styles.inlineAlert} ${styles.inlineAlertDanger}`} role="alert">
          <IconAlertCircle className={styles.inlineAlertIcon} aria-hidden="true" />
          <div className={styles.inlineAlertBody}>
            <span className={styles.inlineAlertTitle}>无权读取该升级记录</span>
            <p className={styles.inlineAlertText}>请使用发起本次更新的超级管理员账号核对。</p>
          </div>
        </div>
      ) : polling.error !== undefined ? (
        <div
          className={`${styles.inlineAlert} ${pending ? styles.inlineAlertWarning : styles.inlineAlertDanger}`}
          role="status"
        >
          <IconAlertTriangle className={styles.inlineAlertIcon} aria-hidden="true" />
          <div className={styles.inlineAlertBody}>
            <span className={styles.inlineAlertTitle}>
              {polling.exhausted
                ? '已停止自动读取'
                : pending
                  ? '面板正在重启，连接暂时中断'
                  : '读取状态失败'}
            </span>
            <p className={styles.inlineAlertText}>
              {withoutPeriod(polling.error)}（连续失败 {polling.failures} 次）
            </p>
          </div>
        </div>
      ) : null}

      {application === undefined ? (
        missing || polling.error !== undefined ? null : (
          <Skeleton active placeholder={<Skeleton.Paragraph rows={2} />} loading />
        )
      ) : pending ? (
        <div className={styles.progressBlock}>
          <div className={styles.progressMeta}>
            <span>{textOr(application.message, '正在切换并重启面板…')}</span>
          </div>
          <Progress indeterminate aria-label="面板更新中" />
        </div>
      ) : application.status === 'succeeded' ? (
        <div className={`${styles.inlineAlert} ${styles.inlineAlertSuccess}`} role="status">
          <IconCheckCircleStroked className={styles.inlineAlertIcon} aria-hidden="true" />
          <div className={styles.inlineAlertBody}>
            <span className={styles.inlineAlertTitle}>更新成功</span>
            <p className={styles.inlineAlertText}>
              {textOr(application.message, '新版面板已就绪，请刷新页面加载新版本。')}
            </p>
          </div>
        </div>
      ) : (
        <div
          className={`${styles.inlineAlert} ${
            application.status === 'rolled_back' ? styles.inlineAlertWarning : styles.inlineAlertDanger
          }`}
          role="alert"
        >
          <IconAlertCircle className={styles.inlineAlertIcon} aria-hidden="true" />
          <div className={styles.inlineAlertBody}>
            <span className={styles.inlineAlertTitle}>{statusMeta?.label ?? application.status}</span>
            <p className={styles.inlineAlertText}>
              {textOr(application.message, statusMeta?.description ?? '请在本机安装入口核对状态。')}
            </p>
          </div>
        </div>
      )}

      <div className={styles.stepFooter}>
        <div className={styles.actions}>
          {missing && canBackToConfirm && onBackToConfirm !== undefined ? (
            <Button onClick={handleAllowReconfirm}>返回确认</Button>
          ) : null}
          {readOnly ? null : (
            <Button theme="borderless" disabled={pending && !polling.exhausted} onClick={handleFinish}>
              上传新压缩包
            </Button>
          )}
        </div>
        <div className={styles.footerRight}>
          {application?.status === 'succeeded' ? (
            <Button
              type="primary"
              theme="solid"
              icon={<IconVersionStroked />}
              onClick={() => window.location.reload()}
            >
              刷新使用新版本
            </Button>
          ) : null}
        </div>
      </div>
    </>
  );
}
