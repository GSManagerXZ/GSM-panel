import { useMemo, type ReactNode } from 'react';
import { Button, Empty, Skeleton, Table, Tag } from '@douyinfe/semi-ui';
import type { AuditSummary } from '../api/admin';
import { auditActorLabel, outcomeMeta } from '../lib/audit';
import { formatChinaTime } from '../lib/format';
import { StatusDot } from './StatusDot';
import styles from '../pages/page.module.css';

interface AuditTableProps {
  items: AuditSummary[];
  loading: boolean;
  /** 管理视图显示操作者；个人活动只有本人，不重复账号列 */
  showActor: boolean;
  /** 嵌入在 Card 内时去重外层卡片阴影，避免冗余套壳 */
  embedded?: boolean;
  header?: ReactNode;
  footer?: ReactNode;
  emptyText: string;
  onOpenDetail: (auditID: number) => void;
}

/** 审计摘要表：管理页与个人中心共用，只保留契约返回的字段，不展示请求正文或凭据 */
export function AuditTable({
  items,
  loading,
  showActor,
  embedded = false,
  header,
  footer,
  emptyText,
  onOpenDetail,
}: AuditTableProps) {
  const columns = useMemo(
    () => [
      {
        title: '时间（北京时间）',
        dataIndex: 'occurredAt',
        width: 185,
        render: (_value: unknown, record: AuditSummary) => {
          const timeText = formatChinaTime(record.occurredAt);
          return (
            <span className={styles.monoNowrap} title={`发生时间（北京时间 UTC+8）：${timeText}`}>
              {timeText}
            </span>
          );
        },
      },
      {
        title: '编号',
        dataIndex: 'id',
        width: 88,
        render: (_value: unknown, record: AuditSummary) => (
          <span className={styles.mono}>#{record.id}</span>
        ),
      },
      ...(showActor
        ? [
            {
              title: '操作者',
              dataIndex: 'username',
              width: 180,
              render: (_value: unknown, record: AuditSummary) => auditActorLabel(record),
            },
          ]
        : []),
      {
        title: '操作',
        dataIndex: 'operation',
        render: (_value: unknown, record: AuditSummary) => (
          <span className={styles.cellWrap}>{record.operation}</span>
        ),
      },
      {
        title: '结果',
        dataIndex: 'outcome',
        width: 108,
        render: (_value: unknown, record: AuditSummary) => {
          const meta = outcomeMeta(record.outcome);
          return (
            <span className={styles.statusInline}>
              <StatusDot tone={meta.tone} />
              <Tag size="small" type="light" color={meta.tone}>
                {meta.label}
              </Tag>
            </span>
          );
        },
      },
      {
        title: '来源 IP',
        dataIndex: 'requesterIp',
        width: 150,
        render: (_value: unknown, record: AuditSummary) => (
          <span className={styles.monoNowrap}>
            {record.requesterIp.trim() === '' ? '—' : record.requesterIp}
          </span>
        ),
      },
      {
        title: '详情',
        width: 80,
        render: (_value: unknown, record: AuditSummary) => (
          <Button
            theme="borderless"
            size="small"
            type="primary"
            onClick={() => onOpenDetail(record.id)}
            aria-label={`查看审计 ${record.id} 的详情`}
          >
            查看
          </Button>
        ),
      },
    ],
    [onOpenDetail, showActor],
  );

  if (loading && items.length === 0) {
    return (
      <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
        <Skeleton active placeholder={<Skeleton.Paragraph rows={7} />} loading />
      </div>
    );
  }

  return (
    <div className={embedded ? styles.tableStandalone : styles.tableCard}>
      {header === undefined ? null : <div className={styles.tableCardHeader}>{header}</div>}
      <div className={styles.tableCardBody}>
        <Table
          className={
            items.length > 0
              ? `${styles.table} ${showActor ? styles.tableMin880 : styles.tableMin760}`
              : styles.table
          }
          dataSource={items}
          columns={columns}
          rowKey="id"
          loading={loading}
          pagination={false}
          size="middle"
          empty={
            <div className={styles.emptyBlock}>
              <Empty title="没有记录" description={emptyText} />
            </div>
          }
        />
      </div>
      {footer === undefined ? null : <div className={styles.tableCardFooter}>{footer}</div>}
    </div>
  );
}
