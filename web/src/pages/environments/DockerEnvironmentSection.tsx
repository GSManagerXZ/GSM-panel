import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Modal, Tag, Tooltip } from '@douyinfe/semi-ui';
import { IconRefresh } from '@douyinfe/semi-icons';
import {
  environmentsApi,
  type EnvironmentOperation,
  type NodeEnvironments,
  type ProjectDockerImage,
} from '../../api/environments';
import { InlineNotice } from '../../components/InlineNotice';
import { createRequestId } from '../instances/model';
import {
  IMAGE_REMOVE_LABEL,
  IMAGE_UPDATE_LABEL,
  blockingDockerOperation,
  dockerBlockingReason,
  dockerConfirmState,
  dockerInstallGate,
  dockerPendingConflict,
  dockerRemoveConfirmState,
  dockerRemoveGate,
  dockerRemoveRequestKey,
  dockerRequestKey,
  dockerStatusMeta,
  dockerUpdateGate,
  imageActionMeta,
  imageRemoveMeta,
  imageStatusTag,
  imageUpdateMeta,
  isCompleteImageId,
  retainedEnvironmentRequestCleared,
  retainedEnvironmentOperation,
  reuseRequestId,
  submitFailureMeta,
  type DockerImageIntent,
  type DockerRemoveTarget,
  type PendingRequest,
} from './model';
import pageStyles from '../page.module.css';
import styles from './environments.module.css';

type NoticeTone = 'success' | 'warning' | 'danger' | 'info';

interface DockerEnvironmentSectionProps {
  nodeId: string;
  env: NodeEnvironments;
  /** 环境快照成功读取序号；用于确认重读发生在本次提交之后 */
  snapshotSeq: number;
  blocked: boolean;
  onNotice: (tone: NoticeTone, text: string) => void;
  onSubmitted: (operation: EnvironmentOperation) => void;
  onReload: () => void;
}

/**
 * Linux Docker 与项目镜像：列表与动作由节点返回的数据驱动，网页只探测 Engine、安装/核验镜像，
 * 不安装 Docker、不改系统服务、不远程换源；宿主安装与换源只在本机 gsm-setup.sh 执行。
 */
