import { useCallback, useState } from 'react';
import { Banner, Button, DatePicker, InputNumber, Tag, Typography } from '@douyinfe/semi-ui';
import { IconDownload, IconFilter, IconHistory, IconRefresh } from '@douyinfe/semi-icons';
import { PAGE_LIMIT, adminApi } from '../api/admin';
import { AuditDetailModal } from '../components/AuditDetailModal';
import { AuditTable } from '../components/AuditTable';
import { PageHeader } from '../components/PageHeader';
import { useApiResource } from '../hooks/useApiResource';
import { dateFromPicker, formatUtc, isoFromDate } from '../lib/format';
import styles from './page.module.css';

interface AppliedFilters {
  userId?: number;
  from?: Date;
  to?: Date;
}

function filterSummary(filters: AppliedFilters): string {
  const parts = [
    filters.userId === undefined ? '全部用户（含未认证记录）' : `用户 #${filters.userId}`,
    filters.from === undefined ? '不限开始时间' : `开始 ${formatUtc(isoFromDate(filters.from))}（含）`,
    filters.to === undefined ? '不限结束时间' : `结束 ${formatUtc(isoFromDate(filters.to))}（不含）`,
  ];
  return parts.join(' · ');
}

/**
 * 操作审计（超级管理）。列表与导出使用同一组已应用筛选；
 * 导出不带分页，由浏览器直接接收服务端流式附件，不在前端读成 Blob。
 */
