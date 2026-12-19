import { useCallback, useState } from 'react';
import {
  Button,
  DatePicker,
  InputNumber,
  Typography,
} from '@douyinfe/semi-ui';
import { IconDownload, IconRefresh } from '@douyinfe/semi-icons';
import { PAGE_LIMIT, adminApi } from '../api/admin';
import { AuditDetailModal } from '../components/AuditDetailModal';
import { AuditTable } from '../components/AuditTable';
import { PageHeader } from '../components/PageHeader';
import { InlineNotice } from '../components/InlineNotice';
import { useApiResource } from '../hooks/useApiResource';
import { beijingWallClockToIso, dateFromPicker, formatChinaTime } from '../lib/format';
import styles from './page.module.css';

interface AppliedFilters {
  userId?: number;
  from?: Date;
  to?: Date;
}

function filterSummary(filters: AppliedFilters): string {
  const parts = [
    filters.userId === undefined ? '全部用户（含未认证记录）' : `用户 #${filters.userId}`,
    filters.from === undefined
      ? '不限开始时间'
      : `开始 ${formatChinaTime(beijingWallClockToIso(filters.from))}（含，北京时间）`,
    filters.to === undefined
      ? '不限结束时间'
      : `结束 ${formatChinaTime(beijingWallClockToIso(filters.to))}（不含，北京时间）`,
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

  const appliedFrom = applied.from === undefined ? undefined : beijingWallClockToIso(applied.from);
  const appliedTo = applied.to === undefined ? undefined : beijingWallClockToIso(applied.to);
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
  const firstLoadFailed = resource.error !== undefined && page === undefined;

  const applyFilters = () => {
    if (userIdDraft !== undefined && (!Number.isInteger(userIdDraft) || userIdDraft < 1)) {
      setFormError('用户 ID 必须是正整数。');
      return;
    }
    if (
      fromDraft !== undefined &&
      toDraft !== undefined &&
      Date.parse(beijingWallClockToIso(fromDraft)) >= Date.parse(beijingWallClockToIso(toDraft))
    ) {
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
        guideId="accounts-and-audit"
        badge={page === undefined ? null : <span className={styles.countBadge}>本页 {entries.length} 条</span>}
        description="查询所有账号的操作记录，包含未认证请求。列表按编号降序；详情不包含原始请求、响应或凭据。"
        actions={
          <Button icon={<IconRefresh />} loading={resource.phase === 'loading'} onClick={resource.reload}>
            刷新
          </Button>
        }
      />

      {resource.error === undefined ? null : (
        <InlineNotice
          type="danger"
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
            <span className={styles.filterLabel}>开始时间（北京时间，含）</span>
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
            <span className={styles.filterLabel}>结束时间（北京时间，不含）</span>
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
            <Button theme="solid" type="primary" onClick={applyFilters}>
              应用筛选
            </Button>
            <Button theme="borderless" onClick={resetFilters}>
              清除筛选
            </Button>
          </div>
        </div>
        <p className={styles.note}>
          筛选时间按北京时间（UTC+8）选择，提交时换算为对应的 UTC 时刻；列表、详情与已应用筛选摘要按北京时间显示。开始时间包含该时刻，结束时间不包含该时刻。
        </p>
        {formError === null ? null : (
          <p className={styles.fieldError} role="alert">
            {formError}
          </p>
        )}
      </section>

      {firstLoadFailed ? null : (
        <AuditTable
          items={entries}
          loading={page === undefined || resource.phase === 'loading'}
          showActor
          header={
            <>
              <div className={styles.stackTight}>
                <span className={styles.metaText}>当前筛选：{filterSummary(applied)}</span>
                {dirty ? (
                  <Typography.Text type="warning" size="small">
                    筛选条件有未应用的修改；导出仍使用最近一次应用的筛选。
                  </Typography.Text>
                ) : null}
              </div>
              <Typography.Text
                link={{ href: exportUrl, target: '_blank', rel: 'noopener noreferrer' }}
                icon={<IconDownload />}
                underline
                onClick={describeDownload}
              >
                导出筛选结果（JSONL）
              </Typography.Text>
            </>
          }
          footer={
            <>
              <span className={styles.metaText}>
                {nextBefore === undefined ? '已到末页' : '还有更早的记录'} · 每次 {PAGE_LIMIT} 条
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
            </>
          }
          emptyText="当前筛选下没有审计记录。可以清除时间范围或用户 ID 后重试。"
          onOpenDetail={setDetailID}
        />
      )}

      <p className={styles.downloadStatus} role="status" aria-live="polite">
        {downloadNotice ?? '导出为 UTF-8 JSON Lines，按编号降序；数据量过大时请缩小时间范围后重试。'}
      </p>

      <AuditDetailModal auditID={detailID} variant="admin" onClose={() => setDetailID(null)} />
    </div>
  );
}
