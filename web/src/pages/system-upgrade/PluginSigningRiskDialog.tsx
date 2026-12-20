import { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Modal, Spin } from '@douyinfe/semi-ui';
import { IconAlertTriangle } from '@douyinfe/semi-icons';
import type { PluginSigningChallenge } from '../../api/systemUpgrade';
import { InlineNotice } from '../../components/InlineNotice';
import { formatChinaTime } from '../../lib/format';
import {
  pluginSigningCountdown,
  pluginSigningWaitMs,
  type PluginSigningCountdown,
} from '../../lib/pluginSigning';
import pageStyles from '../page.module.css';
import styles from './upgrade.module.css';

export type PluginSigningChallengePhase = 'idle' | 'requesting' | 'ready' | 'error';

interface PluginSigningRiskDialogProps {
  visible: boolean;
  challenge: PluginSigningChallenge | undefined;
  challengePhase: PluginSigningChallengePhase;
  challengeError?: string;
  submitting: boolean;
  submitError?: string;
  onCancel: () => void;
  onRetryChallenge: () => void;
  onConfirm: () => void;
}

function monotonicNow(): number {
  return typeof performance === 'undefined' ? Date.now() : performance.now();
}

/**
 * 未签名插件例外的一次性风险确认。
 * 等待时间来自服务端挑战；页面不自动确认、不乐观写入，取消只尽力撤销挑战。
 */
export function PluginSigningRiskDialog({
  visible,
  challenge,
  challengePhase,
  challengeError,
  submitting,
  submitError,
  onCancel,
  onRetryChallenge,
  onConfirm,
}: PluginSigningRiskDialogProps) {
  const [acknowledged, setAcknowledged] = useState(false);
  const [now, setNow] = useState(monotonicNow);
  const deadlineRef = useRef<number | undefined>(undefined);
  const wasVisibleRef = useRef(false);

  useEffect(() => {
    if (visible && !wasVisibleRef.current) {
      setAcknowledged(false);
      deadlineRef.current = undefined;
      setNow(monotonicNow());
    }
    wasVisibleRef.current = visible;
  }, [visible]);

  useEffect(() => {
    if (!visible || challenge === undefined) {
      deadlineRef.current = undefined;
      return;
    }
    const current = monotonicNow();
    deadlineRef.current = current + pluginSigningWaitMs(challenge.waitMs);
    setNow(current);
  }, [visible, challenge]);

  const countdown: PluginSigningCountdown = pluginSigningCountdown(deadlineRef.current, now);
  const ready = countdown.ready && challenge !== undefined && challengePhase === 'ready';

  useEffect(() => {
    if (!visible || challenge === undefined || ready) {
      return;
    }
    const timer = window.setInterval(() => setNow(monotonicNow()), 250);
    return () => window.clearInterval(timer);
  }, [visible, challenge, ready]);

  const canConfirm = ready && acknowledged && !submitting;

  return (
    <Modal
      title="允许安装未签名插件？"
      visible={visible}
      width={620}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      bodyStyle={{ maxHeight: '70vh', overflowY: 'auto' }}
      centered
      maskClosable={false}
      closable={!submitting}
      closeOnEsc={!submitting}
      onCancel={onCancel}
      footer={
        <div className={styles.signingRiskFooter}>
          <Button onClick={onCancel} disabled={submitting} autoFocus>
            取消
          </Button>
          <Button
            type="danger"
            theme="solid"
            loading={submitting}
            disabled={!canConfirm}
            onClick={onConfirm}
          >
            允许未签名插件
          </Button>
        </div>
      }
    >
      <div className={styles.signingRiskStack}>
        <div className={`${styles.inlineAlert} ${styles.inlineAlertDanger}`} role="note">
          <IconAlertTriangle className={styles.inlineAlertIcon} aria-hidden="true" />
          <div className={styles.inlineAlertBody}>
            <span className={styles.inlineAlertTitle}>开启后，未签名插件会按普通插件安装</span>
            <p className={styles.inlineAlertText}>
              插件在目标节点上运行时，可以执行该节点受 Agent 权限影响的任意操作。
            </p>
          </div>
        </div>

        <ul className={styles.signingRiskList}>
          <li>
            开启后，面板无法区分归档本来就没有签名，还是签名被主动剥离；只应安装你完全信任来源的归档。
          </li>
          <li>
            开启后不会逐包再次弹出风险确认；每次安装仍保留目标节点与组件的明确确认。
          </li>
          <li>
            签名无效、作者不受信或载荷被改的归档始终拒绝，不能按未签名处理。
          </li>
          <li>
            Panel 自更新、Agent 本体及 Linux 特权文件执行器不享受此例外。
          </li>
        </ul>

        <p className={styles.signingRiskScope}>
          作用范围：本面板。目标节点还须在本机开启未签名例外，网页安装才会放行；仅开启面板不会生效。
        </p>

        <p className={styles.signingPolicyDesc}>
          确认前需等待服务端要求的至少 10 秒；页面不会自动确认，也不会在等待结束前写入。
        </p>

        {challenge === undefined ? null : (
          <p className={styles.signingPolicyDesc}>
            本次确认有效期至{' '}
            <span className={pageStyles.mono}>{formatChinaTime(challenge.expiresAt)}</span>（北京时间）。
          </p>
        )}

        {challengePhase === 'requesting' ? (
          <div className={styles.signingRiskLoading} role="status" aria-live="polite">
            <Spin size="small" /> 正在获取一次性确认…
          </div>
        ) : null}

        {challengePhase === 'error' && challengeError !== undefined ? (
          <InlineNotice
            type="danger"
            title="获取一次性确认失败"
            description={
              <div className={styles.signingPolicyErrorBody}>
                <p>{challengeError}</p>
                <Button size="small" onClick={onRetryChallenge} disabled={submitting}>
                  重新获取确认
                </Button>
              </div>
            }
          />
        ) : null}

        {submitError === undefined ? null : (
          <InlineNotice
            type="danger"
            title="开启未确认"
            description={
              <div className={styles.signingPolicyErrorBody}>
                <p>{submitError}</p>
                <Button size="small" onClick={onRetryChallenge} disabled={submitting}>
                  重新获取确认
                </Button>
              </div>
            }
          />
        )}

        <Checkbox
          checked={acknowledged}
          disabled={submitting}
          onChange={(event) => setAcknowledged(event.target.checked === true)}
        >
          我已了解风险，并确认允许未签名插件
        </Checkbox>

        {challengePhase === 'ready' && challenge !== undefined ? (
          <>
            <p
              className={`${styles.signingRiskCountdown} ${
                countdown.ready ? styles.signingRiskCountdownReady : ''
              }`}
              aria-hidden="true"
            >
              {countdown.ready
                ? '已满等待时间，可以确认。'
                : `请等待 ${countdown.remainingSeconds} 秒后再确认。`}
            </p>
            <span className={styles.srOnly} role="status" aria-live="polite">
              {countdown.ready ? '等待时间已满足，可以确认。' : '请等待服务端要求的确认时间。'}
            </span>
          </>
        ) : null}
      </div>
    </Modal>
  );
}
