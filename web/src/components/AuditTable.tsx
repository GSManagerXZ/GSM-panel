import { useMemo } from 'react';
import { Button, Empty, Skeleton, Table, Tag } from '@douyinfe/semi-ui';
import { IconEyeOpened } from '@douyinfe/semi-icons';
import type { AuditSummary } from '../api/admin';
import { auditActorLabel, outcomeMeta } from '../lib/audit';
import { formatUtc } from '../lib/format';
import styles from '../pages/page.module.css';

interface AuditTableProps {
  items: AuditSummary[];
  loading: boolean;
  /** 管理视图显示操作者；个人活动只有本人，不重复账号列 */
  showActor: boolean;
  emptyText: string;
  /** 已在外部 .tableCard 内渲染时去掉多余外框 */
  embedded?: boolean;
  onOpenDetail: (auditID: number) => void;
}

/** 审计摘要表：管理页与个人中心共用，只保留契约返回的字段，不展示请求正文或凭据 */
export function AuditTable({
  items,
  loading,
  showActor,
  emptyText,
  embedded = false,
  onOpenDetail,
}: AuditTableProps) {
  const columns = useMemo(
    () => [
      {
        title: '时间（UTC）',
        dataIndex: 'occurredAt',
        width: 195,
        render: (_value: unknown, record: AuditSummary) => (
          <span className={`${styles.mono} ${styles.nowrap}`} title={record.occurredAt}>
            {formatUtc(record.occurredAt)}
          </span>
        ),
      },
      {
        title: '编号',
        dataIndex: 'id',
        width: 90,
        render: (_value: unknown, record: AuditSummary) => (
          <span className={`${styles.userIdTag} ${styles.mono}`}>#{record.id}</span>
        ),
      },
      ...(showActor
        ? [
            {
              title: '操作者',
              dataIndex: 'username',
              width: 180,
              render: (_value: unknown, record: AuditSummary) => (
                <span className={styles.nowrap}>{auditActorLabel(record)}</span>
              ),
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
        width: 96,
        render: (_value: unknown, record: AuditSummary) => {
          const meta = outcomeMeta(record.outcome);
          return (
            <Tag size="small" color={meta.tone}>
              {meta.label}
            </Tag>
          );
        },
      },
      {
        title: '来源 IP',
        dataIndex: 'requesterIp',
        width: 155,
        render: (_value: unknown, record: AuditSummary) => (
          <span className={`${styles.mono} ${styles.nowrap}`}>
            {record.requesterIp.trim() === '' ? '—' : record.requesterIp}
          </span>
        ),
      },
      {
        title: '详情',
        width: 92,
        render: (_value: unknown, record: AuditSummary) => (
          <Button
            theme="borderless"
            size="small"
            icon={<IconEyeOpened />}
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

  const content =
    loading && items.length === 0 ? (
      <div className={styles.skeletonBox} style={embedded ? { border: 0, borderRadius: 0 } : undefined}>
        <Skeleton active placeholder={<Skeleton.Paragraph rows={7} />} loading />
      </div>
    ) : (
      <Table
        className={styles.table}
        dataSource={items}
        columns={columns}
        rowKey="id"
        loading={loading}
        pagination={false}
        size="middle"
        empty={<Empty title="没有记录" description={emptyText} />}
      />
    );

  if (embedded) {
    return <div className={styles.tableCardBody}>{content}</div>;
  }

  return <div className={styles.tableWrap}>{content}</div>;
}
