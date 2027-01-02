import { Progress, Tag } from '@douyinfe/semi-ui';
import { IconFolder } from '@douyinfe/semi-icons';
import type { InstanceStorageState } from '../../../api/instances';
import { formatChinaTimestamp } from '../model';
import {
  formatStorageBytes,
  formatStorageQuotaMb,
  storageQuotaBytes,
  storageUsagePercent,
  storageUsedBytes,
} from '../storageQuota';
import styles from './detail.module.css';

function scanText(storage: InstanceStorageState): string {
  const sampled =
    storage.sampledAt === undefined || storage.sampledAt === ''
      ? ''
      : `（${formatChinaTimestamp(storage.sampledAt)}）`;
  switch (storage.scanStatus) {
    case 'pending':
      return '尚未取得占用样本，节点正在安排核对。';
    case 'scanning':
      return '节点正在核对磁盘占用。';
    case 'current':
      return sampled === '' ? '占用样本已核对。' : `占用样本最近核对${sampled}。`;
    case 'stale':
      return `占用样本可能已过期${sampled}，最新占用以节点核对为准。`;
    case 'failed':
      return '占用核对失败，暂时无法确认最新占用；请刷新详情后重试。';
    default:
      return '占用状态未确认。';
  }
}

function stopText(storage: InstanceStorageState): string | null {
  let text: string;
  switch (storage.stopStatus) {
    case 'pending':
      text = '已请求正常停机，等待节点处理';
      break;
    case 'stopping':
      text = '正在正常停机';
      break;
    case 'stopped':
      text = '实例已按磁盘配额策略停机';
      break;
    case 'failed':
      text = '按配额停机未完成，请手动停止或核对实例状态';
      break;
    case 'unknown':
      text = '按配额停机的状态待核对';
      break;
    default:
      return null;
  }
  return storage.stopOperationId === undefined || storage.stopOperationId === ''
    ? text
    : `${text}（操作 ${storage.stopOperationId}）`;
}

/** 详情页的磁盘占用条带：所有能访问实例的用户都可看到，只展示后端核实值。 */
export function StorageUsage({ storage }: { storage: InstanceStorageState }) {
  const usedKnown = storageUsedBytes(storage.usedBytes) !== null;
  const usedText = usedKnown ? formatStorageBytes(storage.usedBytes) : '暂不可用';
  const unlimited = storage.quotaMb === null;
  const quotaText = formatStorageQuotaMb(storage.quotaMb);
  const percent = storageUsagePercent(storage.usedBytes, storage.quotaMb);
  const locked = storage.locked === true;
  const stop = stopText(storage);
  return (
    <article
      className={`${styles.panel} ${styles.storagePanel}`}
      aria-label="磁盘占用与配额"
    >
      <div className={styles.storageHead}>
        <div className={styles.panelHead}>
          <span className={styles.panelHeadIcon} aria-hidden="true">
            <IconFolder />
          </span>
          <h3 className={styles.subTitle}>磁盘占用</h3>
        </div>
        <div className={styles.storageTags}>
          {locked ? (
            <Tag size="small" type="light" color="amber">
              已锁定
            </Tag>
          ) : null}
          {storage.syncStatus === 'pending' ? (
            <Tag size="small" type="light" color="amber">
              配额待同步
            </Tag>
          ) : storage.syncStatus === 'unavailable' ? (
            <Tag size="small" type="light" color="red">
              配额同步暂不可用
            </Tag>
          ) : null}
        </div>
      </div>

      <div className={styles.storageFigures}>
        <span className={styles.storageUsed}>
          已用 <strong>{usedText}</strong>
        </span>
        <span className={styles.storageQuota}>
          {unlimited ? '配额不限制' : `配额 ${quotaText}`}
        </span>
      </div>
      {!unlimited && usedKnown && percent !== null ? (
        <Progress
          className={styles.storageProgress}
          percent={percent}
          showInfo={false}
          stroke={locked ? 'var(--semi-color-warning)' : 'var(--semi-color-primary)'}
          aria-label="磁盘配额占用"
          aria-valuetext={`已用 ${usedText}，配额 ${quotaText}`}
        />
      ) : null}
      <p className={styles.storageMeta}>{scanText(storage)}</p>
      {storage.quotaMb !== null && storageQuotaBytes(storage.quotaMb) === null ? (
        <p className={styles.fieldError} role="alert">
          配额值无效，无法计算占用比例；请刷新详情或核对实例配置。
        </p>
      ) : null}
      {stop === null ? null : (
        <p className={styles.storageMeta}>{stop}</p>
      )}
    </article>
  );
}
