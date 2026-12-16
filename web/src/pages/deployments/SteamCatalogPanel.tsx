import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Modal, Tag } from '@douyinfe/semi-ui';
import { IconDownload, IconRefresh } from '@douyinfe/semi-icons';
import { InlineNotice } from '../../components/InlineNotice';
import { ApiError } from '../../api/http';
import { gameDeploymentsApi, type SteamCatalogStatus } from '../../api/gameDeployments';
import { messageOf } from '../../lib/format';
import {
  isCatalogConflictStatus,
  isUncertainSubmitStatus,
  shortShaText,
  steamCatalogShaChanged,
  steamCatalogSourceText,
  steamCatalogUpdateBlockReason,
  steamCatalogUpdateOutcome,
} from './model';
import pageStyles from '../page.module.css';
import styles from './deployments.module.css';

type NoticeTone = 'success' | 'warning' | 'danger' | 'info';

interface PanelNotice {
  tone: NoticeTone;
  title: string;
  text: string;
}

type StatusPhase = 'loading' | 'ready' | 'error';

export interface SteamCatalogPanelProps {
  /**
   * 当前节点 Steam 清单需要重新读取时调用：清单确实变化、更新受理后，或读回状态发现摘要变化。
   * 只刷新清单与预检，不改已打开的部署草稿，也不自动提交任何部署。
   */
  onCatalogChanged: () => void;
}

/**
 * 面板级 Steam 部署清单状态与手动更新。
 * 清单由所有节点共用，读取与更新都只经面板接口：不选节点、不等待 Agent、不轮询。
 * 更新只在管理员显式确认后提交一次；成功会替换本地自定义的启动命令默认值，
 * 更新前的有效清单会留作备份；已部署实例、进行中的任务和节点上的游戏文件都不受影响。
 */
