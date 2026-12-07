import { useState } from 'react';
import { Banner, Button, Form, Modal, Toast, Typography } from '@douyinfe/semi-ui';
import { ApiError } from '../../api/http';
import { adminApi, type UserSummary } from '../../api/admin';
import { messageOf } from '../../lib/format';
import styles from '../page.module.css';

interface ResetPasswordDialogProps {
  target: UserSummary | null;
  onClose: () => void;
  onDone: () => void;
  onUncertain: (message: string) => void;
}

interface FormValues {
  password?: string;
  confirm?: string;
}

/** 超级管理直接设置普通用户的新密码，不需要旧密码；提交后撤销该用户全部浏览器会话 */
export function ResetPasswordDialog({ target, onClose, onDone, onUncertain }: ResetPasswordDialogProps) {
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const close = () => {
    if (submitting) {
      return;
    }
    setFailure(null);
    onClose();
  };

  const handleSubmit = async (values: Record<string, unknown>) => {
    if (target === null || submitting) {
      return;
    }
    const formValues = values as FormValues;
    const password = formValues.password ?? '';
    if (password === '') {
      setFailure('请填写新密码。');
      return;
    }

    setSubmitting(true);
    setFailure(null);
    try {
      await adminApi.resetPassword(target.id, password);
      Toast.success({ content: `已重置 ${target.username} 的密码`, duration: 3 });
      onDone();
    } catch (error: unknown) {
      const text = `重置密码失败：${messageOf(error)}`;
      if (error instanceof ApiError && error.retryable) {
        onUncertain(`${text}。已刷新账号列表，请核对；没有自动重试。`);
      } else {
        setFailure(text);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      visible={target !== null}
      title="重置密码"
      onCancel={close}
      footer={null}
      maskClosable={false}
      closeOnEsc={!submitting}
      closable={!submitting}
      width={520}
    >
      {target === null ? null : (
        <Form layout="vertical" autoComplete="off" onSubmit={handleSubmit}>
          <div className={styles.targetBox}>
            <Typography.Text strong>{target.username}</Typography.Text>
            <span className={styles.mono}>ID {target.id}</span>
            <Typography.Text type="secondary">普通用户</Typography.Text>
          </div>
          <p className={styles.dialogNote}>
            提交后该账号的全部浏览器会话会立即撤销，需要重新登录；API Key 不受影响，封禁状态不变。
          </p>
          <Form.Input
            field="password"
            label="新密码"
            mode="password"
            placeholder="12–128 个字符"
            maxLength={128}
            autoComplete="off"
            extraText="旧密码与旧会话在提交后不可再用；请通过安全渠道交给该用户。"
            rules={[
              { required: true, message: '请设置新密码' },
              { min: 12, max: 128, message: '密码长度应为 12–128 个字符' },
            ]}
          />
          <Form.Input
            field="confirm"
            label="确认新密码"
            mode="password"
            placeholder="再次输入新密码"
            maxLength={128}
            autoComplete="off"
            validator={(value: string, values: Record<string, any>) => {
              if (value === undefined || value === '') {
                return '请再次输入新密码';
              }
              return value === values.password ? '' : '两次输入的密码不一致';
            }}
          />
          {failure === null ? null : (
            <Banner
              type="danger"
              fullMode={false}
              bordered
              icon={null}
              closeIcon={null}
              className={styles.dialogBanner}
              description={failure}
            />
          )}
          <div className={styles.dialogActions}>
            <Button htmlType="button" disabled={submitting} onClick={close}>
              取消
            </Button>
            <Button htmlType="submit" theme="solid" type="primary" loading={submitting}>
              重置密码
            </Button>
          </div>
        </Form>
      )}
    </Modal>
  );
}
