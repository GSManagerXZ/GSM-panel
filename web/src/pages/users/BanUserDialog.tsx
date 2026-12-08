import { useState } from 'react';
import { Avatar, Banner, Modal, Tag, Toast } from '@douyinfe/semi-ui';
import { adminApi, type UserSummary } from '../../api/admin';
import { messageOf } from '../../lib/format';
import pageStyles from '../page.module.css';
import styles from './userDialogs.module.css';

export type BanMode = 'ban' | 'unban';

interface BanUserDialogProps {
  target: UserSummary | null;
  mode: BanMode;
  onClose: () => void;
  onDone: () => void;
  /** 失败或结果不确定：刷新列表核对，不自动重试 */
  onUncertain: (message: string) => void;
}

function initialOf(username: string): string {
  const trimmed = username.trim();
  return trimmed === '' ? 'U' : trimmed.slice(0, 1).toUpperCase();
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
      okText={mode === 'ban' ? '确认封禁' : '确认解禁'}
      okType={mode === 'ban' ? 'danger' : 'primary'}
      cancelText="取消"
      confirmLoading={submitting}
      maskClosable={false}
      closeOnEsc={!submitting}
      closable={!submitting}
      width="min(480px, calc(100vw - 24px))"
    >
      {target === null ? null : (
        <div className={styles.form}>
          <div className={styles.targetCard}>
            <div className={styles.targetLeft}>
              <Avatar size="small" color={mode === 'ban' ? 'red' : 'blue'}>
                {initialOf(target.username)}
              </Avatar>
              <span className={styles.targetName}>{target.username}</span>
              <span className={`${pageStyles.userIdTag} ${pageStyles.mono}`}>#{target.id}</span>
            </div>
            <Tag size="small" color={target.banned ? 'red' : 'green'}>
              {target.banned ? '已封禁' : '正常'}
            </Tag>
          </div>
          {mode === 'ban' ? (
            <Banner
              type="warning"
              fullMode={false}
              bordered
              icon={null}
              closeIcon={null}
              title="将立即吊销该账号的所有访问凭据"
              description="封禁后该账号无法使用密码登录，现有浏览器会话与 API Key 会同时撤销。账号与历史审计保留，直到显式解禁；不影响 Agent 或游戏进程。"
            />
          ) : (
            <Banner
              type="info"
              fullMode={false}
              bordered
              icon={null}
              closeIcon={null}
              title="解禁后需重新登录与签发密钥"
              description="解禁后可用当前密码重新登录并签发新的 API Key。封禁期间撤销的旧会话与旧 Key 不会恢复；账号状态在服务端事务中更新。"
            />
          )}
        </div>
      )}
    </Modal>
  );
}
