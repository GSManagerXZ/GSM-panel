import { useCallback, useState } from 'react';
import { Banner, Button, Descriptions, Modal, Skeleton, Tag, Typography } from '@douyinfe/semi-ui';
import { IconRefresh, IconVersionStroked } from '@douyinfe/semi-icons';
import {
  PanelApplyError,
  applyPanelUpgrade,
  type InspectionResult,
  type PanelUpgradeApplication,
} from '../../api/systemUpgrade';
import { useApplicationPolling } from '../../hooks/useApplicationPolling';
import { formatUtc, messageOf } from '../../lib/format';
import {
  applicationStatusMeta,
  applyUnavailableText,
  clearApplyReconciliation,
  readApplyReconciliationFor,
  signatureMeta,
  storeApplyReconciliation,
  textOr,
  type ApplyFailureOutcome,
  type ApplyReconciliation,
} from '../../lib/systemUpgrade';
import { nodeAgentIncluded } from '../../lib/systemUpgradeNode';
import pageStyles from '../page.module.css';
import styles from './upgrade.module.css';

interface PanelApplyProps {
  inspectionId: string;
  /** 预检仍在时提供：用于展示目标版本并给出确认入口 */
  result?: InspectionResult;
  /** 预检已失效（例如面板重启后）时，按本机保存的确认记录只读回执 */
  stored?: ApplyReconciliation;
  /** 恢复模式下用户核对完成、清除本地记录后，由页面卸载本面板 */
  onDiscard?: () => void;
}

function readTime(updatedAt: number | undefined): string {
  return updatedAt === undefined ? '尚未读取' : `${new Date(updatedAt).toISOString().slice(11, 19)}Z`;
}

/** 本地记录的时间戳可能来自旧版本或被外部改写，超出范围时只显示「—」 */
function clockText(time: number): string {
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? '—' : formatUtc(date.toISOString());
}

/** 接口给出的原因可能已带句末标点，拼接提示前先去掉，避免出现「。。」 */
function withoutPeriod(text: string): string {
  return text.trim().replace(/[。！？.!?]+$/u, '');
}

/**
 * 面板自升级：只有预检报告 applyAvailable=true 时才显示确认入口。
 * 发出确认前先把对账记录写入本标签页；之后只按原预检编号读取持久回执，
 * 断线、重连或页面重载都不会自动重发确认。
 */
