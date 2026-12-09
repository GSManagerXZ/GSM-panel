import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Banner, Button, Input, Modal, Tag, Toast } from '@douyinfe/semi-ui';
import { IconCopy, IconKey, IconShield, IconUser } from '@douyinfe/semi-icons';
import { ApiError } from '../../api/http';
import { adminApi, type Role, type UserSummary } from '../../api/admin';
import { copyWithNotice } from '../../lib/clipboard';
import { messageOf } from '../../lib/format';
import { roleLabel } from '../../status/labels';
import { evaluatePasswordStrength, generateStrongPassword, type StrengthTone } from './passwordUtils';
import styles from '../page.module.css';
import local from './userDialogs.module.css';

interface CreateUserDialogProps {
  visible: boolean;
  onClose: () => void;
  onCreated: (user: UserSummary) => void;
  /** 请求结果不确定（网络中断或 5xx）：关闭弹层并刷新列表核对，不自动重试 */
  onUncertain: (message: string) => void;
}

const SEGMENT_CLASS: Record<StrengthTone, string> = {
  grey: '',
  red: local.segRed,
  amber: local.segAmber,
  blue: local.segBlue,
  green: local.segGreen,
};

/** 超级管理与普通用户都在这里创建，默认普通用户；用户组创建后不再修改 */
export function CreateUserDialog({
  visible,
  onClose,
  onCreated,
  onUncertain,
}: CreateUserDialogProps) {
  const [username, setUsername] = useState('');
  const [role, setRole] = useState<Role>('user');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [generatedPreview, setGeneratedPreview] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const generatedRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (visible) {
      setUsername('');
      setRole('user');
      setPassword('');
      setConfirm('');
      setGeneratedPreview(null);
      setCopyStatus(null);
      setFieldErrors({});
      setFailure(null);
    }
  }, [visible]);

  const strength = evaluatePasswordStrength(password);

  const close = () => {
    if (submitting) {
      return;
    }
    onClose();
  };

  const handleGenerate = () => {
    const next = generateStrongPassword(18);
    setPassword(next);
    setConfirm(next);
    setGeneratedPreview(next);
    setCopyStatus(null);
    setFieldErrors((previous) => {
      const copy = { ...previous };
      delete copy.password;
      delete copy.confirm;
      return copy;
    });
  };

  const handleCopyGenerated = async () => {
    if (generatedPreview === null) {
      return;
    }
    setCopyStatus(await copyWithNotice(generatedPreview, '初始密码', generatedRef.current));
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) {
      return;
    }
    const cleanUsername = username.trim();
    const nextErrors: Record<string, string> = {};
    if (cleanUsername === '') {
      nextErrors.username = '请输入用户名';
    } else if (cleanUsername.length > 64) {
      nextErrors.username = '用户名最多 64 个字符';
    }
    if (password === '') {
      nextErrors.password = '请设置初始密码';
    } else if (password.length < 12 || password.length > 128) {
      nextErrors.password = '密码长度应为 12–128 个字符';
    }
    if (confirm === '') {
      nextErrors.confirm = '请再次输入密码';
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
      const created = await adminApi.createUser(cleanUsername, password, role);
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
      width={540}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      bodyStyle={{ maxHeight: '72vh', overflowY: 'auto' }}
    >
      <form onSubmit={(event) => void handleSubmit(event)} autoComplete="off" noValidate>
        <p className={styles.dialogNote}>
          密码会以 Argon2id 哈希保存，不会出现在回执、审计或日志中。用户组创建后不可修改。
        </p>

        <div className={local.fieldBlock}>
          <label className={local.fieldLabel} htmlFor="create-user-username">
            用户名
          </label>
          <Input
            id="create-user-username"
            placeholder="1–64 个字符"
            maxLength={64}
            autoComplete="off"
            spellCheck={false}
            disabled={submitting}
            value={username}
            validateStatus={fieldErrors.username === undefined ? 'default' : 'error'}
            onChange={(value) => {
              setUsername(value);
              setFieldErrors((previous) => {
                const copy = { ...previous };
                delete copy.username;
                return copy;
              });
            }}
          />
          {fieldErrors.username === undefined ? null : (
            <p className={local.fieldError} role="alert">
              {fieldErrors.username}
            </p>
          )}
        </div>

        <div className={local.fieldBlock}>
          <span className={local.fieldLabel}>用户组</span>
          <div className={local.roleGrid} role="radiogroup" aria-label="选择用户组">
            <button
              type="button"
              role="radio"
              aria-checked={role === 'user'}
              disabled={submitting}
              className={role === 'user' ? `${local.roleCard} ${local.roleCardActive}` : local.roleCard}
              onClick={() => setRole('user')}
            >
              <div className={local.roleCardHead}>
                <span className={local.roleIcon} aria-hidden="true">
                  <IconUser />
                </span>
                <span className={local.roleTitle}>普通用户</span>
              </div>
              <p className={local.roleDesc}>
                只能使用超级管理分配到本人的实例（电源、控制台与可见资源）；无法访问管理与审计页面。
              </p>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={role === 'admin'}
              disabled={submitting}
              className={role === 'admin' ? `${local.roleCard} ${local.roleCardActive}` : local.roleCard}
              onClick={() => setRole('admin')}
            >
              <div className={local.roleCardHead}>
                <span className={local.roleIcon} aria-hidden="true">
                  <IconShield />
                </span>
                <span className={local.roleTitle}>超级管理</span>
              </div>
              <p className={local.roleDesc}>
                可管理节点、插件、全部实例与账号，并使用升级/安装插件、查看操作审计与面板日志。
              </p>
            </button>
          </div>
        </div>

        <div className={local.fieldBlock}>
          <div className={local.fieldLabelRow}>
            <label className={local.fieldLabel} htmlFor="create-user-password">
              初始密码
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
            id="create-user-password"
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
            至少 12 个字符；请通过安全渠道交给该用户，创建后可随时重置。
          </p>
          {fieldErrors.password === undefined ? null : (
            <p className={local.fieldError} role="alert">
              {fieldErrors.password}
            </p>
          )}
        </div>

        <div className={local.fieldBlock}>
          <label className={local.fieldLabel} htmlFor="create-user-confirm">
            确认密码
          </label>
          <Input
            id="create-user-confirm"
            mode="password"
            placeholder="再次输入初始密码"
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
            创建账号
          </Button>
        </div>
      </form>
    </Modal>
  );
}
