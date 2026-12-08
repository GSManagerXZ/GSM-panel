import { useCallback, useState } from 'react';
import { Banner, Button, Empty, Skeleton, Table, Tag } from '@douyinfe/semi-ui';
import { IconDownload, IconFile, IconRefresh } from '@douyinfe/semi-icons';
import { adminApi, type PanelLogEntry } from '../api/admin';
import { PageHeader } from '../components/PageHeader';
import { useApiResource } from '../hooks/useApiResource';
import { formatBytes, utcToday } from '../lib/format';
import styles from './page.module.css';

/**
 * 面板运行日志（超级管理）。只列出面板专用目录里仍在保留期内的
 * panel-YYYY-MM-DD.log；下载链接由服务端按 UTC 日期构造并流式写出，
 * 前端不做 fetch、不显示未证实的完成状态。
 */
export function LogsPage() {
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null);
  const load = useCallback(() => adminApi.listLogs(), []);
  const resource = useApiResource(load);
  const entries = resource.data?.items ?? [];
  const today = utcToday();
  const firstLoadFailed = resource.error !== undefined && resource.data === undefined;
  const firstLoading = !firstLoadFailed && resource.data === undefined;

  const totalSize = entries.reduce((sum, item) => sum + item.size, 0);

  const columns = [
    {
      title: '归档日期（UTC）',
      dataIndex: 'date',
      width: 210,
      render: (_value: unknown, record: PanelLogEntry) => (
        <span className={styles.dateCell}>
          <span className={`${styles.mono} ${styles.nowrap}`}>{record.date}</span>
          {record.date === today ? (
            <Tag size="small" color="blue">
              今天
            </Tag>
          ) : null}
        </span>
      ),
    },
    {
      title: '日志文件',
      dataIndex: 'date',
      render: (_value: unknown, record: PanelLogEntry) => (
        <span className={styles.fileCell}>
          <IconFile className={styles.fileCellIcon} aria-hidden="true" />
          <span className={`${styles.mono} ${styles.nowrap}`}>{`panel-${record.date}.log`}</span>
        </span>
      ),
    },
    {
      title: '体积',
      dataIndex: 'size',
      width: 150,
      render: (_value: unknown, record: PanelLogEntry) => (
        <span className={`${styles.mono} ${styles.nowrap}`} title={`${record.size} 字节`}>
          {formatBytes(record.size)}
        </span>
      ),
    },
    {
      title: '下载',
      width: 140,
      render: (_value: unknown, record: PanelLogEntry) => (
        <a
          className={`${styles.downloadLinkBtn} ${styles.downloadLinkSm}`}
          href={adminApi.logDownloadUrl(record.date)}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`下载 ${record.date} 的面板日志`}
          onClick={() =>
            setDownloadNotice(
              `已向浏览器发起 ${record.date} 的日志下载。完成情况以浏览器下载列表为准；若文件已过期、被移除或校验失败，会在新标签页显示实际错误。`,
            )
          }
        >
          <IconDownload aria-hidden="true" />
          下载
        </a>
      ),
    },
  ];

  return (
    <div className={styles.page}>
      <PageHeader
        title="面板日志"
        icon={<IconFile />}
        badge={
          <Tag size="small" type="ghost" color="grey">
            默认保留 30 个 UTC 日
          </Tag>
        }
        description="面板进程自身写出的运行日志，按 UTC 日期归档并受保留期限制。不包含个人活动日志、Agent 节点日志或宿主系统日志。"
        actions={
          <Button icon={<IconRefresh />} loading={resource.phase === 'loading'} onClick={resource.reload}>
            刷新
          </Button>
        }
      />

      {resource.error === undefined ? null : (
        <Banner
          type="danger"
          fullMode={false}
          bordered
          icon={null}
          title="读取日志列表失败"
          description={`${resource.error}${resource.data === undefined ? '' : '；当前显示上一次成功读取的结果。'}`}
        />
      )}

      {firstLoadFailed ? null : (
        <section className={styles.tableCard} aria-label="面板日志文件列表">
          <div className={styles.tableCardHead}>
            <div className={styles.summaryRow}>
              <span className={styles.summaryChip}>
                可下载归档 <b>{entries.length}</b> 份
              </span>
              {entries.length > 0 ? (
                <span className={styles.summaryChip}>
                  合计 <b className={styles.mono}>{formatBytes(totalSize)}</b>
                </span>
              ) : null}
            </div>
            <span className={styles.metaText}>当前 UTC 日期：{today}</span>
          </div>

          <div className={styles.tableCardBody}>
            {firstLoading ? (
              <div className={styles.skeletonBox} style={{ border: 0, borderRadius: 0 }}>
                <Skeleton active placeholder={<Skeleton.Paragraph rows={5} />} loading />
              </div>
            ) : (
              <Table
                className={styles.table}
                dataSource={entries}
                columns={columns}
                rowKey="date"
                loading={resource.phase === 'loading'}
                pagination={false}
                empty={
                  <Empty
                    title="没有日志文件"
                    description="保留期内没有可下载的 panel-YYYY-MM-DD.log，或日志目录尚未创建。"
                  />
                }
              />
            )}
          </div>
        </section>
      )}

      <div className={styles.footerStrip}>
        <p className={styles.downloadStatus} role="status" aria-live="polite">
          {downloadNotice ??
            '下载由服务器直接流式写出附件，浏览器边接收边保存；当天日志以开始下载时已落盘的内容为边界。'}
        </p>
        <p className={styles.note}>
          日志内容的保留、轮转和清理由后端负责；界面不读取文件正文，也不把下载请求转成 Blob 后一次性读入内存。
        </p>
      </div>
    </div>
  );
}
