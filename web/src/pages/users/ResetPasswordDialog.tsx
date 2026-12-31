import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button, Input, Modal, Tag, Toast, Typography } from '@douyinfe/semi-ui';
import { IconCopy, IconKey } from '@douyinfe/semi-icons';
import { ApiError } from '../../api/http';
import { adminApi, type UserSummary } from '../../api/admin';
import { InlineNotice } from '../../components/InlineNotice';
import { copyWithNotice } from '../../lib/clipboard';
import { messageOf } from '../../lib/format';
import { roleLabel } from '../../status/labels';
import { evaluatePasswordStrength, generateStrongPassword, type StrengthTone } from './passwordUtils';
import styles from '../page.module.css';
import local from './userDialogs.module.css';

interface ResetPasswordDialogProps {
  target: UserSummary | null;
  onClose: () => void;
  onDone: () => void;
  onUncertain: (message: string) => void;
}

const SEGMENT_CLASS: Record<StrengthTone, string> = {
  grey: '',
  red: local.segRed,
  amber: local.segAmber,
  blue: local.segBlue,
  green: local.segGreen,
};

/** 超级管理直接设置可管理账号的新密码，不需要旧密码；提交后撤销该账号全部浏览器会话 */
export function ResetPasswordDialog({
  target,
  onClose,
  onDone,
  onUncertain,
}: ResetPasswordDialogProps) {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [generatedPreview, setGeneratedPreview] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const generatedRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (target !== null) {
      setPassword('');
      setConfirm('');
      setGeneratedPreview(null);
      setCopyStatus(null);
      setFieldErrors({});
      setFailure(null);
    }
  }, [target]);

  const strength = evaluatePasswordStrength(password);

  const close = () => {
    if (submitting) {
      return;
    }
    setFailure(null);
    onClose();
  };

  const handleGenerate = () => {
    const next = generateStrongPassword(18);
    setPassword(next);
    setConfirm(next);
    setGeneratedPreview(next);
    setCopyStatus(null);
    setFieldErrors({});
  };

  const handleCopyGenerated = async () => {
    if (generatedPreview === null) {
      return;
    }
    setCopyStatus(await copyWithNotice(generatedPreview, '新密码', generatedRef.current));
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (target === null || submitting) {
      return;
    }
    const nextErrors: Record<string, string> = {};
    if (password === '') {
      nextErrors.password = '请设置新密码';
    } else if (password.length < 12 || password.length > 128) {
      nextErrors.password = '密码长度应为 12–128 个字符';
    }
    if (confirm === '') {
      nextErrors.confirm = '请再次输入新密码';
    } else if (confirm !== password) {
      nextErrors.confirm = '两次输入的密码不一致';
    }
    setFieldErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) {
      setFailure('请先按提示修正表单内容。');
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
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      bodyStyle={{ maxHeight: '72vh', overflowY: 'auto' }}
    >
      {target === null ? null : (
        <form onSubmit={(event) => void handleSubmit(event)} autoComplete="off" noValidate>
          <div className={styles.targetBox}>
            <div className={styles.targetBoxMain}>
              <Typography.Text strong>{target.username}</Typography.Text>
              <span className={styles.mono}>#{target.id}</span>
            </div>
            <Tag
              size="small"
              type="light"
              color={target.primaryAdmin ? 'amber' : target.role === 'admin' ? 'blue' : 'grey'}
            >
              {target.primaryAdmin ? '首位管理员' : roleLabel(target.role)}
            </Tag>
          </div>

          <p className={styles.dialogNote}>
            提交后该账号的全部浏览器会话会立即撤销，需要重新登录；API Key 不受影响，封禁状态不变。
          </p>

          <div className={local.fieldBlock}>
            <div className={local.fieldLabelRow}>
              <label className={local.fieldLabel} htmlFor="reset-user-password">
                新密码
              </label>
              <Button
                size="small"
                theme="borderless"
                type="primary"
                icon={<IconKey />}
                disabled={submitting}
                onClick={handleGenerate}
              >
                生成随机强密码
              </Button>
            </div>
            <Input
              id="reset-user-password"
              mode="password"
              placeholder="12–128 个字符"
              maxLength={128}
              autoComplete="new-password"
              disabled={submitting}
              value={password}
              validateStatus={fieldErrors.password === undefined ? 'default' : 'error'}
              onChange={(value) => {
                setPassword(value);
                setGeneratedPreview(null);
                setFieldErrors((previous) => {
                  const copy = { ...previous };
                  delete copy.password;
                  return copy;
                });
              }}
            />

            <div className={local.strengthBox}>
              <div className={local.strengthBars} aria-hidden="true">
                {[1, 2, 3, 4].map((index) => (
                  <span
                    key={index}
                    className={
                      strength.score >= index
                        ? `${local.strengthSeg} ${SEGMENT_CLASS[strength.tone]}`
                        : local.strengthSeg
                    }
                  />
                ))}
              </div>
              <div className={local.strengthMeta}>
                <span>
                  密码强度：
                  <Tag size="small" type="light" color={strength.tone}>
                    {strength.label}
                  </Tag>
                </span>
                <span className={styles.mono}>{password.length} / 128</span>
              </div>
            </div>

            {generatedPreview === null ? null : (
              <div className={local.genNotice}>
                <span ref={generatedRef} className={local.genValue}>
                  {generatedPreview}
                </span>
                <Button size="small" icon={<IconCopy />} onClick={() => void handleCopyGenerated()}>
                  复制密码
                </Button>
                {copyStatus === null ? null : (
                  <span className={styles.metaText} role="status" aria-live="polite">
                    {copyStatus}
                  </span>
                )}
              </div>
            )}

            <p className={local.fieldHelp}>
              旧密码与旧会话在提交后不可再用；请通过安全渠道交给该用户。
            </p>
            {fieldErrors.password === undefined ? null : (
              <p className={local.fieldError} role="alert">
                {fieldErrors.password}
              </p>
            )}
          </div>

          <div className={local.fieldBlock}>
            <label className={local.fieldLabel} htmlFor="reset-user-confirm">
              确认新密码
            </label>
            <Input
              id="reset-user-confirm"
              mode="password"
              placeholder="再次输入新密码"
              maxLength={128}
              autoComplete="new-password"
              disabled={submitting}
              value={confirm}
              validateStatus={fieldErrors.confirm === undefined ? 'default' : 'error'}
              onChange={(value) => {
                setConfirm(value);
                setFieldErrors((previous) => {
                  const copy = { ...previous };
                  delete copy.confirm;
                  return copy;
                });
              }}
            />
            {fieldErrors.confirm === undefined ? null : (
              <p className={local.fieldError} role="alert">
                {fieldErrors.confirm}
              </p>
            )}
          </div>

          {failure === null ? null : (
            <InlineNotice type="danger" description={failure} onClose={() => setFailure(null)} />
          )}

          <div className={styles.dialogActions}>
            <Button htmlType="button" disabled={submitting} onClick={close}>
              取消
            </Button>
            <Button htmlType="submit" theme="solid" type="primary" loading={submitting}>
              重置密码
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
