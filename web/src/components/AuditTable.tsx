import { useMemo } from 'react';
import { Button, Empty, Skeleton, Table, Tag } from '@douyinfe/semi-ui';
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
  onOpenDetail: (auditID: number) => void;
}

/** 审计摘要表：管理页与个人中心共用，只保留契约返回的字段，不展示请求正文或凭据 */
export function AuditTable({ items, loading, showActor, emptyText, onOpenDetail }: AuditTableProps) {
  const columns = useMemo(
    () => [
      {
        title: '时间（UTC）',
        dataIndex: 'occurredAt',
        width: 170,
        render: (_value: unknown, record: AuditSummary) => (
          <span className={styles.mono} title={record.occurredAt}>
            {formatUtc(record.occurredAt)}
          </span>
        ),
      },
      {
        title: '编号',
        dataIndex: 'id',
        width: 88,
        render: (_value: unknown, record: AuditSummary) => (
          <span className={styles.mono}>{record.id}</span>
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
        width: 92,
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
        width: 150,
        render: (_value: unknown, record: AuditSummary) => (
          // 面板内部任务记录没有客户端 IP，用破折号占位，不留空单元格
          <span className={styles.mono}>
            {record.requesterIp.trim() === '' ? '—' : record.requesterIp}
          </span>
        ),
      },
      {
        title: '详情',
        width: 84,
        render: (_value: unknown, record: AuditSummary) => (
          <Button
            theme="borderless"
            size="small"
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

  return (
    <div className={styles.skeletonBox}>
      {loading && items.length === 0 ? (
        <Skeleton active placeholder={<Skeleton.Paragraph rows={7} />} loading />
      ) : (
        <Table
          dataSource={items}
          columns={columns}
          rowKey="id"
          loading={loading}
          pagination={false}
          size="middle"
          scroll={{ x: showActor ? 880 : 760 }}
          empty={<Empty title="没有记录" description={emptyText} />}
        />
      )}
    </div>
  );
}
