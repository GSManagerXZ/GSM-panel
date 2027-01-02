import { useEffect, useState } from 'react';
import { Button, Input, Modal, Select, TextArea } from '@douyinfe/semi-ui';
import { InlineNotice } from '../../components/InlineNotice';
import type { NodeRecord } from '../../api/nodes';

export interface TemplateNameDialogProps {
  visible: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  initialName?: string;
  nodes?: NodeRecord[];
  initialNodeId?: string;
  requireNode?: boolean;
  onCancel: () => void;
  onSubmit: (value: { name: string; description: string; nodeId?: string }) => Promise<string | null>;
}

/** 模板名与说明的受控弹窗：错误留在窗内，提交中禁止关闭。 */
export function TemplateNameDialog({
  visible,
  title,
  description,
  confirmLabel,
  initialName = '',
  nodes = [],
  initialNodeId = '',
  requireNode = false,
  onCancel,
  onSubmit,
}: TemplateNameDialogProps) {
  const [name, setName] = useState(initialName);
  const [detail, setDetail] = useState('');
  const [nodeId, setNodeId] = useState(initialNodeId);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!visible) return;
    setName(initialName);
    setDetail('');
    setNodeId(initialNodeId);
    setError(null);
    setBusy(false);
  }, [visible, initialName, initialNodeId]);

  const submit = async () => {
    if (busy) return;
    const trimmed = name.trim();
    if (trimmed === '') {
      setError('请填写模板名称。');
      return;
    }
    if (requireNode && nodeId === '') {
      setError('请选择模板所在节点。');
      return;
    }
    setBusy(true);
    setError(null);
    const failure = await onSubmit({ name: trimmed, description: detail.trim(), ...(nodeId === '' ? {} : { nodeId }) });
    setBusy(false);
    if (failure !== null) setError(failure);
  };

  return (
    <Modal
      visible={visible}
      title={title}
      width={520}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      maskClosable={false}
      closable={!busy}
      closeOnEsc={!busy}
      onCancel={() => { if (!busy) onCancel(); }}
      footer={
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
          <Button disabled={busy} onClick={onCancel}>取消</Button>
          <Button theme="solid" type="primary" loading={busy} onClick={() => void submit()}>{confirmLabel}</Button>
        </div>
      }
    >
      <p style={{ color: 'var(--semi-color-text-2)', marginTop: 0 }}>{description}</p>
      {requireNode ? (
        <label style={{ display: 'block', marginBottom: 14 }}>
          <span style={{ display: 'block', marginBottom: 6 }}>节点</span>
          <Select
            style={{ width: '100%' }}
            value={nodeId === '' ? undefined : nodeId}
            disabled={busy}
            placeholder="选择已登记节点"
            optionList={nodes.map((node) => ({ value: node.id, label: `${node.name}（${node.id}）` }))}
            onChange={(value) => setNodeId(String(value ?? ''))}
            aria-label="模板所在节点"
          />
        </label>
      ) : null}
      <label style={{ display: 'block', marginBottom: 14 }}>
        <span style={{ display: 'block', marginBottom: 6 }}>模板名称</span>
        <Input
          value={name}
          disabled={busy}
          maxLength={64}
          placeholder="例如 原版生存基础模板"
          onChange={(value) => { setName(value); setError(null); }}
          aria-label="模板名称"
        />
      </label>
      <label style={{ display: 'block' }}>
        <span style={{ display: 'block', marginBottom: 6 }}>说明（可选）</span>
        <TextArea
          value={detail}
          disabled={busy}
          rows={3}
          maxLength={500}
          placeholder="记录适用场景或需要保留的配置"
          onChange={(value) => setDetail(value)}
          aria-label="模板说明"
        />
      </label>
      {error === null ? null : (
        <div style={{ marginTop: 12 }} role="alert">
          <InlineNotice type="danger" description={error} />
        </div>
      )}
    </Modal>
  );
}
