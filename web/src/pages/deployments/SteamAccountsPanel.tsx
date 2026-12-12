import { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Empty, Modal, Skeleton, Tag, Tooltip } from '@douyinfe/semi-ui';
import { IconKey, IconRefresh, IconUserCircle } from '@douyinfe/semi-icons';
import { InlineNotice } from '../../components/InlineNotice';
import { ApiError } from '../../api/http';
import type { SteamOperation } from '../../api/gameDeployments';
import {
  steamAuthApi,
  type SteamAccount,
  type SteamAccounts,
} from '../../api/steamAuth';
import { messageOf } from '../../lib/format';
import { useSteamOperation } from './useSteamOperation';
import { activeAccountOf, activeAccountText, createRequestId, isUncertainSubmitStatus, operationPhaseMeta } from './model';
import { AuthDialog } from './AuthDialog';
import pageStyles from '../page.module.css';
import styles from './deployments.module.css';

interface SteamAccountsPanelProps {
  nodeId: string;
  nodeName: string;
  accounts: SteamAccounts | undefined;
  phase: 'loading' | 'ready' | 'error';
  error?: string;
  onReload: () => void;
  /** 账号新增、切换或删除后刷新列表与部署弹窗可选项 */
  onChanged: () => void;
  onNotice: (tone: 'success' | 'warning' | 'danger', text: string) => void;
}

interface DeleteTarget {
  account: SteamAccount;
}

/**
 * 节点级 Steam 账号：只展示登录名、账号 ID 与当前账号，认证缓存不出节点。
 * 删除只清理该节点该账号的缓存；切换只影响后续部署，不改写既有实例绑定。
 */
