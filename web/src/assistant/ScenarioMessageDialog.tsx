import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { Modal } from '@douyinfe/semi-ui';
import { InlineNotice } from '../components/InlineNotice';
import { useAssistant } from './context';
import {
  SCENARIO_MESSAGE_MAX_BYTES,
  measureScenarioMessage,
  overflowFeedback,
  type ScenarioRequest,
} from './scenario';
import styles from './assistant.module.css';

export interface ScenarioMessageDialogProps {
  visible: boolean;
  title: string;
  /** 数据去向与范围说明（纯文案） */
  notice: ReactNode;
  /** 本场景自己的字段（可选补充、游戏细项等） */
  children?: ReactNode;
  /** 完整初始消息；必填项未完成时为 null */
  message: string | null;
  /** 必填项未完成的原因；完成时为 null */
  incompleteReason: string | null;
  /** 超限时“如何缩短”的具体提示 */
  shortenHint?: string;
  /** 保留在助手队列里时显示的来源标题 */
  requestTitle: string;
  requestKind: ScenarioRequest['kind'];
  width?: number;
  /** 高于页面内全屏层时由调用方显式传入（Semi Modal 的 zIndex，遮罩与弹窗一起生效）；缺省沿用默认 1000 */
  zIndex?: number;
  onClose: () => void;
  onSent?: () => void;
}

/**
 * 场景入口共用的发送弹窗：展示“将发送给已配置模型的完整内容”，按 UTF-8 字节核对 8000 字节上限，
 * 超限与必填缺失都明确提示并保留已填内容，不截断；发送统一交给 AssistantProvider.sendScenarioRequest。
 * 单行输入框里按 Enter 直接发送（输入法组字中不发送）；多行输入框 Enter 保持换行。
 */
export function ScenarioMessageDialog({
  visible,
  title,
  notice,
  children,
  message,
  incompleteReason,
  shortenHint,
  requestTitle,
  requestKind,
  width = 660,
  zIndex,
  onClose,
  onSent,
}: ScenarioMessageDialogProps) {
  const { sendScenarioRequest } = useAssistant();
  const [rejected, setRejected] = useState<string | null>(null);
  const sendingRef = useRef(false);

  useEffect(() => {
    if (!visible) {
      setRejected(null);
      sendingRef.current = false;
    }
  }, [visible]);

  const budget = message === null ? null : measureScenarioMessage(message);
  const overflow = budget !== null && budget.exceeds;
  const blocked = message === null || incompleteReason !== null || overflow;

  const attempt = () => {
    if (sendingRef.current) return;
    if (message === null || incompleteReason !== null || overflow) return;
    sendingRef.current = true;
    const outcome = sendScenarioRequest({ kind: requestKind, title: requestTitle, text: message });
    sendingRef.current = false;
    if (outcome.status === 'rejected') {
      // Provider 复核后拒绝（例如超限）：保留全部输入并把原因显示出来，不关闭弹窗
      setRejected(outcome.message);
      return;
    }
    setRejected(null);
    onSent?.();
    onClose();
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Enter' || event.shiftKey) return;
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const target = event.target as HTMLElement | null;
    // 只在单行输入框里回车即发；多行输入框与按钮保持各自默认行为
    if (target === null || target.tagName !== 'INPUT') return;
    event.preventDefault();
    attempt();
  };

  return (
    <Modal
      visible={visible}
      title={title}
      width={width}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      bodyStyle={{
        maxHeight: 'calc(100vh - 240px)',
        overflowY: 'auto',
        overscrollBehavior: 'contain',
      }}
      okText="发送给 AI"
      cancelText="取消"
      onOk={attempt}
      onCancel={onClose}
      okButtonProps={{ disabled: blocked }}
      cancelButtonProps={{ autoFocus: false }}
      maskClosable={false}
      zIndex={zIndex}
    >
      <div className={styles.scenarioDialog} onKeyDown={handleKeyDown}>
        <p className={styles.scenarioNotice}>{notice}</p>
        {children === undefined ? null : <div className={styles.scenarioForm}>{children}</div>}
        {incompleteReason === null ? null : (
          <p className={styles.scenarioIncomplete} role="status">
            {incompleteReason}
          </p>
        )}
        <section className={styles.scenarioPreview} aria-label="将发送给已配置模型的内容">
          <div className={styles.scenarioPreviewHead}>
            <span>将发送给已配置模型的完整内容</span>
            {budget === null ? null : (
              <span className={styles.scenarioBytes} data-over={overflow ? 'true' : 'false'}>
                {budget.bytes} / {SCENARIO_MESSAGE_MAX_BYTES} 字节
              </span>
            )}
          </div>
          {overflow && budget !== null ? (
            <div role="alert">
              <InlineNotice type="danger" title="超过单条消息上限" description={overflowFeedback(budget, shortenHint)} />
            </div>
          ) : null}
          {rejected === null ? null : (
            <div role="alert">
              <InlineNotice type="danger" description={rejected} />
            </div>
          )}
          {message === null ? (
            <p className={styles.scenarioPreviewEmpty}>完成上面的必填项后，这里会显示将发送的完整内容。</p>
          ) : (
            <pre
              className={styles.scenarioPreviewBody}
              tabIndex={0}
              role="region"
              aria-label="将发送给已配置模型的完整消息"
            >
              {message}
            </pre>
          )}
        </section>
        <p className={styles.scenarioLimitHint}>
          初始消息按 UTF-8 字节计算，上限 {SCENARIO_MESSAGE_MAX_BYTES} 字节；超出时不会发送也不会自动截断，请按提示缩短后重试。
        </p>
      </div>
    </Modal>
  );
}