export function DockerEnvironmentSection({
  nodeId,
  env,
  snapshotSeq,
  blocked,
  onNotice,
  onSubmitted,
  onReload,
}: DockerEnvironmentSectionProps) {
  const docker = env.docker;
  const status = dockerStatusMeta(docker);
  const [busy, setBusy] = useState<{ imageId: string; intent: DockerImageIntent } | undefined>(undefined);
  const [confirm, setConfirm] = useState<ProjectDockerImage | undefined>(undefined);
  /** 卸载确认保存打开时核实的完整镜像 ID；后续快照变化只提示，不替换确认目标 */
  const [removeTarget, setRemoveTarget] = useState<DockerRemoveTarget | undefined>(undefined);
  /** 每个镜像目录 ID 只保留一份提交号：换意图、换节点或结果未知时不能悄悄生成新号 */
  const [pending, setPending] = useState<
    Record<string, PendingRequest & { operationId?: string; baseSeq: number }>
  >({});
  const images = docker?.images ?? [];
  const submitting = busy !== undefined;
  /** 工作区在提交期间被重建（换节点/换模式）时，迟到的回执不得写进新工作区 */
  const mounted = useRef(true);
  const snapshotSeqRef = useRef(snapshotSeq);
  snapshotSeqRef.current = snapshotSeq;
  useEffect(() => {
    // StrictMode 会重放 effect：重布置时复位为 true，否则开发环境会把迟到的回执全部丢弃
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // 按原操作编号（回执丢失时 requestId 即服务端操作编号）核对：
  // 见到未结束的原操作就记下编号；确定终态立即释放；已确认受理后由更新的可信快照
  // 确认原操作已不在快照里才释放。needsReview 仍可能被后端收口，不能当终态释放。
  useEffect(() => {
    const next = { ...pending };
    let changed = false;
    for (const [imageId, item] of Object.entries(pending)) {
      if (
        retainedEnvironmentRequestCleared({
          pending: item,
          operations: env.operations,
          snapshotReady: snapshotSeq > item.baseSeq,
        })
      ) {
        delete next[imageId];
        changed = true;
        continue;
      }
      const observed = retainedEnvironmentOperation(item, env.operations);
      if (observed !== undefined && item.operationId !== observed.operationId) {
        next[imageId] = { ...item, operationId: observed.operationId };
        changed = true;
      }
    }
    if (changed) {
      setPending(next);
    }
  }, [env.operations, pending, snapshotSeq]);

  const submit = useCallback(
    async (image: ProjectDockerImage, intent: DockerImageIntent, expectedImageId?: string) => {
      if (busy !== undefined || docker === undefined) {
        return;
      }
      if (intent === 'remove' && (expectedImageId === undefined || !isCompleteImageId(expectedImageId))) {
        onNotice('warning', '确认的镜像 ID 不完整；请关闭弹窗并重新探测后再卸载。');
        return;
      }
      const blockingOperation = blockingDockerOperation(env.operations, image.id);
      const gate =
        intent === 'update'
          ? dockerUpdateGate({
              docker,
              image,
              submitting: false,
              blocked,
              ...(blockingOperation === undefined ? {} : { blockingOperation }),
              updateSupported: docker.updateSupported,
            })
          : intent === 'remove'
            ? dockerRemoveGate({
                docker,
                image,
                submitting: false,
                blocked,
                ...(blockingOperation === undefined ? {} : { blockingOperation }),
                removeSupported: docker.removeSupported,
                ...(expectedImageId === undefined ? {} : { expectedImageId }),
              })
            : dockerInstallGate({
                docker,
                image,
                submitting: false,
                blocked,
                ...(blockingOperation === undefined ? {} : { blockingOperation }),
              });
      if (!gate.allowed) {
        onNotice('warning', gate.reason ?? '当前不能操作该镜像。');
        return;
      }
      const key =
        intent === 'remove'
          ? dockerRemoveRequestKey(nodeId, image.id, expectedImageId ?? '')
          : dockerRequestKey(nodeId, image.id, intent);
      const previous = pending[image.id];
      // 上一次提交没有可核对的结论时，不允许换意图为同一标签生成新请求号
      const conflict = dockerPendingConflict(previous, key);
      if (conflict !== undefined) {
        onNotice('warning', conflict);
        return;
      }
      const next = reuseRequestId(previous, key, createRequestId);
      setPending((current) => ({
        ...current,
        [image.id]: { key, requestId: next.requestId, baseSeq: snapshotSeqRef.current },
      }));
      setBusy({ imageId: image.id, intent });
      try {
        const operation =
          intent === 'remove'
            ? await environmentsApi.removeDockerImage(nodeId, {
                requestId: next.requestId,
                imageId: image.id,
                expectedImageId: expectedImageId ?? '',
              })
            : await environmentsApi.installDockerImage(nodeId, {
                requestId: next.requestId,
                imageId: image.id,
                ...(intent === 'update' ? { update: true } : {}),
              });
        if (!mounted.current) {
          return;
        }
        setPending((current) => ({
          ...current,
          [image.id]: {
            key,
            requestId: next.requestId,
            operationId: operation.operationId,
            baseSeq: snapshotSeqRef.current,
          },
        }));
        onSubmitted(operation);
        // 只读重读一次：作废提交前发出的旧 GET，避免它晚到覆盖受理结果并停掉轮询；不重发 POST
        onReload();
        onNotice(
          'info',
          intent === 'remove'
            ? `已受理「${image.name}」卸载（操作 ${operation.operationId}）。只移除本地当前标签，不删除其他标签、容器、卷或游戏数据；本页会继续查询原操作，不自动重发。`
            : intent === 'update'
              ? `已受理「${image.name}」更新（操作 ${operation.operationId}）。仅经该 Engine 已配置的镜像源重新拉取同标签，不会停止、启动或重建现有容器；本页会继续查询原操作。`
              : `已受理「${image.name}」${
                  imageActionMeta(image).kind === 'verify' ? '核验' : '安装'
                }（操作 ${operation.operationId}）。拉取经该 Engine 已配置的镜像源执行；不创建或重建容器，本页会继续查询原操作。`,
        );
      } catch (error: unknown) {
        if (!mounted.current) {
          return;
        }
        const failure = submitFailureMeta(error);
        setPending((current) => {
          if (failure.unknown) {
            // 结果未知且没有操作编号：保留原请求号，之后只能用同一号核对或重试本意图
            return {
              ...current,
              [image.id]: { key, requestId: next.requestId, baseSeq: snapshotSeqRef.current },
            };
          }
          const cleared = { ...current };
          delete cleared[image.id];
          return cleared;
        });
        const actionLabel =
          intent === 'remove'
            ? '卸载'
            : intent === 'update'
              ? '更新'
              : imageActionMeta(image).kind === 'verify'
                ? '核验'
                : '安装';
        onNotice(
          failure.unknown ? 'warning' : 'danger',
          failure.unknown
            ? `提交「${image.name}」${actionLabel}的结果未知：${failure.text}。请点「重新探测」核对原操作与镜像事实；重试沿用同一请求号，不会重复派发。`
            : `提交「${image.name}」${actionLabel}被拒绝：${failure.text}。本次没有执行；修正后重新提交会使用新的请求号。`,
        );
        onReload();
      } finally {
        if (mounted.current) {
          setBusy(undefined);
        }
      }
    },
    [blocked, busy, docker, env.operations, nodeId, onNotice, onReload, onSubmitted, pending],
  );

  // 更新确认打开期间镜像目录和节点状态都可能变化：按当前快照重新找到同 ID 目标并复核门禁，
  // 标签消失或状态回退后不允许继续提交。
  const confirmState = dockerConfirmState(confirm, images);
  const confirmBlocking =
    confirmState.image === undefined ? undefined : blockingDockerOperation(env.operations, confirmState.image.id);
  const confirmGate =
    confirmState.image === undefined || docker === undefined
      ? undefined
      : dockerUpdateGate({
          docker,
          image: confirmState.image,
          submitting,
          blocked,
          ...(confirmBlocking === undefined ? {} : { blockingOperation: confirmBlocking }),
          updateSupported: docker.updateSupported,
        });
  const confirmBlocked = confirmState.stale || confirmGate === undefined || !confirmGate.allowed;
  const closeConfirm = useCallback(() => {
    if (!submitting) {
      setConfirm(undefined);
    }
  }, [submitting]);

  // 卸载确认复核：只允许同一目录 ID 且完整镜像 ID 未变化的条目提交；
  // 标签消失、状态回退或 ID 被外部修改都要求重新探测确认。
  const removeConfirmState = dockerRemoveConfirmState(removeTarget, images);
  const removeConfirmBlocking =
    removeConfirmState.image === undefined
      ? undefined
      : blockingDockerOperation(env.operations, removeConfirmState.image.id);
  const removeConfirmGate =
    removeConfirmState.image === undefined || docker === undefined
      ? undefined
      : dockerRemoveGate({
          docker,
          image: removeConfirmState.image,
          submitting,
          blocked,
          ...(removeConfirmBlocking === undefined ? {} : { blockingOperation: removeConfirmBlocking }),
          removeSupported: docker.removeSupported,
          ...(removeConfirmState.expectedImageId === undefined
            ? {}
            : { expectedImageId: removeConfirmState.expectedImageId }),
        });
  const removeConfirmBlocked =
    removeConfirmState.stale || removeConfirmGate === undefined || !removeConfirmGate.allowed;
  const closeRemoveConfirm = useCallback(() => {
    if (!submitting) {
      setRemoveTarget(undefined);
    }
  }, [submitting]);

  return (
    <>
      <div className={pageStyles.surfaceHead}>
        <h2 className={pageStyles.surfaceTitle}>Docker 与项目镜像</h2>
        <div className={pageStyles.actions}>
          <Button
            theme="borderless"
            size="small"
            icon={<IconRefresh />}
            onClick={onReload}
            aria-label="重新探测 Docker Engine"
          >
            重新探测
          </Button>
        </div>
      </div>

      {docker === undefined ? (
        <InlineNotice
          type="info"
          title="该节点不提供 Docker 环境"
          description="Windows 节点没有 Docker 运行环境与项目镜像入口；原生实例仍可正常创建和运行，Docker 相关字段不会出现在本页或实例表单中。"
        />
      ) : (
        <>
          <div className={styles.queryRow}>
            <Tag size="small" type="light" color={status.tone}>
              {status.label}
            </Tag>
            <span className={styles.rowMeta}>{status.hint}</span>
          </div>

          {docker.reason === undefined || docker.reason.trim() === '' ? null : (
            <InlineNotice type="warning" title="节点给出的原因" description={docker.reason} />
          )}

          {status.ready ? null : (
            <InlineNotice
              type="info"
              title="Docker 只能在本机安装或换源"
              description="本机管理员在统一安装入口执行 gsm-setup.sh / gsm-setup.exe，选择「更新运行环境 → Docker 运行环境」安装 Docker 或添加镜像加速器；已有 Docker 时只添加加速器，不重装或升级 Engine。网页不会远程执行安装脚本、修改系统服务或放宽套接字权限，操作后回到本页重新探测即可。"
            />
          )}

          <div className={styles.queryRow}>
            <span className={styles.rowMeta}>
              已配置镜像加速器：{(docker.registryMirrors ?? []).length === 0 ? '未配置（使用 Engine 默认源）' : ''}
            </span>
            {(docker.registryMirrors ?? []).length === 0 ? null : (
              <span className={styles.mirrors}>
                {(docker.registryMirrors ?? []).map((mirror) => (
                  <span className={styles.factChip} key={mirror}>
                    {mirror}
                  </span>
                ))}
              </span>
            )}
          </div>

          {status.ready ? (
            <>
              <p className={styles.fieldHelp} id={`${nodeId}-docker-note`}>
                以下条目由当前节点返回，只支持 linux/amd64，运行时不在节点构建镜像。已有匹配镜像显示已安装，不自动更新 latest；
                安装、核验、更新或卸载都不会停止、启动或重建容器；卸载只移除当前标签。新条目或动作会随节点能力显示，无需更新面板。
              </p>

              {images.length === 0 ? (
                <div className={styles.emptyBox}>
                  <p className={styles.rowMeta}>Engine 就绪但没有返回项目镜像目录；重新探测后再试。</p>
                </div>
              ) : (
                <div className={styles.list} aria-describedby={`${nodeId}-docker-note`}>
                  {images.map((image) => {
                    const action = imageActionMeta(image);
                    const update = imageUpdateMeta(image, docker.updateSupported);
                    const remove = imageRemoveMeta(image, docker.removeSupported);
                    const tag = imageStatusTag(image);
                    const blockingOperation = blockingDockerOperation(env.operations, image.id);
                    const installGate = dockerInstallGate({
                      docker,
                      image,
                      submitting,
                      blocked,
                      ...(blockingOperation === undefined ? {} : { blockingOperation }),
                    });
                    const updateGate = dockerUpdateGate({
                      docker,
                      image,
                      submitting,
                      blocked,
                      ...(blockingOperation === undefined ? {} : { blockingOperation }),
                      updateSupported: docker.updateSupported,
                    });
                    const removeGate = dockerRemoveGate({
                      docker,
                      image,
                      submitting,
                      blocked,
                      ...(blockingOperation === undefined ? {} : { blockingOperation }),
                      removeSupported: docker.removeSupported,
                    });
                    // 已安装且可更新时由「更新镜像」承担该行的安装类写动作，不再并列一个禁用的"已安装"
                    const showInstallAction = !(action.kind === 'installed' && update.visible);
                    const digests = (image.digests ?? []).filter((item) => item.trim() !== '');
                    // 占用同一目标的安装、核验、更新与卸载会一起禁用：把原因写成可见文本，不依赖悬停
                    const activeHintId = `${nodeId}-${image.id}-active`;
                    const rowHint = update.visible && action.kind === 'installed' ? update.hint : action.hint;
                    return (
                      <div className={styles.listRow} key={image.id}>
                        <div className={styles.rowHead}>
                          <div className={styles.rowTitleGroup}>
                            <span className={styles.rowTitle}>{image.name}</span>
                            <Tag size="small" type="light" color={tag.tone}>
                              {tag.label}
                            </Tag>
                          </div>
                          <div className={styles.rowActions}>
                            {update.visible ? (
                              <Tooltip
                                content={updateGate.allowed ? update.hint : (updateGate.reason ?? update.hint)}
                                trigger="hover"
                              >
                                <Button
                                  theme="light"
                                  type="primary"
                                  size="small"
                                  loading={busy?.imageId === image.id && busy.intent === 'update'}
                                  disabled={!updateGate.allowed}
                                  onClick={() => {
                                    setRemoveTarget(undefined);
                                    setConfirm(image);
                                  }}
                                  aria-label={`${IMAGE_UPDATE_LABEL}：${image.name}`}
                                  {...(blockingOperation === undefined ? {} : { 'aria-describedby': activeHintId })}
                                >
                                  {IMAGE_UPDATE_LABEL}
                                </Button>
                              </Tooltip>
                            ) : null}
                            {remove.visible ? (
                              <Tooltip
                                content={removeGate.allowed ? remove.hint : (removeGate.reason ?? remove.hint)}
                                trigger="hover"
                              >
                                <Button
                                  theme="borderless"
                                  type="danger"
                                  size="small"
                                  loading={busy?.imageId === image.id && busy.intent === 'remove'}
                                  disabled={!removeGate.allowed}
                                  onClick={() => {
                                    setConfirm(undefined);
                                    setRemoveTarget({
                                      imageId: image.id,
                                      expectedImageId: (image.imageId ?? '').trim(),
                                      name: image.name,
                                      reference: image.reference,
                                    });
                                  }}
                                  aria-label={`${IMAGE_REMOVE_LABEL}：${image.name}`}
                                  {...(blockingOperation === undefined ? {} : { 'aria-describedby': activeHintId })}
                                >
                                  {IMAGE_REMOVE_LABEL}
                                </Button>
                              </Tooltip>
                            ) : null}
                            {showInstallAction ? (
                              <Tooltip
                                content={installGate.allowed ? action.hint : (installGate.reason ?? action.hint)}
                                trigger="hover"
                              >
                                <Button
                                  theme={action.kind === 'installed' ? 'borderless' : 'solid'}
                                  type={action.kind === 'installed' ? 'tertiary' : 'primary'}
                                  size="small"
                                  loading={busy?.imageId === image.id && busy.intent === 'install'}
                                  disabled={installGate.allowed === false}
                                  onClick={() => void submit(image, 'install')}
                                  aria-label={`${action.label}：${image.name}`}
                                  {...(blockingOperation === undefined ? {} : { 'aria-describedby': activeHintId })}
                                >
                                  {action.label}
                                </Button>
                              </Tooltip>
                            ) : null}
                          </div>
                        </div>
                        <p className={styles.rowMeta}>
                          镜像引用 <span className={styles.monoId}>{image.reference}</span>
                        </p>
                        <p className={styles.rowMeta}>{rowHint}</p>
                        {update.visible && action.kind !== 'installed' ? (
                          <p className={styles.rowMeta}>{update.hint}</p>
                        ) : null}
                        {blockingOperation === undefined ? null : (
                          <p className={styles.rowMeta} id={activeHintId}>
                            {dockerBlockingReason(blockingOperation)}安装、核验、更新与卸载共用同一目标。
                          </p>
                        )}
                        {image.imageId === undefined || image.imageId.trim() === '' ? null : (
                          <p className={styles.rowMeta}>
                            镜像 ID <span className={styles.monoId}>{image.imageId}</span>
                          </p>
                        )}
                        {digests.length === 0 ? null : (
                          <p className={styles.rowMeta}>
                            摘要 <span className={styles.monoId}>{digests.join('、')}</span>
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {docker.updateSupported === true ||
              !images.some((image) => image.status === 'installed' || image.status === 'tagPresent') ? null : (
                <p className={styles.fieldHelp}>
                  当前节点没有声明可显式更新镜像，这里保留安装、核验与卸载；更新节点 Docker 插件后重新探测，才会出现「{IMAGE_UPDATE_LABEL}」。页面不会用安装请求替代更新。
                </p>
              )}

              {docker.removeSupported === true ||
              !images.some((image) => image.status === 'installed' || image.status === 'tagPresent') ? null : (
                <p className={styles.fieldHelp}>
                  当前节点没有声明可移除项目镜像，这里不显示卸载入口；更新节点 Docker 插件后重新探测。页面不会用安装或更新请求替代卸载。
                </p>
              )}

              {docker.removeSupported !== true ||
              !images.some(
                (image) =>
                  (image.status === 'installed' || image.status === 'tagPresent') && !isCompleteImageId(image.imageId),
              ) ? null : (
                <p className={styles.fieldHelp}>
                  部分条目没有完整的镜像 ID，卸载入口暂不显示；重新探测核对后再试，不能用短 ID 或猜测目标提交。
                </p>
              )}
            </>
          ) : null}

          {confirm === undefined ? null : (
            <Modal
              visible
              title={`${IMAGE_UPDATE_LABEL}？`}
              width={520}
              style={{ maxWidth: 'calc(100vw - 24px)' }}
              maskClosable={false}
              closable={!submitting}
              closeOnEsc={!submitting}
              confirmLoading={submitting}
              cancelButtonProps={{ disabled: submitting }}
              okButtonProps={{ disabled: confirmBlocked }}
              okText={IMAGE_UPDATE_LABEL}
              cancelText="取消"
              onCancel={closeConfirm}
              onOk={() => {
                if (confirmState.image === undefined) {
                  return;
                }
                const target = confirmState.image;
                void submit(target, 'update').then(() => {
                  if (mounted.current) {
                    setConfirm(undefined);
                  }
                });
              }}
            >
              <p className={styles.confirmLead}>
                将向目标节点重新拉取该标签镜像并重新核验，只更新本地的同标签镜像；不会停止、启动或重建任何现有容器。
              </p>
              <ul className={styles.confirmFacts}>
                <li>
                  <span className={styles.confirmLabel}>目标节点</span>
                  <span className={styles.confirmValue}>
                    {env.nodeName}（<span className={styles.monoId}>{env.nodeId}</span>）
                  </span>
                </li>
                <li>
                  <span className={styles.confirmLabel}>项目镜像</span>
                  <span className={styles.confirmValue}>
                    {(confirmState.image ?? confirm).name} ·{' '}
                    <span className={styles.monoId}>
                      {(confirmState.image ?? confirm).reference}
                    </span>
                  </span>
                </li>
                <li>
                  <span className={styles.confirmLabel}>当前状态</span>
                  <span className={styles.confirmValue}>
                    {confirmState.image === undefined ? '不在当前项目目录中' : imageStatusTag(confirmState.image).label}
                  </span>
                </li>
                <li>
                  <span className={styles.confirmLabel}>更新范围</span>
                  <span className={styles.confirmValue}>同标签镜像；不清理旧镜像，不影响运行中的容器</span>
                </li>
              </ul>
              {confirmState.stale ? (
                <p className={styles.fieldError}>{confirmState.reason ?? '该镜像状态已变化；请重新探测后再操作。'}</p>
              ) : confirmGate === undefined || confirmGate.allowed ? (
                <p className={styles.fieldHelp}>
                  结果可能是「已是最新」，也可能是标签指向了新构建；以节点任务终态为准。受理不等于完成，关闭弹窗后本页仍会按原操作编号继续查询。
                </p>
              ) : (
                <p className={styles.fieldError}>{confirmGate.reason ?? '当前不能更新该镜像。'}</p>
              )}
            </Modal>
          )}

          {removeTarget === undefined ? null : (
            <Modal
              visible
              title={`${IMAGE_REMOVE_LABEL}？`}
              width={520}
              style={{ maxWidth: 'calc(100vw - 24px)' }}
              maskClosable={false}
              closable={!submitting}
              closeOnEsc={!submitting}
              confirmLoading={submitting}
              cancelButtonProps={{ disabled: submitting }}
              okButtonProps={{ disabled: removeConfirmBlocked }}
              okType="danger"
              okText={IMAGE_REMOVE_LABEL}
              cancelText="取消"
              onCancel={closeRemoveConfirm}
              onOk={() => {
                const target = removeConfirmState.image;
                const expected = removeConfirmState.expectedImageId;
                if (target === undefined || expected === undefined || removeConfirmBlocked) {
                  return;
                }
                void submit(target, 'remove', expected).then(() => {
                  if (mounted.current) {
                    setRemoveTarget(undefined);
                  }
                });
              }}
            >
              <p className={styles.confirmLead}>
                将从目标节点移除该镜像的当前标签。不会删除其他标签、容器、卷或游戏数据；执行期间请不要用外部 Docker CLI 修改同一标签。
              </p>
              <ul className={styles.confirmFacts}>
                <li>
                  <span className={styles.confirmLabel}>目标节点</span>
                  <span className={styles.confirmValue}>
                    {env.nodeName}（<span className={styles.monoId}>{env.nodeId}</span>）
                  </span>
                </li>
                <li>
                  <span className={styles.confirmLabel}>项目镜像</span>
                  <span className={styles.confirmValue}>
                    {removeTarget.name} · <span className={styles.monoId}>{removeTarget.reference}</span>
                  </span>
                </li>
                <li>
                  <span className={styles.confirmLabel}>当前状态</span>
                  <span className={styles.confirmValue}>
                    {removeConfirmState.image === undefined
                      ? '不在当前项目目录中'
                      : imageStatusTag(removeConfirmState.image).label}
                  </span>
                </li>
                <li>
                  <span className={styles.confirmLabel}>镜像 ID</span>
                  <span className={styles.monoId}>
                    {removeConfirmState.expectedImageId ?? removeTarget.expectedImageId}
                  </span>
                </li>
                <li>
                  <span className={styles.confirmLabel}>卸载范围</span>
                  <span className={styles.confirmValue}>
                    只移除当前标签；其他标签、容器、卷与游戏数据不受影响
                  </span>
                </li>
              </ul>
              {removeConfirmState.stale ? (
                <p className={styles.fieldError}>
                  {removeConfirmState.reason ?? '该镜像状态已变化；请重新探测后再操作。'}
                </p>
              ) : removeConfirmGate === undefined || removeConfirmGate.allowed ? (
                <p className={styles.fieldHelp}>
                  节点会按确认的完整镜像 ID 核对本地标签；若发现 ID 已变化会拒绝本次卸载。受理不等于完成，关闭弹窗后本页仍会按原操作编号继续查询。
                </p>
              ) : (
                <p className={styles.fieldError}>{removeConfirmGate.reason ?? '当前不能卸载该镜像。'}</p>
              )}
            </Modal>
          )}
        </>
      )}
    </>
  );
}
