import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Avatar, Banner, Button, Input, Modal, Tag, Toast } from '@douyinfe/semi-ui';
import { IconBolt, IconCopy, IconLock, IconTick, IconTickCircle } from '@douyinfe/semi-icons';
import { ApiError } from '../../api/http';
import { adminApi, type UserSummary } from '../../api/admin';
import { copyWithNotice } from '../../lib/clipboard';
import { messageOf } from '../../lib/format';
import {
  PASSWORD_MAX,
  PASSWORD_MIN,
  evaluatePassword,
  generateStrongPassword,
  type PasswordEvaluation,
} from './passwordUtils';
import pageStyles from '../page.module.css';
import styles from './userDialogs.module.css';

interface ResetPasswordDialogProps {
  target: UserSummary | null;
  onClose: () => void;
  onDone: () => void;
  onUncertain: (message: string) => void;
}

const SEG_CLASS: Record<PasswordEvaluation['tone'], string> = {
  idle: '',
  danger: styles.segDanger,
  warning: styles.segWarning,
  primary: styles.segPrimary,
  success: styles.segSuccess,
};

function initialOf(username: string): string {
  const trimmed = username.trim();
  return trimmed === '' ? 'U' : trimmed.slice(0, 1).toUpperCase();
}

/** 超级管理直接设置普通用户的新密码，不需要旧密码；提交后撤销该用户全部浏览器会话 */
export function ResetPasswordDialog({ target, onClose, onDone, onUncertain }: ResetPasswordDialogProps) {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [generated, setGenerated] = useState(false);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{ password?: string; confirm?: string }>({});
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    if (target !== null) {
      setPassword('');
      setConfirm('');
      setGenerated(false);
      setCopyNotice(null);
      setFieldErrors({});
      setFailure(null);
    }
  }, [target]);

  const strength = useMemo(() => evaluatePassword(password), [password]);
  const confirmMatched = confirm !== '' && confirm === password;
  const confirmMismatch = confirm !== '' && confirm !== password;

  const close = () => {
    if (submitting) {
      return;
    }
    setFailure(null);
    onClose();
  };

  const handleGenerate = () => {
    const next = generateStrongPassword(16);
    setPassword(next);
    setConfirm(next);
    setGenerated(true);
    setCopyNotice(null);
    setFieldErrors({});
  };

  const handleCopyGenerated = async () => {
    if (password === '') {
      return;
    }
    setCopyNotice(await copyWithNotice(password, '新密码', null));
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (target === null || submitting) {
      return;
    }

    const errors: { password?: string; confirm?: string } = {};
    if (password === '') {
      errors.password = '请设置新密码';
    } else if (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
      errors.password = `密码长度应为 ${PASSWORD_MIN}–${PASSWORD_MAX} 个字符`;
    }

    if (confirm === '') {
      errors.confirm = '请再次输入新密码';
    } else if (confirm !== password) {
      errors.confirm = '两次输入的密码不一致';
    }

    if (errors.password !== undefined || errors.confirm !== undefined) {
      setFieldErrors(errors);
      setFailure(null);
      return;
    }

    setFieldErrors({});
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
      width="min(540px, calc(100vw - 24px))"
    >
      {target === null ? null : (
        <form className={styles.form} autoComplete="off" onSubmit={handleSubmit} noValidate>
          <div className={styles.targetCard}>
            <div className={styles.targetLeft}>
              <Avatar size="small" color={target.banned ? 'red' : 'grey'}>
                {initialOf(target.username)}
              </Avatar>
              <span className={styles.targetName}>{target.username}</span>
              <span className={`${pageStyles.userIdTag} ${pageStyles.mono}`}>#{target.id}</span>
            </div>
            <Tag size="small" color="grey">
              普通用户
            </Tag>
          </div>

          <Banner
            type="info"
            fullMode={false}
            bordered
            icon={null}
            closeIcon={null}
            description="提交后该账号的全部浏览器会话将立即撤销，需使用新密码重新登录；已签发的 API Key 与封禁状态保持不变。"
          />

          <section className={styles.passwordSection} aria-label="设置新密码">
            <div className={styles.passwordSectionHead}>
              <span className={styles.passwordSectionTitle}>设置新密码</span>
              <Button
                htmlType="button"
                size="small"
                theme="light"
                icon={<IconBolt />}
                disabled={submitting}
                onClick={handleGenerate}
              >
                生成 16 位强密码
              </Button>
            </div>

            <div className={styles.field}>
              <div className={styles.fieldHead}>
                <label className={styles.fieldLabel} htmlFor="reset-user-password">
                  新密码 <span className={styles.requiredMark}>*</span>
                </label>
                <span className={styles.fieldCount}>{`${password.length} / ${PASSWORD_MIN}–${PASSWORD_MAX}`}</span>
              </div>
              <Input
                id="reset-user-password"
                mode="password"
                prefix={<IconLock />}
                placeholder="12–128 个字符"
                maxLength={PASSWORD_MAX}
                autoComplete="new-password"
                autoFocus
                value={password}
                validateStatus={fieldErrors.password === undefined ? 'default' : 'error'}
                onChange={(value) => {
                  setPassword(value);
                  setGenerated(false);
                  setCopyNotice(null);
                  if (fieldErrors.password !== undefined) {
                    setFieldErrors((prev) => ({ ...prev, password: undefined }));
                  }
                }}
              />
              <div className={styles.strengthRow} aria-live="polite">
                <div className={styles.strengthBars} aria-hidden="true">
                  {[1, 2, 3, 4].map((step) => (
                    <span
                      key={step}
                      className={`${styles.strengthSeg} ${
                        strength.score >= step ? SEG_CLASS[strength.tone] : ''
                      }`}
                    />
                  ))}
                </div>
                <div className={styles.strengthMeta}>
                  <span>强度：{strength.label}</span>
                  <span className={styles.checkPills}>
                    <span className={`${styles.checkPill} ${strength.validLength ? styles.checkPillOk : ''}`}>
                      {strength.validLength ? <IconTick size="extra-small" /> : null}
                      12+ 位
                    </span>
                    <span
                      className={`${styles.checkPill} ${
                        strength.hasUpper && strength.hasLower ? styles.checkPillOk : ''
                      }`}
                    >
                      大小写
                    </span>
                    <span className={`${styles.checkPill} ${strength.hasDigit ? styles.checkPillOk : ''}`}>
                      数字
                    </span>
                    <span className={`${styles.checkPill} ${strength.hasSymbol ? styles.checkPillOk : ''}`}>
                      符号
                    </span>
                  </span>
                </div>
              </div>
              {fieldErrors.password === undefined ? null : (
                <p className={styles.fieldError} role="alert">
                  {fieldErrors.password}
                </p>
              )}
            </div>

            {generated ? (
              <div className={styles.generatedBar}>
                <span className={styles.generatedText}>
                  {copyNotice ?? '已生成 16 位强密码并填入确认框，请复制后通过安全渠道交给用户。'}
                </span>
                <Button
                  htmlType="button"
                  size="small"
                  theme="borderless"
                  icon={<IconCopy />}
                  onClick={handleCopyGenerated}
                >
                  复制密码
                </Button>
              </div>
            ) : null}

            <div className={styles.field}>
              <div className={styles.fieldHead}>
                <label className={styles.fieldLabel} htmlFor="reset-user-confirm">
                  确认新密码 <span className={styles.requiredMark}>*</span>
                </label>
                {confirmMatched ? (
                  <span className={styles.matchHintOk}>
                    <IconTickCircle size="small" aria-hidden="true" />
                    两次输入一致
                  </span>
                ) : null}
              </div>
              <Input
                id="reset-user-confirm"
                mode="password"
                prefix={<IconLock />}
                placeholder="再次输入新密码"
                maxLength={PASSWORD_MAX}
                autoComplete="new-password"
                value={confirm}
                validateStatus={fieldErrors.confirm !== undefined || confirmMismatch ? 'error' : 'default'}
                onChange={(value) => {
                  setConfirm(value);
                  if (fieldErrors.confirm !== undefined) {
                    setFieldErrors((prev) => ({ ...prev, confirm: undefined }));
                  }
                }}
              />
              {fieldErrors.confirm !== undefined ? (
                <p className={styles.fieldError} role="alert">
                  {fieldErrors.confirm}
                </p>
              ) : confirmMismatch ? (
                <p className={styles.fieldError} role="alert">
                  两次输入的密码不一致
                </p>
              ) : null}
            </div>
          </section>

          {failure === null ? null : (
            <Banner
              type="danger"
              fullMode={false}
              bordered
              icon={null}
              closeIcon={null}
              description={failure}
            />
          )}

          <div className={styles.footer}>
            <Button htmlType="button" disabled={submitting} onClick={close}>
              取消
            </Button>
            <Button htmlType="submit" theme="solid" type="primary" loading={submitting}>
              确认重置密码
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
