import { useState, type FormEvent } from 'react';
import { Button, Card, Input, Toast } from '@douyinfe/semi-ui';
import { adminApi } from '../../api/admin';
import { ApiError } from '../../api/http';
import { useSession } from '../../auth/SessionProvider';
import { InlineNotice } from '../../components/InlineNotice';
import { messageOf } from '../../lib/format';
import pageStyles from '../page.module.css';
import styles from './PasswordCard.module.css';

type FieldName = 'current' | 'next' | 'confirm';

function reasonOf(error: unknown): string {
  return error instanceof ApiError && error.reason !== '' ? error.reason : messageOf(error);
}

/** 个人中心「重置密码」卡片：两种角色都通过当前密码验证后设置新密码。 */
export function PasswordCard() {
  const { clearSession } = useSession();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [errors, setErrors] = useState<Partial<Record<FieldName, string>>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const clearError = (field: FieldName) => {
    setErrors((previous) => {
      if (previous[field] === undefined) {
        return previous;
      }
      const copy = { ...previous };
      delete copy[field];
      return copy;
    });
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) {
      return;
    }
    const nextErrors: Partial<Record<FieldName, string>> = {};
    if (current === '') {
      nextErrors.current = '请输入当前密码';
    }
    if (next === '') {
      nextErrors.next = '请输入新密码';
    } else if (next.length < 12 || next.length > 128) {
      nextErrors.next = '密码长度应为 12–128 个字符';
    } else if (next === current) {
      nextErrors.next = '新密码不能与当前密码相同';
    }
    if (confirm === '') {
      nextErrors.confirm = '请再次输入新密码';
    } else if (confirm !== next) {
      nextErrors.confirm = '两次输入的新密码不一致';
    }
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) {
      setFailure('请先按提示修正表单内容。');
      return;
    }

    setSubmitting(true);
    setFailure(null);
    try {
      await adminApi.changeOwnPassword(current, next);
      Toast.success({ content: '密码已重置，请使用新密码重新登录', duration: 3500 });
      clearSession();
    } catch (error: unknown) {
      if (error instanceof ApiError && error.retryable) {
        setFailure(
          `无法确认密码是否已重置：${reasonOf(error)}。请先尝试用新密码重新登录确认，不要自动重试。`,
        );
      } else {
        setFailure(`重置密码失败：${reasonOf(error)}`);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card className={pageStyles.card} title="重置密码">
      <p className={`${pageStyles.note} ${styles.intro}`}>
        重置后当前账号的全部浏览器会话会退出，需要使用新密码重新登录；API Key 不受影响。
      </p>
      <form className={styles.form} onSubmit={(event) => void handleSubmit(event)} autoComplete="off" noValidate>
        <div className={styles.field}>
          <label className={styles.label} htmlFor="profile-current-password">
            当前密码
          </label>
          <Input
            id="profile-current-password"
            mode="password"
            placeholder="输入当前密码"
            maxLength={128}
            autoComplete="current-password"
            disabled={submitting}
            value={current}
            validateStatus={errors.current === undefined ? 'default' : 'error'}
            aria-describedby={errors.current === undefined ? undefined : 'profile-current-password-error'}
            onChange={(value) => {
              setCurrent(value);
              clearError('current');
            }}
          />
          {errors.current === undefined ? null : (
            <p id="profile-current-password-error" className={styles.error} role="alert">
              {errors.current}
            </p>
          )}
        </div>

        <div className={styles.field}>
          <label className={styles.label} htmlFor="profile-new-password">
            新密码
          </label>
          <Input
            id="profile-new-password"
            mode="password"
            placeholder="12–128 个字符"
            maxLength={128}
            autoComplete="new-password"
            disabled={submitting}
            value={next}
            validateStatus={errors.next === undefined ? 'default' : 'error'}
            aria-describedby={
              errors.next === undefined ? 'profile-new-password-help' : 'profile-new-password-error'
            }
            onChange={(value) => {
              setNext(value);
              clearError('next');
            }}
          />
          {errors.next === undefined ? (
            <p id="profile-new-password-help" className={styles.help}>
              密码长度 12–128 个字符，不能与当前密码相同。
            </p>
          ) : (
            <p id="profile-new-password-error" className={styles.error} role="alert">
              {errors.next}
            </p>
          )}
        </div>

        <div className={styles.field}>
          <label className={styles.label} htmlFor="profile-confirm-password">
            确认新密码
          </label>
          <Input
            id="profile-confirm-password"
            mode="password"
            placeholder="再次输入新密码"
            maxLength={128}
            autoComplete="new-password"
            disabled={submitting}
            value={confirm}
            validateStatus={errors.confirm === undefined ? 'default' : 'error'}
            aria-describedby={errors.confirm === undefined ? undefined : 'profile-confirm-password-error'}
            onChange={(value) => {
              setConfirm(value);
              clearError('confirm');
            }}
          />
          {errors.confirm === undefined ? null : (
            <p id="profile-confirm-password-error" className={styles.error} role="alert">
              {errors.confirm}
            </p>
          )}
        </div>

        {failure === null ? null : (
          <InlineNotice type="danger" description={failure} onClose={() => setFailure(null)} />
        )}

        <div className={styles.submitRow}>
          <Button htmlType="submit" theme="solid" type="primary" loading={submitting} disabled={submitting}>
            重置密码
          </Button>
          <span className={pageStyles.metaText}>提交后需要重新登录</span>
        </div>
      </form>
    </Card>
  );
}
