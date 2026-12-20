import { useCallback, useState } from 'react';
import { Button, Empty, Skeleton, Table, Tag, Typography } from '@douyinfe/semi-ui';
import { IconDownload, IconRefresh } from '@douyinfe/semi-icons';
import { adminApi, type PanelLogEntry } from '../api/admin';
import { PageHeader } from '../components/PageHeader';
import { StatusDot } from '../components/StatusDot';
import { InlineNotice } from '../components/InlineNotice';
import { useApiResource } from '../hooks/useApiResource';
import { chinaToday, formatBytes } from '../lib/format';
import styles from './page.module.css';

/**
 * 面板运行日志（超级管理）。只列出面板专用目录里仍在保留期内的
 * panel-YYYY-MM-DD.log；下载链接由服务端按北京时间日期构造并流式写出，
 * 前端不做 fetch、不显示未证实的完成状态。
 */
export function LogsPage() {
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null);
  const load = useCallback(() => adminApi.listLogs(), []);
  const resource = useApiResource(load);
  const entries = resource.data?.items ?? [];
  const today = chinaToday();
  const firstLoadFailed = resource.error !== undefined && resource.data === undefined;
  const firstLoading = !firstLoadFailed && resource.data === undefined;

  const columns = [
    {
      title: '日期（北京时间）',
      dataIndex: 'date',
      width: 210,
      render: (_value: unknown, record: PanelLogEntry) => (
        <span className={styles.dateCell}>
          {record.date === today ? <StatusDot tone="blue" pulse /> : <StatusDot tone="grey" />}
          <span className={styles.monoNowrap}>{record.date}</span>
          {record.date === today ? (
            <Tag size="small" type="light" color="blue">
              今天
            </Tag>
          ) : null}
        </span>
      ),
    },
    {
      title: '文件',
      dataIndex: 'date',
      render: (_value: unknown, record: PanelLogEntry) => (
        <span className={styles.monoNowrap}>{`panel-${record.date}.log`}</span>
      ),
    },
    {
      title: '大小',
      dataIndex: 'size',
      width: 140,
      render: (_value: unknown, record: PanelLogEntry) => (
        <span className={styles.monoNowrap} title={`${record.size} 字节`}>
          {formatBytes(record.size)}
        </span>
      ),
    },
    {
      title: '下载',
      width: 120,
      render: (_value: unknown, record: PanelLogEntry) => (
        <Typography.Text
          link={{ href: adminApi.logDownloadUrl(record.date), target: '_blank', rel: 'noopener noreferrer' }}
          icon={<IconDownload />}
          underline
          aria-label={`下载 ${record.date} 的面板日志`}
          onClick={() =>
            setDownloadNotice(
              `已向浏览器发起 ${record.date} 的日志下载。完成情况以浏览器下载列表为准；若文件已过期、被移除或校验失败，会在新标签页显示实际错误。`,
            )
          }
        >
          下载
        </Typography.Text>
      ),
    },
  ];

  return (
    <div className={styles.page}>
      <PageHeader
        title="面板日志"
        guideId="accounts-and-audit"
        badge={resource.data === undefined ? null : <span className={styles.countBadge}>{entries.length} 个文件</span>}
        description="面板自身写出的运行日志，按北京时间日期归档并受保留期限制（默认 30 个北京时间自然日）。这里不是个人活动日志、Agent 日志或系统日志。"
        actions={
          <Button icon={<IconRefresh />} loading={resource.phase === 'loading'} onClick={resource.reload}>
            刷新
          </Button>
        }
      />

      {resource.error === undefined ? null : (
        <InlineNotice
          type="danger"
          title="读取日志列表失败"
          description={`${resource.error}${resource.data === undefined ? '' : '；当前显示上一次成功读取的结果。'}`}
        />
      )}

      {firstLoadFailed ? null : firstLoading ? (
        <div className={styles.skeletonBox}>
          <Skeleton active placeholder={<Skeleton.Paragraph rows={5} />} loading />
        </div>
      ) : (
        <section className={styles.tableCard} aria-label="面板日志文件列表">
          <div className={styles.tableCardHeader}>
            <span className={styles.metaText}>
              日志按北京时间自然日切分，下载由后端流式写出，前端不整包读入内存。
            </span>
            <span className={styles.countBadge}>共 {entries.length} 个文件</span>
          </div>
          <div className={styles.tableCardBody}>
            <Table
              className={
                entries.length > 0 ? `${styles.table} ${styles.tableMin640}` : styles.table
              }
              dataSource={entries}
              columns={columns}
              rowKey="date"
              loading={resource.phase === 'loading'}
              pagination={false}
              empty={
                <div className={styles.emptyBlock}>
                  <Empty
                    title="没有日志文件"
                    description="保留期内没有可下载的 panel-YYYY-MM-DD.log，或日志目录尚未创建。"
                  />
                </div>
              }
            />
          </div>
        </section>
      )}

      <p className={styles.downloadStatus} role="status" aria-live="polite">
        {downloadNotice ??
          '下载由服务器直接写出附件，浏览器边接收边保存；当天日志以开始下载时已经写出的内容为边界。'}
      </p>
      <p className={styles.note}>
        日志内容的保留、轮转和清理由后端负责；界面不读取文件正文，也不把下载请求转成 Blob 后一次性读入内存。
      </p>
    </div>
  );
}
