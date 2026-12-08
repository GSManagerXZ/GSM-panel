import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Banner, Button, Input, Modal, Tag, Toast } from '@douyinfe/semi-ui';
import {
  IconBolt,
  IconCopy,
  IconLock,
  IconShield,
  IconTick,
  IconTickCircle,
  IconUser,
} from '@douyinfe/semi-icons';
import { ApiError } from '../../api/http';
import { adminApi, type Role, type UserSummary } from '../../api/admin';
import { copyWithNotice } from '../../lib/clipboard';
import { messageOf } from '../../lib/format';
import { roleLabel } from '../../status/labels';
import {
  PASSWORD_MAX,
  PASSWORD_MIN,
  USERNAME_MAX,
  evaluatePassword,
  generateStrongPassword,
  type PasswordEvaluation,
} from './passwordUtils';
import styles from './userDialogs.module.css';

interface CreateUserDialogProps {
  visible: boolean;
  onClose: () => void;
  onCreated: (user: UserSummary) => void;
  /** 请求结果不确定（网络中断或 5xx）：关闭弹层并刷新列表核对，不自动重试 */
  onUncertain: (message: string) => void;
}

interface FieldErrors {
  username?: string;
  password?: string;
  confirm?: string;
}

const SEG_CLASS: Record<PasswordEvaluation['tone'], string> = {
  idle: '',
  danger: styles.segDanger,
  warning: styles.segWarning,
  primary: styles.segPrimary,
  success: styles.segSuccess,
};

