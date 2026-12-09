import type { ReactNode } from 'react';
import { Button, Modal } from '@douyinfe/semi-ui';
import { ToastNotice } from '../../components/ToastNotice';
import local from './nodes.module.css';

interface ConfirmDialogProps {
  visible: boolean;
  title: string;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  /** 明确被拒绝的原因；结果不确定时由页面关闭弹层并提示核对真实状态 */
  failure?: string | null;
  content: ReactNode;
  onCancel: () => void;
  onConfirm: () => void;
}

/** 节点页的确认弹层：说明实际影响与不可逆部分，确认动作由页面负责发起和核对 */
export function ConfirmDialog({
  visible,
  title,
  confirmLabel,
  danger = false,
  busy = false,
  failure = null,
  content,
  onCancel,
  onConfirm,
}: ConfirmDialogProps) {
  const close = () => {
    if (!busy) {
      onCancel();
    }
  };

  return (
    <Modal
      visible={visible}
      title={title}
      onCancel={close}
      maskClosable={false}
      closeOnEsc={!busy}
      closable={!busy}
      style={{ maxWidth: 'calc(100vw - 32px)' }}
      footer={
        <div className={local.confirmFooter}>
          <Button disabled={busy} onClick={close}>
            取消
          </Button>
          <Button
            theme="solid"
            type={danger ? 'danger' : 'primary'}
            loading={busy}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </div>
      }
    >
      {failure === null ? null : (
        <ToastNotice type="danger" description={failure} />
      )}
      {content}
    </Modal>
  );
}
