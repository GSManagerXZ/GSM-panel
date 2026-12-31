import { useState } from 'react';
import { Button, Card, Popconfirm, Toast } from '@douyinfe/semi-ui';
import { IconAlertTriangle } from '@douyinfe/semi-icons';
import { adminApi } from '../../api/admin';
import { ApiError } from '../../api/http';
import { useSession } from '../../auth/SessionProvider';
import { InlineNotice } from '../../components/InlineNotice';
import { messageOf } from '../../lib/format';
import pageStyles from '../page.module.css';
import styles from './RevokeSessionsCard.module.css';

function reasonOf(error: unknown): string {
  return error instanceof ApiError && error.reason !== '' ? error.reason : messageOf(error);
}

/** 个人中心「撤销所有设备会话」卡片：撤销该账号的全部浏览器会话，API Key 不受影响。 */
export function RevokeSessionsCard() {
  const { clearSession } = useSession();
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const revoke = async () => {
    if (submitting) {
      return;
    }
    setSubmitting(true);
    setFailure(null);
    try {
      await adminApi.revokeOwnSessions();
      Toast.success({ content: '已撤销所有设备会话，请重新登录', duration: 3500 });
      clearSession();
    } catch (error: unknown) {
      if (error instanceof ApiError && error.retryable) {
        setFailure(
          `无法确认所有设备会话是否已撤销：${reasonOf(error)}。请刷新页面核对登录状态后再试，不要自动重试。`,
        );
      } else {
        setFailure(`撤销所有设备会话失败：${reasonOf(error)}`);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card className={pageStyles.card} title="撤销所有设备会话">
      <p className={`${pageStyles.note} ${styles.intro}`}>
        撤销后，此账号在所有浏览器中的登录状态立即失效，包括当前浏览器；这些浏览器下次进入或操作时会退回登录页，需要用当前密码重新登录。API Key 不受影响。
      </p>
      <div className={pageStyles.actions}>
        <Popconfirm
          title="确认撤销所有设备会话？"
          content="所有已登录此账号的浏览器都会退出，包括当前浏览器；需要重新登录。"
          okText="确认撤销"
          cancelText="取消"
          okType="danger"
          cancelButtonProps={{ autoFocus: true }}
          icon={
            <IconAlertTriangle
              size="extra-large"
              style={{ color: 'var(--semi-color-danger)' }}
              aria-hidden="true"
            />
          }
          onConfirm={revoke}
        >
          <Button type="danger" theme="light" loading={submitting} disabled={submitting}>
            撤销所有设备会话
          </Button>
        </Popconfirm>
        <span className={pageStyles.metaText}>撤销后需要重新登录</span>
      </div>
      {failure === null ? null : (
        <div className={styles.notice}>
          <InlineNotice type="danger" description={failure} onClose={() => setFailure(null)} />
        </div>
      )}
    </Card>
  );
}