export function SteamCatalogPanel({ onCatalogChanged }: SteamCatalogPanelProps) {
  const [status, setStatus] = useState<SteamCatalogStatus | undefined>(undefined);
  const [phase, setPhase] = useState<StatusPhase>('loading');
  const [statusError, setStatusError] = useState<string | undefined>(undefined);
  const [confirmVisible, setConfirmVisible] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [notice, setNotice] = useState<PanelNotice | null>(null);
  const generationRef = useRef(0);
  const aliveRef = useRef(true);
  const shaRef = useRef('');
  // 异步回调一律调用最新渲染的回调：更新期间换节点后不能回到旧目标的刷新闭包
  const onCatalogChangedRef = useRef(onCatalogChanged);
  onCatalogChangedRef.current = onCatalogChanged;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  /** 读回面板级状态：只有最后一次读取能写入视图，离开页面后不再写回 */
  const readStatus = useCallback(async (): Promise<SteamCatalogStatus | undefined> => {
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    setPhase('loading');
    try {
      const next = await gameDeploymentsApi.catalogStatus();
      if (!aliveRef.current || generationRef.current !== generation) {
        return undefined;
      }
      shaRef.current = (next.sha256 ?? '').trim();
      setStatus(next);
      setStatusError(undefined);
      setPhase('ready');
      return next;
    } catch (error: unknown) {
      if (!aliveRef.current || generationRef.current !== generation) {
        return undefined;
      }
      setStatusError(messageOf(error));
      setPhase('error');
      return undefined;
    }
  }, []);

  // 打开页面只读一次状态；清单更新不轮询、不自动触发
  useEffect(() => {
    void readStatus();
  }, [readStatus]);

  const sha256 = (status?.sha256 ?? '').trim();
  const statusLoading = phase === 'loading';
  // 未读到状态时区分「读取中」与「未读取」，不让空态看起来像读过了
  const statusPlaceholder = statusLoading ? '读取中' : '未读取';
  const blockReason = steamCatalogUpdateBlockReason(status);
  // 读取失败后不再沿用缓存摘要：摘要可能已过期，必须先成功刷新状态才允许提交
  const statusUnreadable = statusError !== undefined;
  const canUpdate =
    !updating &&
    !statusLoading &&
    !statusUnreadable &&
    blockReason === undefined &&
    sha256 !== '';

  /**
   * 读回状态后决定是否刷新当前节点清单：摘要变化（或此前未读到）时刷新，
   * 避免页面继续展示旧清单里的游戏、启动命令与分支能力。
   */
  const syncNodeCatalog = (before: string, next: SteamCatalogStatus | undefined) => {
    if (next !== undefined && steamCatalogShaChanged(before, next.sha256)) {
      onCatalogChangedRef.current();
    }
  };

  const manualRefresh = async () => {
    if (statusLoading || updating) {
      return;
    }
    setNotice(null);
    const before = sha256;
    const next = await readStatus();
    syncNodeCatalog(before, next);
  };

  const runUpdate = async () => {
    if (updating || statusLoading) {
      return;
    }
    if (statusUnreadable) {
      setNotice({
        tone: 'danger',
        title: '清单状态未成功读取',
        text: '当前显示的摘要来自上一次读取，可能已经不是最新。请先成功刷新状态，再用读到的摘要提交更新；本次没有提交。',
      });
      return;
    }
    const expected = sha256;
    if (expected === '') {
      setNotice({
        tone: 'danger',
        title: '还没有读到当前清单摘要',
        text: '请先刷新清单状态；没有当前摘要时不会提交更新，以免用旧摘要覆盖新清单。',
      });
      return;
    }
    setUpdating(true);
    setNotice(null);
    try {
      const next = await gameDeploymentsApi.updateCatalog({ expectedSha256: expected });
      if (!aliveRef.current) {
        return;
      }
      const outcome = steamCatalogUpdateOutcome(status ?? { sha256: expected, source: '' }, next);
      const shaChanged = steamCatalogShaChanged(expected, next.sha256);
      shaRef.current = (next.sha256 ?? '').trim();
      setStatus(next);
      setStatusError(undefined);
      setPhase('ready');
      setConfirmVisible(false);
      setNotice({
        tone: 'success',
        title:
          outcome === 'updated'
            ? '部署清单已更新'
            : outcome === 'repaired'
              ? '部署清单已写入本地并修复'
              : '部署清单已是最新',
        text:
          outcome === 'updated'
            ? `已使用官方清单替换本地清单（${next.gameCount} 款），更新前的有效清单已留作备份。只影响之后新建的部署，不改变已创建实例的启动命令。`
            : outcome === 'repaired'
              ? `本次按官方内容写入了一份本地清单（${next.gameCount} 款，摘要与更新前相同），更新前的有效清单已留作备份。之后的部署使用这份本地清单。${(next.warning ?? '').trim() === '' ? '' : `状态提示：${next.warning}`}`
              : `官方清单与本地一致（${next.gameCount} 款），本次没有写入新清单。之后的部署继续使用当前清单。`,
      });
      // 摘要变化或本地来源变化都可能带来新的游戏与启动命令：刷新当前节点清单
      if (shaChanged || outcome !== 'latest') {
        onCatalogChangedRef.current();
      }
    } catch (error: unknown) {
      if (!aliveRef.current) {
        return;
      }
      const reason = messageOf(error);
      const apiStatus = error instanceof ApiError ? error.status : null;
      setConfirmVisible(false);
      if (apiStatus !== null && isCatalogConflictStatus(apiStatus)) {
        const next = await readStatus();
        syncNodeCatalog(expected, next);
        setNotice({
          tone: 'warning',
          title: '清单已变化，本次没有更新',
          text: '读取状态之后清单已被更新（也可能是另一个更新正在进行）。已重新读取当前状态与节点清单，请核对摘要与条目数后再手动决定是否更新；页面不会自动重发。',
        });
        return;
      }
      if (apiStatus === null || isUncertainSubmitStatus(apiStatus)) {
        const next = await readStatus();
        syncNodeCatalog(expected, next);
        setNotice({
          tone: 'warning',
          title: '更新结果未确认',
          text: `${reason}。面板不会自动重发；已重新读取清单状态与节点清单，请按摘要与条目数核对实际结果，再决定是否重新手动更新。`,
        });
        return;
      }
      setNotice({
        tone: 'danger',
        title: '更新部署清单失败',
        text: `${reason}；本地清单保持不变，可稍后重新手动更新。`,
      });
    } finally {
      if (aliveRef.current) {
        setUpdating(false);
      }
    }
  };

  return (
    <section
      className={`${pageStyles.surfaceCard} ${styles.catalogPanel}`}
      aria-labelledby="steam-catalog-title"
    >
      <div className={styles.catalogHead}>
        <div className={styles.catalogHeadMain}>
          <div className={styles.catalogTitleRow}>
            <h2 id="steam-catalog-title" className={pageStyles.surfaceTitle}>
              Steam 部署清单
            </h2>
            <Tag
              size="small"
              type="light"
              color={status === undefined ? 'grey' : status.source === 'local' ? 'green' : 'blue'}
            >
              {status === undefined ? statusPlaceholder : steamCatalogSourceText(status.source)}
            </Tag>
          </div>
          <p className={pageStyles.fieldDesc}>
            所有节点共用同一份面板级清单，读取与更新都不选择节点、不等待节点在线。更新只影响之后新建的部署；
            已创建的实例、进行中的任务和节点上的游戏文件都不受影响，也不会启动任何游戏。
          </p>
        </div>
        <div className={pageStyles.actions}>
          <Button
            size="small"
            icon={<IconRefresh />}
            loading={statusLoading}
            disabled={updating}
            onClick={() => void manualRefresh()}
          >
            刷新状态
          </Button>
          <Button
            size="small"
            type="primary"
            theme="light"
            icon={<IconDownload />}
            disabled={!canUpdate}
            onClick={() => setConfirmVisible(true)}
          >
            更新部署清单
          </Button>
        </div>
      </div>

      <dl className={styles.catalogMeta}>
        <div className={styles.catalogMetaItem}>
          <dt className={styles.catalogMetaLabel}>清单条目</dt>
          <dd className={styles.catalogMetaValue}>
            {status === undefined ? statusPlaceholder : `${status.gameCount} 款`}
          </dd>
        </div>
        <div className={styles.catalogMetaItem}>
          <dt className={styles.catalogMetaLabel}>来源</dt>
          <dd className={styles.catalogMetaValue}>
            {status === undefined ? statusPlaceholder : steamCatalogSourceText(status.source)}
          </dd>
        </div>
        <div className={`${styles.catalogMetaItem} ${styles.catalogMetaItemWide}`}>
          <dt className={styles.catalogMetaLabel}>清单摘要（SHA-256）</dt>
          <dd className={styles.catalogMetaValue}>
            <span
              className={`${pageStyles.mono} ${pageStyles.wrapAny}`}
              title={sha256 === '' ? undefined : sha256}
            >
              {shortShaText(sha256)}
            </span>
          </dd>
        </div>
      </dl>

      {updating ? (
        <p className={pageStyles.fieldDesc}>正在更新部署清单，请等待本次结果；期间不能重复提交。</p>
      ) : blockReason === undefined ? null : (
        <p className={pageStyles.fieldDesc}>
          {statusLoading
            ? '正在读取清单状态，读取完成后再更新。'
            : statusUnreadable
              ? '更新按钮暂不可用：清单状态未成功读取，请先刷新状态再更新。'
              : `更新按钮暂不可用：${blockReason}`}
        </p>
      )}

      {statusError === undefined ? null : (
        <InlineNotice
          type="danger"
          title="读取清单状态失败"
          description={`${statusError}；下方显示的摘要可能已经过期，刷新成功前不能提交更新，可重试读取。`}
        />
      )}

      {status === undefined || (status.warning ?? '').trim() === '' ? null : (
        <InlineNotice type="warning" title="清单状态提示" description={status.warning} />
      )}

      {notice === null ? null : (
        <InlineNotice
          type={notice.tone}
          title={notice.title}
          description={notice.text}
          onClose={() => setNotice(null)}
        />
      )}

      <Modal
        visible={confirmVisible}
        title="更新部署清单"
        width={520}
        style={{ maxWidth: 'calc(100vw - 24px)' }}
        bodyStyle={{
          maxHeight: 'calc(100vh - 260px)',
          overflowY: 'auto',
          overscrollBehavior: 'contain',
        }}
        maskClosable={!updating}
        closable={!updating}
        closeOnEsc={!updating}
        okText="更新"
        cancelText="取消"
        confirmLoading={updating}
        onOk={() => runUpdate()}
        onCancel={() => {
          if (!updating) {
            setConfirmVisible(false);
          }
        }}
      >
        <dl className={styles.facts}>
          <div>
            <dt>当前摘要</dt>
            <dd className={pageStyles.mono}>{shortShaText(sha256)}</dd>
          </div>
          <div>
            <dt>当前条目</dt>
            <dd>{status === undefined ? statusPlaceholder : `${status.gameCount} 款`}</dd>
          </div>
          <div>
            <dt>来源</dt>
            <dd>{status === undefined ? statusPlaceholder : steamCatalogSourceText(status.source)}</dd>
          </div>
        </dl>

        <ul className={styles.catalogConfirmList}>
          <li>面板只从官方静态站下载清单，下载后先校验再替换；失败时保留原来的清单。</li>
          <li>成功后会用官方清单替换本地自定义的启动命令默认值，更新前的有效清单会留作备份。</li>
          <li>只影响之后新建的部署；已创建实例的启动命令、游戏文件与在途任务都不改变。</li>
          <li>不会自动更新、不会轮询，也不会启动或停止任何游戏。</li>
        </ul>

        <p className={pageStyles.fieldDesc}>
          更新期间其他管理员若已更新清单，本次请求会被拒绝并需要重新读取状态；
          页面不会用旧摘要自动重试。
        </p>
      </Modal>
    </section>
  );
}