export function AuditPage() {
  const [userIdDraft, setUserIdDraft] = useState<number | undefined>(undefined);
  const [fromDraft, setFromDraft] = useState<Date | undefined>(undefined);
  const [toDraft, setToDraft] = useState<Date | undefined>(undefined);
  const [applied, setApplied] = useState<AppliedFilters>({});
  const [cursor, setCursor] = useState<number | undefined>(undefined);
  const [formError, setFormError] = useState<string | null>(null);
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null);
  const [detailID, setDetailID] = useState<number | null>(null);

  const appliedFrom = isoFromDate(applied.from);
  const appliedTo = isoFromDate(applied.to);
  const queryKey = `${applied.userId ?? ''}|${appliedFrom ?? ''}|${appliedTo ?? ''}|${cursor ?? ''}`;
  const load = useCallback(
    () =>
      adminApi.listAudit({
        userId: applied.userId,
        from: appliedFrom,
        to: appliedTo,
        before: cursor,
        limit: PAGE_LIMIT,
      }),
    [applied.userId, appliedFrom, appliedTo, cursor],
  );
  const resource = useApiResource(load, queryKey);
  const page = resource.dataKey === queryKey ? resource.data : undefined;
  const entries = page?.items ?? [];
  const nextBefore = page?.nextBefore;
  const exportUrl = adminApi.auditExportUrl({
    userId: applied.userId,
    from: appliedFrom,
    to: appliedTo,
  });

  const dirty =
    (userIdDraft ?? null) !== (applied.userId ?? null) ||
    (fromDraft?.getTime() ?? null) !== (applied.from?.getTime() ?? null) ||
    (toDraft?.getTime() ?? null) !== (applied.to?.getTime() ?? null);
  const hasFilters = applied.userId !== undefined || applied.from !== undefined || applied.to !== undefined;
  const firstLoadFailed = resource.error !== undefined && page === undefined;

  const applyFilters = () => {
    if (userIdDraft !== undefined && (!Number.isInteger(userIdDraft) || userIdDraft < 1)) {
      setFormError('用户 ID 必须是正整数。');
      return;
    }
    if (fromDraft !== undefined && toDraft !== undefined && fromDraft.getTime() >= toDraft.getTime()) {
      setFormError('开始时间必须早于结束时间；结束时间不包含该时刻。');
      return;
    }
    setFormError(null);
    setApplied({ userId: userIdDraft, from: fromDraft, to: toDraft });
    setCursor(undefined);
  };

  const resetFilters = () => {
    setUserIdDraft(undefined);
    setFromDraft(undefined);
    setToDraft(undefined);
    setFormError(null);
    setApplied({});
    setCursor(undefined);
  };

  const describeDownload = () => {
    setDownloadNotice(
      '已向浏览器发起导出请求，使用最近一次应用的筛选且不含分页。完成情况以浏览器下载列表为准；若服务器拒绝或出错，会在新标签页显示实际错误。',
    );
  };

  return (
    <div className={styles.page}>
      <PageHeader
        title="操作审计"
        icon={<IconHistory />}
        badge={
          <Tag size="small" type="ghost" color="grey">
            UTC · 编号降序
          </Tag>
        }
        description="查询所有账号及未认证请求的操作审计记录；详情仅含摘要与路由模板，不保存原始请求、响应或凭据。"
        actions={
          <>
            <a
              className={styles.downloadLinkBtn}
              href={exportUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={describeDownload}
            >
              <IconDownload aria-hidden="true" />
              导出 JSON Lines
            </a>
            <Button icon={<IconRefresh />} loading={resource.phase === 'loading'} onClick={resource.reload}>
              刷新
            </Button>
          </>
        }
      />

      {resource.error === undefined ? null : (
        <Banner
          type="danger"
          fullMode={false}
          bordered
          icon={null}
          title="读取审计列表失败"
          description={`${resource.error}${page === undefined ? '' : '；当前显示该筛选与页码上一次成功读取的结果，可刷新重试。'}`}
        />
      )}

      {firstLoadFailed ? (
        <div className={styles.actions}>
          <Button icon={<IconRefresh />} onClick={resource.reload}>
            重试当前读取
          </Button>
          {cursor === undefined ? null : (
            <Button theme="borderless" onClick={() => setCursor(undefined)}>
              回到最新
            </Button>
          )}
        </div>
      ) : null}

      <section className={styles.filterPanel} aria-label="审计筛选">
        <div className={styles.filterGrid}>
          <label className={styles.filterField}>
            <span className={styles.filterLabel}>用户 ID</span>
            <InputNumber
              min={1}
              precision={0}
              hideButtons
              showClear
              placeholder="全部用户"
              value={userIdDraft}
              onChange={(value) => setUserIdDraft(typeof value === 'number' ? value : undefined)}
            />
          </label>
          <label className={styles.filterField}>
            <span className={styles.filterLabel}>开始时间（含）</span>
            <DatePicker
              type="dateTime"
              format="yyyy-MM-dd HH:mm:ss"
              placeholder="不限"
              showClear
              value={fromDraft}
              className={styles.datePicker}
              onChange={(value) => setFromDraft(dateFromPicker(value))}
            />
          </label>
          <label className={styles.filterField}>
            <span className={styles.filterLabel}>结束时间（不含）</span>
            <DatePicker
              type="dateTime"
              format="yyyy-MM-dd HH:mm:ss"
              placeholder="不限"
              showClear
              value={toDraft}
              className={styles.datePicker}
              onChange={(value) => setToDraft(dateFromPicker(value))}
            />
          </label>
          <div className={styles.filterActions}>
            <Button icon={<IconFilter />} theme="solid" type="primary" onClick={applyFilters}>
              应用筛选
            </Button>
            <Button theme="borderless" onClick={resetFilters}>
              清除
            </Button>
          </div>
        </div>

        <p className={styles.note}>
          时间按浏览器本地时区选择，提交时换算为 UTC 的 RFC 3339；开始时间包含该时刻，结束时间不包含该时刻。
        </p>

        {formError === null ? null : (
          <p className={styles.fieldError} role="alert">
            {formError}
          </p>
        )}
      </section>

      {firstLoadFailed ? null : (
        <section className={styles.tableCard} aria-label="审计记录表">
          <div className={styles.tableCardHead}>
            <div className={styles.toolbarGroup}>
              <span className={styles.metaText}>当前筛选：{filterSummary(applied)}</span>
              {hasFilters ? (
                <Tag size="small" color="blue">
                  已筛选
                </Tag>
              ) : null}
              {dirty ? (
                <Typography.Text type="warning" size="small">
                  筛选条件有未应用修改；导出使用已应用条件
                </Typography.Text>
              ) : null}
            </div>
            {page === undefined ? null : (
              <span className={styles.summaryChip}>
                本页 <b>{entries.length}</b> 条
              </span>
            )}
          </div>

          <AuditTable
            embedded
            items={entries}
            loading={page === undefined || resource.phase === 'loading'}
            showActor
            emptyText="当前筛选下没有审计记录。可以清除时间范围或用户 ID 后重试。"
            onOpenDetail={setDetailID}
          />

          <div className={styles.tableCardFooter}>
            <span className={styles.metaText}>
              {nextBefore === undefined ? '已到末页' : '还有更早的审计记录'} · 每页 {PAGE_LIMIT} 条
            </span>
            <div className={styles.actions}>
              {nextBefore === undefined ? null : (
                <Button size="small" onClick={() => setCursor(nextBefore)}>
                  下一页
                </Button>
              )}
              {cursor === undefined ? null : (
                <Button size="small" theme="borderless" onClick={() => setCursor(undefined)}>
                  回到最新
                </Button>
              )}
            </div>
          </div>
        </section>
      )}

      <div className={styles.footerStrip}>
        <p className={styles.downloadStatus} role="status" aria-live="polite">
          {downloadNotice ?? '导出为 UTF-8 JSON Lines 流式附件，按编号降序；数据量过大时请缩小时间范围后重试。'}
        </p>
      </div>

      <AuditDetailModal auditID={detailID} variant="admin" onClose={() => setDetailID(null)} />
    </div>
  );
}
