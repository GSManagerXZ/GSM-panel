import { useEffect, useState } from 'react';
import { Button, Checkbox, Form, Modal } from '@douyinfe/semi-ui';
import { InlineNotice } from '../../components/InlineNotice';
import { DocsGuideButton } from '../../components/docsGuide/DocsGuideButton';
import { ApiError } from '../../api/http';
import { nodesApi, type NodeRecord } from '../../api/nodes';
import { messageOf } from '../../lib/format';
import {
  buildNodePayload,
  isUncertainNodeStatus,
  transportOf,
  type NodeDraftErrors,
} from './model';
import { normalizeDisplayHost } from './portPoolModel';
import styles from '../page.module.css';

type FormMode = 'create' | 'edit';

interface NodeFormDialogProps {
  visible: boolean;
  mode: FormMode;
  /** 编辑时的节点快照；创建为 null */
  node: NodeRecord | null;
  /** 可选弹层层级，供嵌套在向导弹窗之上时指定 */
  zIndex?: number;
  onClose: () => void;
  onSaved: (node: NodeRecord, mode: FormMode) => void;
  /** 回执不明（网络中断或 5xx）：关闭弹层、刷新名册核对，重试需手动操作 */
  onUncertain: (message: string) => void;
}

function describeErrors(errors: NodeDraftErrors): string {
  return Object.values(errors)
    .filter((value): value is string => typeof value === 'string' && value !== '')
    .join('；');
}

/**
 * 登记与编辑节点。接入令牌只在这里提交一次，编辑时留空保留；
 * 维护下线期间只允许改名称：换地址、令牌或指纹要先显式恢复连接。
 */
