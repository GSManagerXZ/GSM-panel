import { useCallback } from 'react';
import { Button, Descriptions, Modal, Skeleton, Tag, Typography } from '@douyinfe/semi-ui';
import { IconRefresh } from '@douyinfe/semi-icons';
import { adminApi, type AuditDetail } from '../api/admin';
import { useApiResource } from '../hooks/useApiResource';
import { auditActorLabel, outcomeMeta, transportLabel } from '../lib/audit';
import { formatChinaTime } from '../lib/format';
import { StatusDot } from './StatusDot';
import { InlineNotice } from './InlineNotice';
import styles from '../pages/page.module.css';

interface AuditDetailBodyProps {
  auditID: number;
  variant: 'admin' | 'self';
}

function AuditDetailBody({ auditID, variant }: AuditDetailBodyProps) {
  const load = useCallback(
    () => (variant === 'admin' ? adminApi.getAudit(auditID) : adminApi.getMyAudit(auditID)),
    [auditID, variant],
  );
  const resource = useApiResource(load);
  const detail = resource.data;

  if (resource.phase === 'loading' && detail === undefined) {
    return <Skeleton active placeholder={<Skeleton.Paragraph rows={8} />} loading />;
  }

  if (resource.error !== undefined || detail === undefined) {
    return (
      <div className={styles.stack}>
        <InlineNotice
          type="danger"
          title={`读取审计 #${auditID} 失败`}
          description={resource.error ?? '接口没有返回详情内容。'}
        />
        <Typography.Text type="secondary">未能加载审计详情，请重试。</Typography.Text>
        <div className={styles.actions}>
          <Button icon={<IconRefresh />} loading={resource.phase === 'loading'} onClick={resource.reload}>
            重试
          </Button>
        </div>
      </div>
    );
  }

  return <AuditDetailFacts detail={detail} variant={variant} />;
}

function AuditDetailFacts({ detail, variant }: { detail: AuditDetail; variant: 'admin' | 'self' }) {
  const request = detail.request;
  const meta = outcomeMeta(request.outcome);
  const isInternal = detail.transport === 'internal';
  const facts = [
    { key: '编号', value: <span className={styles.mono}>#{request.id}</span> },
    { key: '时间（北京时间）', value: <span className={styles.mono}>{formatChinaTime(request.occurredAt)}</span> },
    { key: '操作者', value: auditActorLabel(request) },
    {
      key: '来源 IP',
      value: isInternal ? (
        <Typography.Text type="secondary">不适用（面板内部操作）</Typography.Text>
      ) : (
        <span className={styles.mono}>{request.requesterIp}</span>
      ),
    },
    { key: '操作', value: request.operation },
    {
      key: '结果',
      value: (
        <span className={styles.statusInline}>
          <StatusDot tone={meta.tone} />
          <Tag size="small" type="light" color={meta.tone}>
            {meta.label}
          </Tag>
        </span>
      ),
    },
    { key: '传输', value: transportLabel(detail.transport) },
    ...(isInternal
      ? []
      : [
          { key: '方法', value: <span className={styles.mono}>{detail.method}</span> },
          {
            key: '路由模板',
            value: <span className={`${styles.mono} ${styles.wrapAny}`}>{detail.route}</span>,
          },
          {
            key: 'HTTP 状态',
            value:
              detail.status === 0 ? (
                <span>0（取消时尚未写出响应）</span>
              ) : (
                <span className={styles.mono}>{detail.status}</span>
              ),
          },
        ]),
    { key: '耗时', value: <span className={styles.mono}>{`${detail.durationMs} ms`}</span> },
    {
      key: '对象编号',
      value:
        detail.targetId === undefined || detail.targetId === '' ? (
          <Typography.Text type="secondary">未记录</Typography.Text>
        ) : (
          <span className={`${styles.mono} ${styles.wrapAny}`}>{detail.targetId}</span>
        ),
    },
  ];

  const note =
    variant === 'self'
      ? '这里只返回你本人的审计记录，不包含其他账号或未认证请求。'
      : isInternal
        ? '面板内部操作没有 HTTP 请求，详情只包含审计摘要；导出使用与列表相同的筛选和保留策略。'
        : '详情只包含审计摘要与路由模板，不返回原始请求、响应或凭据；导出使用与列表相同的筛选和保留策略。';

  return (
    <div className={styles.stack}>
      <Descriptions align="left" data={facts} />
      <p className={styles.note}>{note}</p>
    </div>
  );
}

interface AuditDetailModalProps {
  auditID: number | null;
  variant: 'admin' | 'self';
  onClose: () => void;
}

/** 审计详情弹层：每次打开按编号重新读取，不缓存正文 */
export function AuditDetailModal({ auditID, variant, onClose }: AuditDetailModalProps) {
  return (
    <Modal
      visible={auditID !== null}
      title={auditID === null ? '审计详情' : `审计详情 #${auditID}`}
      width="min(620px, calc(100vw - 24px))"
      bodyStyle={{ maxHeight: '68vh', overflowY: 'auto' }}
      onCancel={onClose}
      footer={<Button onClick={onClose}>关闭</Button>}
    >
      {auditID === null ? null : <AuditDetailBody key={auditID} auditID={auditID} variant={variant} />}
    </Modal>
  );
}
