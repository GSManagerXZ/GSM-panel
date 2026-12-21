import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Empty, Modal, Skeleton, Tooltip } from '@douyinfe/semi-ui';
import { IconArrowLeft, IconDelete, IconHistory, IconRefresh } from '@douyinfe/semi-icons';
import { InlineNotice } from '../components/InlineNotice';
import { formatChinaTime } from '../lib/format';
import { useAssistant } from './context';
import { historyDetailToEntries, type HistorySummaryView } from './model';
import { AssistantTranscript } from './AssistantTranscript';
import styles from './assistant.module.css';

/**
 * 历史对话列表：只读回看当前账号最近保存的对话，逐条确认删除。
 * 与活跃对话分区显示，不恢复会话、不向模型发送任何内容。
 */
export function AssistantHistoryList() {
  const { history, reloadHistory, openHistoryDetail, deleteHistoryItem, conversation } = useAssistant();
  const [pendingDelete, setPendingDelete] = useState<HistorySummaryView | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const openDelete = (item: HistorySummaryView) => {
    if (deleteBusy) return;
    setDeleteError(null);
    setPendingDelete(item);
  };

  const closeDelete = () => {
    if (deleteBusy) return;
    setPendingDelete(null);
    setDeleteError(null);
  };

  const confirmDelete = async () => {
    if (pendingDelete === null || deleteBusy) return;
    const target = pendingDelete;
    setDeleteBusy(true);
    setDeleteError(null);
    const outcome = await deleteHistoryItem(target.id);
    if (!mountedRef.current) return;
    setDeleteBusy(false);
    if (outcome.status === 'conflict' || outcome.status === 'error') {
      // 409 与普通失败都保留确认窗和原目标，可直接重试；不自动重发
      setDeleteError(outcome.message);
      return;
    }
    setPendingDelete(null);
    setDeleteError(null);
  };

  const loading = history.phase === 'loading' || history.phase === 'idle';
  const showInitialError = history.phase === 'error' && history.items.length === 0;
  const showEmpty = history.phase === 'ready' && history.error === null && history.items.length === 0;

  return (
    <div className={styles.historyView}>
      <div className={styles.historyScroll}>
        <div className={styles.historyToolbar}>
          <p className={styles.historyIntro}>
            当前账号最近保存的对话，按最近更新排序。打开历史只用于回看，不会恢复为当前对话，也不会把历史发送给模型。
          </p>
          <Button
            size="small"
            theme="light"
            type="tertiary"
            icon={<IconRefresh aria-hidden="true" />}
            loading={history.refreshing}
            disabled={loading}
            aria-label="刷新历史对话列表"
            onClick={reloadHistory}
          >
            刷新
          </Button>
        </div>

        {history.notice !== null ? (
          <p className={styles.historyStatus} role="status">
            {history.notice}
          </p>
        ) : null}

        {showInitialError ? (
          <div className={styles.historyState}>
            <InlineNotice
              type="danger"
              title="读取历史对话失败"
              description={history.error ?? '面板后端没有返回失败原因。'}
            />
            <div className={styles.stateActions}>
              <Button theme="solid" type="primary" icon={<IconRefresh aria-hidden="true" />} onClick={reloadHistory}>
                重试
              </Button>
            </div>
          </div>
        ) : null}

        {loading && history.items.length === 0 ? (
          <div className={styles.historySkeleton} role="status" aria-live="polite" aria-busy="true">
            <span className={styles.srOnly}>正在读取历史对话</span>
            {[0, 1, 2].map((index) => (
              <div key={index} className={styles.historySkeletonCard}>
                <Skeleton
                  loading
                  active
                  placeholder={
                    <div>
                      <Skeleton.Title style={{ width: '62%', height: 15, marginBottom: 8 }} />
                      <Skeleton.Paragraph rows={1} style={{ width: '38%', marginBottom: 0 }} />
                    </div>
                  }
                />
              </div>
            ))}
          </div>
        ) : null}

        {history.error !== null && history.items.length > 0 ? (
          <InlineNotice
            type="danger"
            title="刷新历史对话失败"
            description={`${history.error} 下方仍为上一次成功读取的列表，可再次点击“刷新”重试。`}
          />
        ) : null}

        {showEmpty ? (
          <div className={styles.historyEmpty}>
            <Empty
              title="还没有历史对话"
              description="在对话中发送消息并收到回复后，会自动保存在当前账号下。这里显示最近 100 条。"
            />
          </div>
        ) : null}

        {history.items.length > 0 ? (
          <ul className={styles.historyList} aria-label="历史对话列表">
            {history.items.map((item) => (
              <li key={item.id} className={styles.historyItem}>
                <button
                  type="button"
                  className={styles.historyOpen}
                  aria-label={`查看历史对话：${item.title}`}
                  onClick={() => openHistoryDetail(item.id)}
                >
                  <span className={styles.historyItemTitle} title={item.title}>
                    {item.title}
                  </span>
                  <span className={styles.historyItemTime}>更新于 {formatChinaTime(item.updatedAt)}</span>
                </button>
                <Tooltip content="删除这条历史对话" position="top">
                  <Button
                    className={styles.historyDelete}
                    theme="borderless"
                    type="danger"
                    size="small"
                    icon={<IconDelete aria-hidden="true" />}
                    aria-label={`删除历史对话：${item.title}`}
                    onClick={() => openDelete(item)}
                  />
                </Tooltip>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      <Modal
        title="删除历史对话"
        visible={pendingDelete !== null}
        centered
        okText={deleteError !== null ? '重试删除' : '删除'}
        cancelText="取消"
        okType="danger"
        confirmLoading={deleteBusy}
        cancelButtonProps={{ disabled: deleteBusy }}
        closable={!deleteBusy}
        maskClosable={!deleteBusy}
        closeOnEsc={!deleteBusy}
        onCancel={closeDelete}
        onOk={() => {
          void confirmDelete();
        }}
      >
        {pendingDelete !== null ? (
          <div className={styles.deleteBody}>
            <p className={styles.deleteText}>
              将从当前账号的历史记录中永久删除「{pendingDelete.title}」。删除后无法恢复。
            </p>
            <p className={styles.deleteText}>
              助手正在处理请求时暂时不能删除，可等待本次请求结束后再试；已提交的实例操作不会因删除历史而撤回。
            </p>
            {pendingDelete.id === conversation.conversationId ? (
              <p className={styles.deleteWarning}>
                这也是当前正在进行的对话：删除后会立即结束当前对话并关闭待处理的交互，请先确认是否需要保留它。
              </p>
            ) : null}
            {deleteError !== null ? (
              <InlineNotice type="danger" title="删除未完成" description={deleteError} />
            ) : null}
          </div>
        ) : null}
      </Modal>
    </div>
  );
}

/**
 * 历史对话详情：只读记录区，没有输入框、交互卡片或审批按钮。
 * 加载失败、已被删除、空内容都可重试或返回列表；刷新失败保留上一次成功读取的内容。
 */
export function AssistantHistoryDetail() {
  const { historyDetail, reloadHistoryDetail, backToHistoryList, openInstanceLink } = useAssistant();
  const detail = historyDetail.detail;
  const entries = useMemo(() => (detail === null ? [] : historyDetailToEntries(detail)), [detail]);
  const loading = historyDetail.phase === 'loading' || historyDetail.phase === 'idle';
  const showError = detail === null && historyDetail.phase === 'error';

  return (
    <div className={styles.historyDetail}>
      <div className={styles.historyDetailHead}>
        <div className={styles.historyDetailToolbar}>
          <Button
            size="small"
            theme="borderless"
            type="tertiary"
            icon={<IconArrowLeft aria-hidden="true" />}
            onClick={backToHistoryList}
          >
            返回列表
          </Button>
          <Button
            size="small"
            theme="light"
            type="tertiary"
            icon={<IconRefresh aria-hidden="true" />}
            loading={historyDetail.refreshing}
            disabled={loading}
            aria-label="刷新历史对话内容"
            onClick={reloadHistoryDetail}
          >
            刷新
          </Button>
        </div>
        {detail !== null ? (
          <>
            <h3 className={styles.historyDetailTitle}>{detail.title}</h3>
            <p className={styles.historyDetailMeta}>更新于 {formatChinaTime(detail.updatedAt)}</p>
          </>
        ) : null}
        <p className={styles.readOnlyNote} role="note">
          <IconHistory size="small" aria-hidden="true" className={styles.readOnlyIcon} />
          <span>
            历史记录只读：可以查看和删除，不能继续发送、回复交互或批准操作；归档中“当时等待处理”的工具仅表示当时状态，不可继续处理。删除历史不会撤回已提交的实例操作。
          </span>
        </p>
      </div>

      {loading ? (
        <div className={styles.historyState} role="status" aria-live="polite" aria-busy="true">
          <span className={styles.srOnly}>正在读取历史对话</span>
          <Skeleton
            loading
            active
            placeholder={
              <div>
                <Skeleton.Title style={{ width: '46%', height: 16, marginBottom: 14 }} />
                <Skeleton.Paragraph rows={4} />
                <Skeleton.Title style={{ width: '36%', height: 16, marginBottom: 14 }} />
                <Skeleton.Paragraph rows={3} />
              </div>
            }
          />
        </div>
      ) : null}

      {showError ? (
        <div className={styles.historyState}>
          <InlineNotice
            type="danger"
            title="读取历史对话失败"
            description={historyDetail.error ?? '面板后端没有返回失败原因。'}
          />
          <div className={styles.stateActions}>
            <Button theme="light" type="tertiary" icon={<IconArrowLeft aria-hidden="true" />} onClick={backToHistoryList}>
              返回列表
            </Button>
            <Button theme="solid" type="primary" icon={<IconRefresh aria-hidden="true" />} onClick={reloadHistoryDetail}>
              重试
            </Button>
          </div>
          <p className={styles.historyHelp}>如果这条历史已被删除，返回列表并刷新即可看到最新记录。</p>
        </div>
      ) : null}

      {detail !== null && !loading ? (
        <>
          {historyDetail.error !== null ? (
            <div className={styles.historyDetailBanner}>
              <InlineNotice
                type="danger"
                title="刷新历史对话失败"
                description={`${historyDetail.error} 下方仍为上一次成功读取的内容，可再次点击“刷新”重试。`}
              />
            </div>
          ) : null}
          {entries.length === 0 ? (
            <div className={styles.historyState}>
              <Empty
                title="这条历史对话没有可显示的内容"
                description="可以刷新重试，或返回列表查看其他对话。"
              />
            </div>
          ) : (
            <div className={styles.transcript} role="document" aria-label="历史对话内容" tabIndex={0}>
              <AssistantTranscript entries={entries} onOpenInstance={openInstanceLink} readOnly />
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}