export function NodeFormDialog({
  visible,
  mode,
  node,
  zIndex,
  onClose,
  onSaved,
  onUncertain,
}: NodeFormDialogProps) {
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [endpoint, setEndpoint] = useState('');
  const [clearFingerprint, setClearFingerprint] = useState(false);

  useEffect(() => {
    if (visible) {
      setFailure(null);
      setSubmitting(false);
      setClearFingerprint(false);
      setEndpoint(node?.endpoint ?? '');
    }
  }, [visible, node]);

  const locked = mode === 'edit' && node?.status === 'maintenance';
  const plaintext = transportOf(endpoint).plaintext;
  const hasFingerprint = mode === 'edit' && node !== null && (node.fingerprint ?? '') !== '';

  const close = () => {
    if (!submitting) {
      onClose();
    }
  };

  const handleSubmit = async (values: Record<string, unknown>) => {
    if (submitting) {
      return;
    }
    if (mode === 'edit' && node === null) {
      setFailure('缺少要编辑的节点标识，请关闭后从名册重新打开。');
      return;
    }
    const build = buildNodePayload(
      {
        name: String(values.name ?? ''),
        endpoint: String(values.endpoint ?? ''),
        token: String(values.token ?? ''),
        fingerprint: String(values.fingerprint ?? ''),
        clearFingerprint,
        displayHost: String(values.displayHost ?? ''),
        originalDisplayHost: node?.displayHost ?? '',
      },
      mode,
    );
    if (!build.ok) {
      setFailure(describeErrors(build.errors));
      return;
    }

    setSubmitting(true);
    setFailure(null);
    try {
      const payload = build.payload;
      const saved =
        mode === 'create'
          ? await nodesApi.create({
              name: payload.name,
              endpoint: payload.endpoint,
              token: payload.token ?? '',
              fingerprint: payload.fingerprint,
              ...(payload.displayHost === undefined ? {} : { displayHost: payload.displayHost }),
            })
          : await nodesApi.update(node?.id ?? '', payload);
      onSaved(saved, mode);
    } catch (error: unknown) {
      const text = `${mode === 'create' ? '登记节点' : '保存节点'}失败：${messageOf(error)}`;
      if (error instanceof ApiError && isUncertainNodeStatus(error.status)) {
        onUncertain(text);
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
      zIndex={zIndex}
      title={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span>{mode === 'create' ? '登记节点' : '编辑接入信息'}</span>
          <DocsGuideButton articleId="add-node" variant="icon" tooltipZIndex={(zIndex ?? 1000) + 60} />
        </span>
      }
      onCancel={close}
      footer={null}
      maskClosable={false}
      closeOnEsc={!submitting}
      closable={!submitting}
      width={560}
      style={{ maxWidth: 'calc(100vw - 32px)' }}
      bodyStyle={{ maxHeight: '72vh', overflowY: 'auto' }}
    >
      <Form
        key={`${mode}:${node?.id ?? 'new'}:${visible ? 'open' : 'closed'}`}
        layout="vertical"
        autoComplete="off"
        autoScrollToError
        initValues={{
          name: node?.name ?? '',
          endpoint: node?.endpoint ?? '',
          displayHost: node?.displayHost ?? '',
          token: '',
          fingerprint: '',
        }}
        onSubmit={handleSubmit}
        onSubmitFail={() => setFailure('请先按提示修正表单内容。')}
      >
        <p className={styles.dialogNote}>
          地址、令牌和证书指纹来自节点安装器的接入信息。面板会先按该地址拨号并核对节点 ID，
          成功后才保存登记；接口不会回显令牌。
        </p>

        {locked ? (
          <InlineNotice
            type="info"
            description="节点处于维护下线，仅可修改名称；更换地址、令牌或证书指纹请先恢复连接。"
          />
        ) : null}

        {plaintext ? (
          <InlineNotice
            type="warning"
            description="该地址使用明文 h2c，令牌与操作内容在网络中明文传输。仅当节点显式启用明文时使用。"
          />
        ) : null}

        <Form.Input
          field="name"
          label="节点名称"
          placeholder="例如 机房-A"
          autoComplete="off"
          spellCheck={false}
          validator={(value: string) => {
            const name = (value ?? '').trim();
            if (name === '') {
              return '请填写节点名称';
            }
            if (Array.from(name).length > 64) {
              return '节点名称最多 64 个字符';
            }
            if (/[\u0000-\u001F\u007F-\u009F]/.test(name)) {
              return '节点名称不能包含控制字符';
            }
            return '';
          }}
          extraText="只在本面板内使用，不影响节点自身标识。"
        />
        <Form.Input
          field="endpoint"
          label="接入地址"
          placeholder="https://192.0.2.10:9443"
          disabled={locked}
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          onChange={(value: string) => setEndpoint(value)}
          rules={[
            { required: true, message: '请填写节点接入地址' },
            {
              pattern: /^https?:\/\/\S+$/i,
              message: '地址必须以 http:// 或 https:// 开头，且不能包含空格',
            },
          ]}
          extraText="默认 HTTPS，校验系统信任或指定指纹；显式 http:// 使用明文 h2c。换地址或凭据时会按原节点 ID 核对身份。"
        />
        <Form.Input
          field="token"
          label="接入令牌"
          mode="password"
          placeholder={mode === 'create' ? '安装器给出的节点令牌' : '留空保留现有令牌'}
          disabled={locked}
          autoComplete="off"
          spellCheck={false}
          rules={mode === 'create' ? [{ required: true, message: '请填写安装器提供的节点令牌' }] : []}
          extraText={
            mode === 'create'
              ? '只提交给面板后端；登记后不再回显，也不能从接口读回。'
              : '留空表示保留现有令牌；填写则替换。令牌只提交给面板后端。'
          }
        />
        <Form.Input
          field="displayHost"
          label="对外显示地址（可选）"
          placeholder="例如 game.example.com 或 203.0.113.10"
          disabled={locked}
          autoComplete="off"
          spellCheck={false}
          validator={(value: string) => normalizeDisplayHost(value ?? '').error ?? ''}
          extraText="用于显示实例连接地址，也用于跨节点克隆时由目标节点直连源节点：只填主机名或 IP，不要带 http://、路径或端口。留空时回退使用节点接入地址的主机；直连沿用原 Agent 管理协议与端口。不改变面板接入、TLS 校验或普通文件代理。"
        />
        <Form.Input
          field="fingerprint"
          label="证书指纹（可选）"
          placeholder="安装器给出的 SHA-256 指纹"
          disabled={locked || clearFingerprint}
          autoComplete="off"
          spellCheck={false}
          extraText="留空表示校验系统信任；编辑时留空保留原指纹，需要删除请勾选下方选项。"
        />
        {hasFingerprint ? (
          <Checkbox
            checked={clearFingerprint}
            disabled={locked}
            onChange={(event) => setClearFingerprint(Boolean(event.target.checked))}
          >
            清除已有指纹（改为校验系统信任）
          </Checkbox>
        ) : null}

        {failure === null ? null : (
          <InlineNotice
            type="danger"
            description={failure}
          />
        )}

        <div className={styles.dialogActions}>
          <Button htmlType="button" disabled={submitting} onClick={close}>
            取消
          </Button>
          <Button htmlType="submit" theme="solid" type="primary" loading={submitting}>
            {mode === 'create' ? '登记节点' : '保存修改'}
          </Button>
        </div>
      </Form>
    </Modal>
  );
}