export function PanelApply({ inspectionId, result, stored, onDiscard }: PanelApplyProps) {
  // 没有预检结果时只能按本机确认记录读取回执，不能发起新的确认
  const resumed = result === undefined;
  const applyAvailable = result?.applyAvailable === true;
  const targetVersion = (result?.panel?.version ?? stored?.version ?? '').trim();
  const currentVersion = (result?.panel?.currentVersion ?? '').trim();
  const archiveSha256 = (result?.archiveSha256 ?? stored?.archiveSha256 ?? '').trim();
  const signature = result === undefined ? undefined : signatureMeta(result.signatureStatus ?? '');
  const agentIncluded = result !== undefined && nodeAgentIncluded(result);

  const [record, setRecord] = useState<ApplyReconciliation | undefined>(() =>
    stored ?? readApplyReconciliationFor(inspectionId),
  );
  const [accepted, setAccepted] = useState<PanelUpgradeApplication | undefined>(undefined);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitFailure, setSubmitFailure] = useState<{
    text: string;
    outcome: ApplyFailureOutcome;
  } | null>(null);

  const polling = useApplicationPolling(inspectionId, applyAvailable || record !== undefined);
  const application = polling.data ?? accepted;
  const statusMeta = application === undefined ? undefined : applicationStatusMeta(application.status);
  // 提交过程中上一次探测的 404 已过期，不能当作本次确认的结论
  const missing = polling.failureKind === 'missing' && !submitting;
  const tracking = application !== undefined || record !== undefined;

  const submitConfirm = useCallback(async () => {
    if (submitting) {
      return;
    }
    setSubmitting(true);
    setSubmitFailure(null);
    // 先保存对账记录再发请求：即使响应丢失或页面被关闭，重载后也只会按编号读取，不会重发
    const reconciliation: ApplyReconciliation = {
      inspectionId,
      version: targetVersion,
      archiveSha256,
      startedAt: Date.now(),
    };
    storeApplyReconciliation(reconciliation);
    setRecord(reconciliation);
    try {
      const applicationReceipt = await applyPanelUpgrade(inspectionId);
      setAccepted(applicationReceipt);
      setConfirmOpen(false);
      polling.reload();
    } catch (error: unknown) {
      const outcome = error instanceof PanelApplyError ? error.outcome : 'uncertain';
      const text = messageOf(error);
      setSubmitFailure({ text, outcome });
      if (outcome === 'rejected') {
        // 后端明确没有受理：这次不会执行，可以回到确认入口
        clearApplyReconciliation();
        setRecord(undefined);
      } else {
        // 可能已经受理：保留记录，按编号读取回执
        setConfirmOpen(false);
        polling.reload();
      }
    } finally {
      setSubmitting(false);
    }
  }, [submitting, inspectionId, targetVersion, archiveSha256, polling]);

  // 只有后端明确说没有该编号的记录、且用户核对过之后，才允许重新确认
  const allowReconfirm = useCallback(() => {
    clearApplyReconciliation();
    setRecord(undefined);
    setAccepted(undefined);
    setSubmitFailure(null);
    polling.reload();
  }, [polling]);

  // 预检已失效时没有确认入口：核对完成后只清除本地记录，由页面卸载本面板
  const finishResumed = useCallback(() => {
    clearApplyReconciliation();
    onDiscard?.();
  }, [onDiscard]);

  const closeConfirm = useCallback(() => {
    if (!submitting) {
      setConfirmOpen(false);
    }
  }, [submitting]);

  const applyNote = applyAvailable
    ? '可应用由后端判定：包通过本机发行公钥验证，并与当前平台、架构和 SQLite schema 相符。'
    : applyUnavailableText(result?.applyUnavailableReason);

  const confirmFacts = [
    {
      key: '目标版本',
      value: (
        <span className={pageStyles.mono}>
          {textOr(targetVersion)}（当前 {textOr(currentVersion)}）
        </span>
      ),
    },
    {
      key: '预检编号',
      value: <span className={`${pageStyles.mono} ${pageStyles.wrapAny}`}>{inspectionId}</span>,
    },
    {
      key: '整包 SHA-256',
      value: (
        <span className={`${pageStyles.mono} ${pageStyles.wrapAny}`} title={archiveSha256}>
          {textOr(archiveSha256)}
        </span>
      ),
    },
  ];

  const trackingFacts = [
    {
      key: '升级编号',
      value: (
        <span className={`${pageStyles.mono} ${pageStyles.wrapAny}`}>
          {application?.id ?? record?.inspectionId ?? inspectionId}
        </span>
      ),
    },
    {
      key: '目标版本',
      value: <span className={pageStyles.mono}>{textOr(application?.version ?? record?.version)}</span>,
    },
    {
      key: '整包 SHA-256',
      value: (
        <span
          className={`${pageStyles.mono} ${pageStyles.wrapAny}`}
          title={application?.archiveSha256 ?? record?.archiveSha256}
        >
          {textOr(application?.archiveSha256 ?? record?.archiveSha256)}
        </span>
      ),
    },
  ];

  const statusBanner = (() => {
    if (missing || application === undefined || statusMeta === undefined) {
      return null;
    }
    switch (application.status) {
      case 'pending':
        return (
          <Banner
            type="warning"
            fullMode={false}
            bordered
            icon={null}
            closeIcon={null}
            title="面板会短暂断开"
            description="独立执行器正在切换并重启面板，本页可能暂时无法访问。恢复连接不代表升级成功，只有这里的回执状态能证明结果；不要重复确认。"
          />
        );
      case 'succeeded':
        return (
          <Banner
            type="success"
            fullMode={false}
            bordered
            icon={null}
            closeIcon={null}
            title="新版面板已启动并通过就绪检查"
            description={
              resumed
                ? '当前页面由新版面板提供；若仍显示旧版本，请强制刷新浏览器缓存。'
                : '内嵌前端随面板一起更新。重新加载页面即可使用新版本；若仍显示旧版本，请强制刷新。'
            }
          />
        );
      case 'failed':
        return (
          <Banner
            type="danger"
            fullMode={false}
            bordered
            icon={null}
            closeIcon={null}
            title="本次升级没有应用"
            description="原构建保持不变。请使用同批统一安装入口查看状态与日志，不要在这里重复确认。"
          />
        );
      case 'rolled_back':
        return (
          <Banner
            type="warning"
            fullMode={false}
            bordered
            icon={null}
            closeIcon={null}
            title="升级失败，原面板已恢复"
            description="执行器已按原事务恢复原构建并重新启动。请使用同批统一安装入口查看日志确认原因，不要重复确认。"
          />
        );
      case 'recovery_required':
        return (
          <Banner
            type="danger"
            fullMode={false}
            bordered
            icon={null}
            closeIcon={null}
            title="升级结果尚未安全确认"
            description="这个状态也可能只是等待回执超时。请先到本机安装入口处理并核对；处理完成后可点「刷新状态」按同一编号重新查询，页面不会自动重发确认，也不要根据页面能否打开判断结果。"
          />
        );
      default:
        return (
          <Banner
            type="info"
            fullMode={false}
            bordered
            icon={null}
            closeIcon={null}
            title="接口返回了未识别的升级状态"
            description="状态按原值显示，页面不推测结果。请使用同批统一安装入口核对。"
          />
        );
    }
  })();

  const readFailureBanner = (() => {
    if (missing) {
      return (
        <Banner
          type="warning"
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          title="没有找到这个编号的确认记录"
          description={
            accepted === undefined
              ? '本标签页记录过一次确认，但面板没有这个编号的升级回执：确认可能没有送达，或记录不属于当前账号。请先到本机安装入口核对实际状态，确认之后再决定是否重新确认；页面不会自动重发。'
              : '面板返回过「已接受确认」，但这次读取没有找到对应记录。请先到本机安装入口核对实际状态，不要重复确认。'
          }
        />
      );
    }
    if (polling.failureKind === 'auth') {
      return (
        <Banner
          type="danger"
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          title="登录状态已失效"
          description="请重新登录后按原预检编号核对升级结果；页面不会自动重发确认。"
        />
      );
    }
    if (polling.failureKind === 'forbidden') {
      return (
        <Banner
          type="danger"
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          title="当前账号无法读取这条升级记录"
          description="只有确认该升级的超级管理员可以查询。请使用原账号核对；页面不会自动重发确认。"
        />
      );
    }
    if (polling.error === undefined) {
      return null;
    }
    // 等待回执期间连不上面板是执行器重启的预期现象，用警告色；其余读取失败仍按错误显示
    const pendingDisconnect = application?.status === 'pending';
    return (
      <Banner
        type={pendingDisconnect ? 'warning' : 'danger'}
        fullMode={false}
        bordered
        icon={null}
        closeIcon={null}
        title={
          polling.exhausted
            ? pendingDisconnect
              ? '面板仍未恢复，已停止自动读取'
              : '已停止自动读取升级回执'
            : pendingDisconnect
              ? '面板正在重启或暂时不可达'
              : '读取升级回执失败'
        }
        description={
          polling.exhausted
            ? `${withoutPeriod(polling.error)}。已连续失败 ${polling.failures} 次，页面不再自动重试；请到本机安装入口核对，或在面板恢复后点「刷新状态」按同一编号重新查询。`
            : `${withoutPeriod(polling.error)}。${pendingDisconnect ? '升级可能仍在进行，面板恢复后会自动继续读取。' : '页面会按间隔继续重试。'}（已连续失败 ${polling.failures} 次）`
        }
      />
    );
  })();

  const trackingBody = (
    <>
      {submitFailure?.outcome === 'uncertain' ? (
        <Banner
          type="warning"
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          title="确认结果未知"
          description={`${withoutPeriod(submitFailure.text)}。页面不会自动重发确认，正在按原编号读取回执。`}
        />
      ) : null}

      {readFailureBanner}

      {application === undefined ? (
        <Skeleton active placeholder={<Skeleton.Paragraph rows={3} />} loading />
      ) : (
        <>
          <Descriptions align="left" data={trackingFacts} />
          <p className={styles.statusLine}>
            {textOr(application.message, statusMeta?.description ?? '面板没有返回状态说明。')}
          </p>
          <div className={styles.metaRow}>
            <span>
              读取于<span className={pageStyles.mono}>{readTime(polling.updatedAt)}</span>
            </span>
            {record === undefined ? null : (
              <span>
                确认发起于<span className={pageStyles.mono}>{clockText(record.startedAt)}</span>
              </span>
            )}
            {polling.failures > 0 ? <span>连续读取失败 {polling.failures} 次</span> : null}
          </div>
        </>
      )}

      {statusBanner}

      {resumed ? (
        <p className={styles.note}>
          预检记录已失效（例如面板在升级或重启后过期），这里只按本机保存的确认记录读取持久回执；页面不会重新上传、预检或重发确认。需要再次升级时，请重新选择发行包并预检。
        </p>
      ) : null}

      <div className={styles.actions}>
        {!resumed && application?.status === 'succeeded' ? (
          <Button type="primary" icon={<IconVersionStroked />} onClick={() => window.location.reload()}>
            重新加载页面
          </Button>
        ) : null}
        <Button icon={<IconRefresh />} onClick={polling.reload}>
          刷新状态
        </Button>
        {resumed ? (
          <Button theme="borderless" onClick={finishResumed}>
            结束核对并清除本地记录
          </Button>
        ) : missing && record !== undefined ? (
          <Button theme="borderless" onClick={allowReconfirm}>
            我已核对，允许重新确认
          </Button>
        ) : null}
      </div>
    </>
  );

  const idleBody =
    result === undefined ? null : (
      <>
        <Descriptions
          align="left"
          data={[
            {
              key: '目标版本',
              value: <span className={pageStyles.mono}>{textOr(targetVersion)}</span>,
            },
            {
              key: '当前运行',
              value: <span className={pageStyles.mono}>{textOr(currentVersion)}</span>,
            },
            {
              key: '发行签名',
              value: (
                <Tag size="small" color={signature?.tone ?? 'grey'}>
                  {signature?.label ?? '未返回'}
                </Tag>
              ),
            },
          ]}
        />

      {applyAvailable ? (
        <p className={styles.note}>{applyNote}</p>
      ) : (
        <>
          <Banner
            type="info"
            fullMode={false}
            bordered
            icon={null}
            closeIcon={null}
            title="这个包不能应用面板升级"
            description={applyNote}
          />
          <p className={styles.note}>
            {agentIncluded
              ? '预检结果仍可查看；页面不会执行面板升级。节点 Agent 升级在下方独立确认，需重新判断节点资格；是否信任发行方与执行器配置由本机安装入口负责。'
              : '预检结果仍可查看；页面不会执行面板升级。包内没有 Agent 本体，不提供节点升级；是否信任发行方与执行器配置由本机安装入口负责。'}
          </p>
        </>
      )}

      {submitFailure?.outcome === 'rejected' ? (
        <Banner
          type="danger"
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          title="确认未受理"
          description={submitFailure.text}
        />
      ) : null}

      {applyAvailable ? (
        <div className={styles.actions}>
          <Button
            type="primary"
            theme="solid"
            icon={<IconVersionStroked />}
            disabled={submitting}
            onClick={() => {
              setSubmitFailure(null);
              setConfirmOpen(true);
            }}
          >
            确认应用面板升级
          </Button>
        </div>
      ) : null}

      <p className={styles.note}>
        只切换面板程序：Go 后端与内嵌前端一起更新，不更新 Agent、插件、节点或独立运行实例。解包、切换与重启由本机已部署的独立执行器完成，网页不执行包内程序。
      </p>
    </>
  );

  // 既没有可确认的预检、也没有本机确认记录时不占用版面
  if (!tracking && result === undefined) {
    return null;
  }

  return (
    <section className={styles.panel} aria-labelledby="upgrade-apply-title">
      <div className={styles.panelHead}>
        <div className={styles.headText}>
          <Typography.Title heading={5} component="h2" id="upgrade-apply-title" className={styles.panelTitle}>
            面板自升级
          </Typography.Title>
          <p className={styles.panelMeta}>
            {tracking
              ? resumed
                ? '预检记录已失效：按本机保存的确认记录读取持久回执；不会重新上传、预检或重发确认。'
                : '按原预检编号读取持久回执；断线或重载都不会自动重发确认。'
              : '确认后才交给本机执行器；页面本身不替换文件、不重启服务。'}
          </p>
        </div>
        {tracking ? (
          statusMeta === undefined ? (
            <Tag color="grey">读取中</Tag>
          ) : (
            <Tag color={statusMeta.tone}>{statusMeta.label}</Tag>
          )
        ) : (
          <Tag color={applyAvailable ? 'green' : 'grey'}>{applyAvailable ? '可应用' : '不可应用'}</Tag>
        )}
      </div>

      <span className={styles.srOnly} aria-live="polite">
        {tracking && statusMeta !== undefined ? `升级状态：${statusMeta.label}` : ''}
      </span>

      {tracking ? (
        <div aria-busy={application === undefined} className={styles.stack}>
          {trackingBody}
        </div>
      ) : (
        idleBody
      )}

      {resumed ? null : (
        <Modal
          visible={confirmOpen}
          title="确认应用面板升级"
          onCancel={closeConfirm}
          footer={null}
          maskClosable={false}
          closeOnEsc={!submitting}
          closable={!submitting}
          width={560}
          style={{ maxWidth: 'calc(100vw - 24px)' }}
          bodyStyle={{ maxHeight: '70vh', overflowY: 'auto' }}
        >
          <Descriptions align="left" data={confirmFacts} />
          <p className={styles.note}>
            确认只切换面板：Go 后端与内嵌前端一起更新到目标版本；不更新 Agent、插件、节点或独立运行实例。
          </p>
          <Banner
            type="warning"
            fullMode={false}
            bordered
            icon={null}
            closeIcon={null}
            title="面板会短暂断开并重启"
            description="期间本页可能无法访问或出现连接错误。恢复连接不代表升级成功，需要回到本页按原编号查看回执；确认后页面不会自动重发。失败时执行器按原事务恢复原构建并重新启动。"
          />
          {submitFailure?.outcome === 'rejected' ? (
            <Banner
              type="danger"
              fullMode={false}
              bordered
              icon={null}
              closeIcon={null}
              title="确认未受理"
              description={submitFailure.text}
            />
          ) : null}
          <div className={pageStyles.dialogActions}>
            <Button htmlType="button" disabled={submitting} onClick={closeConfirm}>
              取消
            </Button>
            <Button type="primary" theme="solid" loading={submitting} onClick={submitConfirm}>
              确认应用并重启面板
            </Button>
          </div>
        </Modal>
      )}
    </section>
  );
}
