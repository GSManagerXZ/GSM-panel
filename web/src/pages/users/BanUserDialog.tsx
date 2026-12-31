import { useState } from 'react';
import { Modal, Tag, Toast, Typography } from '@douyinfe/semi-ui';
import { adminApi, type UserSummary } from '../../api/admin';
import { InlineNotice } from '../../components/InlineNotice';
import { messageOf } from '../../lib/format';
import { roleLabel } from '../../status/labels';
import styles from '../page.module.css';

export type BanMode = 'ban' | 'unban';

interface BanUserDialogProps {
  target: UserSummary | null;
  mode: BanMode;
  onClose: () => void;
  onDone: () => void;
  /** 失败或结果不确定：刷新列表核对，重试需手动操作 */
  onUncertain: (message: string) => void;
}

/**
 * 封禁 / 解禁确认。提交前把目标账号、会话与 Key 的影响写清楚；
 * 服务端在同一事务里撤销会话与 Key，界面不重复实现权限判断。
 */
export function BanUserDialog({ target, mode, onClose, onDone, onUncertain }: BanUserDialogProps) {
  const [submitting, setSubmitting] = useState(false);
  const actionText = mode === 'ban' ? '封禁' : '解除封禁';

  const close = () => {
    if (submitting) {
      return;
    }
    onClose();
  };

  const handleConfirm = async () => {
    if (target === null || submitting) {
      return;
    }
    setSubmitting(true);
    try {
      if (mode === 'ban') {
        await adminApi.banUser(target.id);
      } else {
        await adminApi.unbanUser(target.id);
      }
      Toast.success({ content: `已${actionText} ${target.username}`, duration: 3 });
      onDone();
    } catch (error: unknown) {
      onUncertain(
        `${actionText}失败：${messageOf(error)}。已刷新账号列表，请核对当前状态；没有自动重试。`,
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      visible={target !== null}
      title={mode === 'ban' ? '封禁账号' : '解除封禁'}
      onCancel={close}
      onOk={handleConfirm}
      okText={mode === 'ban' ? '封禁账号' : '解除封禁'}
      okType={mode === 'ban' ? 'danger' : 'primary'}
      cancelText="取消"
      confirmLoading={submitting}
      maskClosable={false}
      closeOnEsc={!submitting}
      closable={!submitting}
      width={480}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
    >
      {target === null ? null : (
        <div className={styles.stack}>
          <div className={styles.targetBox}>
            <div className={styles.targetBoxMain}>
              <Typography.Text strong>{target.username}</Typography.Text>
              <span className={styles.mono}>#{target.id}</span>
            </div>
            <span className={styles.statusInline}>
              <Tag
                size="small"
                type="light"
                color={target.primaryAdmin ? 'amber' : target.role === 'admin' ? 'blue' : 'grey'}
              >
                {target.primaryAdmin ? '首位管理员' : roleLabel(target.role)}
              </Tag>
              <Tag size="small" type="light" color={target.banned ? 'red' : 'green'}>
                {target.banned ? '当前已封禁' : '当前正常'}
              </Tag>
            </span>
          </div>
          {mode === 'ban' ? (
            <InlineNotice
              type="warning"
              description="封禁后该账号不能用密码登录，现有浏览器会话与 API Key 会同时撤销，持有 Cookie 或 Key 的请求也会被拒绝。账号与历史记录保留，直到显式解禁；不影响 Agent 或游戏进程。"
            />
          ) : (
            <InlineNotice
              type="info"
              description="解禁后可用当前密码重新登录并签发新的 API Key。封禁期间撤销的旧会话与旧 Key 不会恢复；账号状态在服务端事务中更新。"
            />
          )}
        </div>
      )}
    </Modal>
  );
}