export function SteamAccountsPanel({
  nodeId,
  nodeName,
  accounts,
  phase,
  error,
  onReload,
  onChanged,
  onNotice,
}: SteamAccountsPanelProps) {
  const [authOpen, setAuthOpen] = useState(false);
  const [authAccount, setAuthAccount] = useState<SteamAccount | undefined>(undefined);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [deleteConfirmed, setDeleteConfirmed] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteFailure, setDeleteFailure] = useState<string | null>(null);
  const deleteRequestRef = useRef<string | null>(null);
  const deleteFinishedRef = useRef('');
  const deleteTracker = useSteamOperation(
    (operationId) => steamAuthApi.operation(nodeId, operationId),
    deleteTarget !== null,
  );

  const active = activeAccountOf(accounts);
  const list = accounts?.accounts ?? [];
  const deleteOperation: SteamOperation | undefined = deleteTracker.operation;
  const deleteMeta = operationPhaseMeta(deleteOperation?.phase);
  const deleteBusy = deleting || (deleteOperation !== undefined && !deleteMeta.stopPolling);

  useEffect(() => {
    if (deleteOperation === undefined || deleteTarget === null) {
      return;
    }
    const meta = operationPhaseMeta(deleteOperation.phase);
    if (meta.success && deleteFinishedRef.current !== deleteOperation.operationId) {
      deleteFinishedRef.current = deleteOperation.operationId;
      onNotice('success', `已删除 ${deleteTarget.account.loginName} 在该节点的认证缓存；已有实例保留，后续维护可能需要重新认证。`);
      onChanged();
      setDeleteTarget(null);
      setDeleteConfirmed(false);
      deleteTracker.reset();
    } else if (meta.failure) {
      setDeleteFailure(deleteOperation.error?.trim() || '节点没有给出删除失败原因；请按操作编号核对。');
    }
  }, [deleteOperation, deleteTarget, deleteTracker, onChanged, onNotice]);

  const openAuth = (account?: SteamAccount) => {
    setAuthAccount(account);
    setAuthOpen(true);
  };

  const switchAccount = async (account: SteamAccount) => {
    setSwitchingId(account.accountId);
    setSwitchError(null);
    try {
      await steamAuthApi.setActive(nodeId, account.accountId);
      onNotice('success', `已将 ${account.loginName} 设为该节点当前账号；只影响后续部署，既有实例保留原绑定。`);
      onChanged();
    } catch (error: unknown) {
      setSwitchError(`切换当前账号失败：${messageOf(error)}`);
    } finally {
      setSwitchingId(null);
    }
  };

  const requestDelete = async () => {
    if (deleteTarget === null || !deleteConfirmed || deleting) {
      return;
    }
    const requestId = deleteRequestRef.current ?? createRequestId();
    deleteRequestRef.current = requestId;
    setDeleting(true);
    setDeleteFailure(null);
    try {
      const accepted = await steamAuthApi.remove(nodeId, deleteTarget.account.accountId, requestId);
      deleteTracker.track(accepted);
    } catch (error: unknown) {
      setDeleteFailure(
        error instanceof ApiError && isUncertainSubmitStatus(error.status)
          ? `删除回执未确认（请求号 ${requestId}）。请刷新账号列表核对；不要连续重发。`
          : `提交删除失败：${messageOf(error)}`,
      );
    } finally {
      setDeleting(false);
    }
  };

  return (
    <section className={pageStyles.surfaceCard} aria-label="节点 Steam 账号">
      <div className={pageStyles.surfaceHead}>
        <div className={styles.sectionTitleGroup}>
          <span className={styles.sectionIcon} aria-hidden="true">
            <IconUserCircle />
          </span>
          <h2 className={pageStyles.surfaceTitle}>节点 Steam 账号</h2>
          <Tag size="small" type="ghost" color={active === undefined ? 'grey' : 'teal'}>
            当前账号：{activeAccountText(accounts)}
          </Tag>
        </div>
        <div className={pageStyles.actions}>
          <Tooltip content="重新读取账号列表" trigger="hover">
            <Button
              theme="borderless"
              icon={<IconRefresh />}
              aria-label="重新读取 Steam 账号列表"
              loading={phase === 'loading'}
              onClick={onReload}
            />
          </Tooltip>
          <Button icon={<IconKey />} disabled={phase === 'loading'} onClick={() => openAuth(undefined)}>
            添加账号
          </Button>
        </div>
      </div>

      <p className={pageStyles.fieldDesc}>
        匿名仍是部署默认。一个节点可绑定多个账号，各自的认证缓存只保存在该节点；切换当前账号只影响后续部署，
        每个实例继续保留部署时绑定的账号。删除只清该节点该账号的缓存，不删除实例或游戏目录。
      </p>

      {phase === 'loading' && accounts === undefined ? (
        <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={3} />} loading />
        </div>
      ) : null}

      {error === undefined ? null : (
        <InlineNotice
          type="danger"
          title="读取 Steam 账号失败"
          description={`${error}；可重试。匿名部署仍可使用。`}
        />
      )}

      {switchError === null ? null : <InlineNotice type="danger" description={switchError} />}

      {list.length === 0 && phase !== 'loading' ? (
        <Empty
          title="该节点还没有认证账号"
          description="匿名部署不需要账号；需要登录的 AppID 可先在这里添加并完成 Steam Guard 挑战。"
        />
      ) : (
        <ul className={styles.accountList}>
          {list.map((account) => {
            const isActive = accounts?.activeAccountId === account.accountId;
            return (
              <li key={account.accountId} className={styles.accountRow}>
                <div className={styles.accountMain}>
                  <span className={styles.accountName}>
                    {account.loginName}
                    {isActive ? (
                      <Tag size="small" type="light" color="teal">
                        当前账号
                      </Tag>
                    ) : null}
                  </span>
                  <span className={`${pageStyles.mono} ${styles.accountId}`}>{account.accountId}</span>
                </div>
                <div className={styles.accountActions}>
                  {isActive ? null : (
                    <Button
                      size="small"
                      theme="borderless"
                      loading={switchingId === account.accountId}
                      disabled={switchingId !== null}
                      onClick={() => void switchAccount(account)}
                    >
                      设为当前
                    </Button>
                  )}
                  <Button size="small" theme="borderless" onClick={() => openAuth(account)}>
                    重新认证
                  </Button>
                  <Button
                    size="small"
                    theme="borderless"
                    type="danger"
                    onClick={() => {
                      deleteRequestRef.current = null;
                      deleteFinishedRef.current = '';
                      setDeleteConfirmed(false);
                      setDeleteFailure(null);
                      deleteTracker.reset();
                      setDeleteTarget({ account });
                    }}
                  >
                    删除
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <AuthDialog
        key={`${nodeId}:${authAccount?.accountId ?? 'new'}`}
        visible={authOpen}
        nodeId={nodeId}
        nodeName={nodeName}
        account={authAccount}
        onClose={() => setAuthOpen(false)}
        onFinished={() => {
          onNotice(
            'success',
            `${authAccount === undefined ? '该账号' : authAccount.loginName} 的认证缓存已写入该节点；账号列表正在重新读取，请以列表结果为准。`,
          );
          onChanged();
          setAuthOpen(false);
        }}
      />

      <Modal
        title={deleteTarget === null ? '删除账号' : `删除 ${deleteTarget.account.loginName} 的节点缓存`}
        visible={deleteTarget !== null}
        width={560}
        style={{ maxWidth: 'calc(100vw - 24px)' }}
        maskClosable={false}
        closable={!deleteBusy}
        closeOnEsc={!deleteBusy}
        onCancel={() => {
          if (!deleteBusy) {
            setDeleteTarget(null);
          }
        }}
        footer={
          <div className={styles.dialogFooter}>
            <Button
              disabled={deleteBusy}
              onClick={() => {
                setDeleteTarget(null);
              }}
            >
              关闭
            </Button>
            <Button
              type="danger"
              theme="solid"
              loading={deleting}
              disabled={!deleteConfirmed || deleteBusy || deleteMeta.success}
              onClick={() => void requestDelete()}
            >
              删除该节点缓存
            </Button>
          </div>
        }
      >
        <dl className={styles.facts}>
          <div>
            <dt>节点</dt>
            <dd>{nodeName}</dd>
          </div>
          <div>
            <dt>账号</dt>
            <dd>
              {deleteTarget?.account.loginName}
              <span className={pageStyles.mono}> · {deleteTarget?.account.accountId}</span>
            </dd>
          </div>
        </dl>
        <InlineNotice
          type="warning"
          description="只清除该节点该账号的 Steam 认证缓存。已有实例与游戏目录保留，但这些实例后续更新、校验或重装可能需要重新认证，或改用其它有权账号。正在进行的 Steam 任务会先被阻止或核对。"
        />
        <Checkbox
          checked={deleteConfirmed}
          disabled={deleteBusy}
          onChange={(event) => setDeleteConfirmed(Boolean(event.target.checked))}
        >
          我确认只删除该节点该账号的缓存，不删除任何实例或游戏目录
        </Checkbox>

        {deleteOperation === undefined ? null : (
          <div className={styles.operationBox} aria-live="polite">
            <p className={styles.operationMeta}>
              操作 <span className={pageStyles.mono}>{deleteOperation.operationId}</span> · {deleteMeta.label}
              {deleteOperation.taskId === undefined || deleteOperation.taskId === '' ? null : (
                <> · 任务号 <span className={pageStyles.mono}>{deleteOperation.taskId}</span></>
              )}
            </p>
            {deleteMeta.needsReview ? (
              <InlineNotice
                type="warning"
                title="删除结果需要人工核查"
                description="请按操作编号核对节点上的认证缓存是否已清除；不要自动重试。"
              />
            ) : null}
            {deleteMeta.success ? (
              <InlineNotice
                type="success"
                title="缓存已删除"
                description="账号已从列表移除时以刷新结果为准。"
              />
            ) : null}
            {deleteMeta.failure ? (
              <InlineNotice
                type="danger"
                title="删除失败"
                description={deleteOperation.error?.trim() || '节点没有给出失败原因。'}
              />
            ) : null}
          </div>
        )}

        {deleteFailure === null ? null : <InlineNotice type="danger" description={deleteFailure} />}
        {deleteTracker.readError === undefined ? null : (
          <InlineNotice
            type="warning"
            description={`读取删除操作失败：${deleteTracker.readError}。请刷新账号列表核对；不会自动重试。`}
          />
        )}
      </Modal>
    </section>
  );
}