/** 超级管理与普通用户都在这里创建，默认普通用户；用户组创建后不再修改 */
export function CreateUserDialog({ visible, onClose, onCreated, onUncertain }: CreateUserDialogProps) {
  const [username, setUsername] = useState('');
  const [role, setRole] = useState<Role>('user');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [generated, setGenerated] = useState(false);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    if (visible) {
      setUsername('');
      setRole('user');
      setPassword('');
      setConfirm('');
      setGenerated(false);
      setCopyNotice(null);
      setFieldErrors({});
      setFailure(null);
    }
  }, [visible]);

  const strength = useMemo(() => evaluatePassword(password), [password]);
  const confirmMatched = confirm !== '' && confirm === password;
  const confirmMismatch = confirm !== '' && confirm !== password;

  const close = () => {
    if (submitting) {
      return;
    }
    onClose();
  };

  const handleGenerate = () => {
    const next = generateStrongPassword(16);
    setPassword(next);
    setConfirm(next);
    setGenerated(true);
    setCopyNotice(null);
    setFieldErrors((prev) => ({ ...prev, password: undefined, confirm: undefined }));
  };

  const handleCopyGenerated = async () => {
    if (password === '') {
      return;
    }
    setCopyNotice(await copyWithNotice(password, '初始密码', null));
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) {
      return;
    }

    const cleanName = username.trim();
    const errors: FieldErrors = {};
    if (cleanName === '') {
      errors.username = '请输入用户名';
    } else if (cleanName.length > USERNAME_MAX) {
      errors.username = `用户名最多 ${USERNAME_MAX} 个字符`;
    }

    if (password === '') {
      errors.password = '请设置初始密码';
    } else if (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
      errors.password = `密码长度应为 ${PASSWORD_MIN}–${PASSWORD_MAX} 个字符`;
    }

    if (confirm === '') {
      errors.confirm = '请再次输入密码';
    } else if (confirm !== password) {
      errors.confirm = '两次输入的密码不一致';
    }

    if (errors.username !== undefined || errors.password !== undefined || errors.confirm !== undefined) {
      setFieldErrors(errors);
      setFailure(null);
      return;
    }

    setFieldErrors({});
    setSubmitting(true);
    setFailure(null);
    try {
      const created = await adminApi.createUser(cleanName, password, role);
      const createdRole =
        typeof created.role === 'string' && created.role !== '' ? roleLabel(created.role) : '账号';
      Toast.success({ content: `已创建${createdRole} ${created.username}`, duration: 3 });
      onCreated(created);
    } catch (error: unknown) {
      const text = `创建账号失败：${messageOf(error)}`;
      if (error instanceof ApiError && error.retryable) {
        onUncertain(`${text}。已刷新账号列表，请核对是否已出现该账号；没有自动重试。`);
      } else {
        setFailure(text);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      visible={visible}
      title="创建账号"
      onCancel={close}
      footer={null}
      maskClosable={false}
      closeOnEsc={!submitting}
      closable={!submitting}
      width="min(560px, calc(100vw - 24px))"
    >
      <form className={styles.form} autoComplete="off" onSubmit={handleSubmit} noValidate>
        <div className={styles.securityStrip}>
          <IconShield className={styles.securityIcon} aria-hidden="true" />
          <span>密码采用 Argon2id 哈希存储，明文不会出现在服务端回执、审计日志或运行日志中。</span>
        </div>

        <div className={styles.field}>
          <div className={styles.fieldHead}>
            <label className={styles.fieldLabel} htmlFor="create-user-name">
              用户名 <span className={styles.requiredMark}>*</span>
            </label>
            <span className={styles.fieldCount}>{`${username.trim().length} / ${USERNAME_MAX}`}</span>
          </div>
          <Input
            id="create-user-name"
            prefix={<IconUser />}
            placeholder="输入登录用户名（1–64 个字符）"
            maxLength={USERNAME_MAX}
            autoComplete="off"
            spellCheck={false}
            autoFocus
            value={username}
            validateStatus={fieldErrors.username === undefined ? 'default' : 'error'}
            onChange={(value) => {
              setUsername(value);
              if (fieldErrors.username !== undefined) {
                setFieldErrors((prev) => ({ ...prev, username: undefined }));
              }
            }}
          />
          {fieldErrors.username === undefined ? null : (
            <p className={styles.fieldError} role="alert">
              {fieldErrors.username}
            </p>
          )}
        </div>

        <div className={styles.field}>
          <div className={styles.fieldHead}>
            <span className={styles.fieldLabel} id="create-user-role-label">
              用户组 <span className={styles.requiredMark}>*</span>
            </span>
            <span className={styles.fieldHint}>创建后不支持修改用户组</span>
          </div>
          <div className={styles.roleGrid} role="radiogroup" aria-labelledby="create-user-role-label">
            <button
              type="button"
              role="radio"
              aria-checked={role === 'user'}
              className={`${styles.roleCard} ${role === 'user' ? styles.roleCardActive : ''}`}
              onClick={() => setRole('user')}
            >
              <div className={styles.roleCardTop}>
                <span className={styles.roleTitleWrap}>
                  <span className={styles.roleIcon} aria-hidden="true">
                    <IconUser />
                  </span>
                  <span className={styles.roleTitle}>普通用户</span>
                  <Tag size="small" color="grey">
                    默认
                  </Tag>
                </span>
                <span className={styles.roleRadioDot} aria-hidden="true" />
              </div>
              <p className={styles.roleDesc}>仅访问分配给自己的实例、任务中心、个人中心与 API 文档。</p>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={role === 'admin'}
              className={`${styles.roleCard} ${role === 'admin' ? styles.roleCardActive : ''}`}
              onClick={() => setRole('admin')}
            >
              <div className={styles.roleCardTop}>
                <span className={styles.roleTitleWrap}>
                  <span className={styles.roleIcon} aria-hidden="true">
                    <IconShield />
                  </span>
                  <span className={styles.roleTitle}>超级管理</span>
                  <Tag size="small" color="blue">
                    全权限
                  </Tag>
                </span>
                <span className={styles.roleRadioDot} aria-hidden="true" />
              </div>
              <p className={styles.roleDesc}>管理全部账号，查看操作审计、面板日志、系统升级与面板设置。</p>
            </button>
          </div>
        </div>

        <section className={styles.passwordSection} aria-label="登录密码设置">
          <div className={styles.passwordSectionHead}>
            <span className={styles.passwordSectionTitle}>登录密码</span>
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
              <label className={styles.fieldLabel} htmlFor="create-user-password">
                初始密码 <span className={styles.requiredMark}>*</span>
              </label>
              <span className={styles.fieldCount}>{`${password.length} / ${PASSWORD_MIN}–${PASSWORD_MAX}`}</span>
            </div>
            <Input
              id="create-user-password"
              mode="password"
              prefix={<IconLock />}
              placeholder="至少 12 个字符，建议混合大小写、数字与符号"
              maxLength={PASSWORD_MAX}
              autoComplete="new-password"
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
                {copyNotice ?? '已生成 16 位强密码并同步填入确认框，请复制后通过安全渠道交给用户。'}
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
              <label className={styles.fieldLabel} htmlFor="create-user-confirm">
                确认密码 <span className={styles.requiredMark}>*</span>
              </label>
              {confirmMatched ? (
                <span className={styles.matchHintOk}>
                  <IconTickCircle size="small" aria-hidden="true" />
                  两次输入一致
                </span>
              ) : null}
            </div>
            <Input
              id="create-user-confirm"
              mode="password"
              prefix={<IconLock />}
              placeholder="再次输入初始密码"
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
            创建账号
          </Button>
        </div>
      </form>
    </Modal>
  );
}
