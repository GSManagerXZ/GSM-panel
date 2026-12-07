import { useEffect, useState } from 'react';
import { Banner, Button, Form, Modal, Radio, Toast } from '@douyinfe/semi-ui';
import { ApiError } from '../../api/http';
import { adminApi, type Role, type UserSummary } from '../../api/admin';
import { messageOf } from '../../lib/format';
import { roleLabel } from '../../status/labels';
import styles from '../page.module.css';

interface CreateUserDialogProps {
  visible: boolean;
  onClose: () => void;
  onCreated: (user: UserSummary) => void;
  /** 请求结果不确定（网络中断或 5xx）：关闭弹层并刷新列表核对，不自动重试 */
  onUncertain: (message: string) => void;
}

interface FormValues {
  username?: string;
  role?: Role;
  password?: string;
  confirm?: string;
}

/** 超级管理与普通用户都在这里创建，默认普通用户；用户组创建后不再修改 */
export function CreateUserDialog({ visible, onClose, onCreated, onUncertain }: CreateUserDialogProps) {
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    if (visible) {
      setFailure(null);
    }
  }, [visible]);

  const close = () => {
    if (submitting) {
      return;
    }
    onClose();
  };

  const handleSubmit = async (values: Record<string, unknown>) => {
    if (submitting) {
      return;
    }
    const formValues = values as FormValues;
    const username = (formValues.username ?? '').trim();
    const password = formValues.password ?? '';
    const role = formValues.role;
    if (username === '' || password === '') {
      setFailure('用户名和密码都必须填写。');
      return;
    }
    if (role !== 'admin' && role !== 'user') {
      setFailure('请选择用户组后再提交。');
      return;
    }

    setSubmitting(true);
    setFailure(null);
    try {
      const created = await adminApi.createUser(username, password, role);
      // 回执按服务端实际返回的角色写，不拿弹层里选的值代替结果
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
      width={520}
    >
      <Form
        layout="vertical"
        autoComplete="off"
        onSubmit={handleSubmit}
        onSubmitFail={() => setFailure('请先按提示修正表单内容。')}
      >
        <p className={styles.dialogNote}>
          密码会以 Argon2id 哈希保存，不会出现在回执、审计或日志中。
        </p>
        <Form.Input
          field="username"
          label="用户名"
          placeholder="1–64 个字符"
          maxLength={64}
          autoComplete="off"
          spellCheck={false}
          rules={[
            { required: true, message: '请输入用户名' },
            { max: 64, message: '用户名最多 64 个字符' },
          ]}
        />
        <Form.RadioGroup
          field="role"
          label="用户组"
          initValue="user"
          type="button"
          extraText="超级管理可管理账号，并查看操作审计、面板日志与面板设置；普通用户只能使用分配到自己的实例。创建后不能修改用户组。"
        >
          <Radio value="admin">超级管理</Radio>
          <Radio value="user">普通用户</Radio>
        </Form.RadioGroup>
        <Form.Input
          field="password"
          label="初始密码"
          mode="password"
          placeholder="12–128 个字符"
          maxLength={128}
          autoComplete="off"
          extraText="至少 12 个字符；请通过安全渠道交给该用户，创建后可随时重置。"
          rules={[
            { required: true, message: '请设置初始密码' },
            { min: 12, max: 128, message: '密码长度应为 12–128 个字符' },
          ]}
        />
        <Form.Input
          field="confirm"
          label="确认密码"
          mode="password"
          placeholder="再次输入初始密码"
          maxLength={128}
          autoComplete="off"
          validator={(value: string, values: Record<string, any>) => {
            if (value === undefined || value === '') {
              return '请再次输入密码';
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
            创建账号
          </Button>
        </div>
      </Form>
    </Modal>
  );
}
