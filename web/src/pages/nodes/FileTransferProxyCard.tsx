import { useEffect, useRef, useState } from 'react';
import { Button, Card, Input, Skeleton, Switch, Tag } from '@douyinfe/semi-ui';
import { IconGlobe, IconRefresh, IconServer } from '@douyinfe/semi-icons';
import { InlineNotice } from '../../components/InlineNotice';
import { DocsGuideButton } from '../../components/docsGuide/DocsGuideButton';
import { nodeFileTransferSettingsApi } from '../../api/nodeFileTransferSettings';
import { messageOf } from '../../lib/format';
import { showToastNotice } from '../../lib/notify';
import {
  PANEL_DOWNLOAD_LIMIT_KIBPS_MAX,
  composeFileTransferSettings,
  fileTransferEffectText,
  formatPanelDownloadLimit,
  isFileTransferDirty,
  isUncertainFileTransferSave,
  readFileTransferSettings,
  reconcileFileTransferSave,
  shouldApplyNodeFileTransfer,
  validatePanelDownloadLimitInput,
  type FileTransferSettings,
} from './fileTransferProxyModel';
import pageStyles from '../page.module.css';
import styles from './fileTransferProxy.module.css';

type Phase = 'loading' | 'ready' | 'error';

interface SaveFailure {
  tone: 'warning' | 'danger';
  text: string;
}

type ReconcileOutcome =
  | { state: 'confirmed'; value: FileTransferSettings }
  | { state: 'mismatch'; value: FileTransferSettings }
  | { state: 'unavailable'; reason: string };

interface FileTransferProxyCardProps {
  /** 当前节点的稳定 ID；所有读写都绑定它，换节点后迟到回执不写回 */
  nodeId: string;
  nodeName: string;
}

function describeSettings(value: FileTransferSettings): string {
  return `面板代理${value.panelProxyEnabled ? '开启' : '关闭'}、面板下载限速${formatPanelDownloadLimit(value.panelDownloadLimitKiBps)}`;
}

/**
 * 节点详情里的「文件传输设置」：按节点启停面板代理，并保存面板 → 普通用户的下载限速。
 * 默认值由服务端按登记地址决定，前端不推断；两个值同一次 PUT 原子保存。
 * 保存回执未知时只 GET 读回核对，不重发 PUT；关闭代理时保留限速值但不参与限速。
 */
export function FileTransferProxyCard({ nodeId, nodeName }: FileTransferProxyCardProps) {
  const [saved, setSaved] = useState<FileTransferSettings | undefined>(undefined);
  const [draftEnabled, setDraftEnabled] = useState(false);
  // 保留用户原始文本，不用 InputNumber 的 precision/min/max 在失焦时静默四舍五入或夹取。
  const [draftLimit, setDraftLimit] = useState('');
  const [phase, setPhase] = useState<Phase>('loading');
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [loadToken, setLoadToken] = useState(0);
  const [saving, setSaving] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [reconcileIntended, setReconcileIntended] = useState<FileTransferSettings | null>(null);
  const [saveFailure, setSaveFailure] = useState<SaveFailure | null>(null);
  const mounted = useRef(true);
  const currentNodeId = useRef(nodeId);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    currentNodeId.current = nodeId;
  }, [nodeId]);

  const appliesToCurrentNode = (requestNodeId: string) =>
    shouldApplyNodeFileTransfer({
      requestNodeId,
      currentNodeId: currentNodeId.current,
      mounted: mounted.current,
    });

  useEffect(() => {
    const requestNodeId = nodeId;
    const controller = new AbortController();
    let cancelled = false;
    // 换节点或重试时先清空上一节点的草稿、已保存值与保存回执
    setSaved(undefined);
    setDraftEnabled(false);
    setDraftLimit('');
    setPhase('loading');
    setLoadError(undefined);
    setSaveFailure(null);
    setReconcileIntended(null);
    nodeFileTransferSettingsApi
      .get(requestNodeId, controller.signal)
      .then((raw) => {
        const parsed = readFileTransferSettings(raw);
        if (!parsed.ok) {
          throw new Error('接口返回的节点文件传输设置无法识别，未按默认值或 0 处理');
        }
        if (cancelled || !appliesToCurrentNode(requestNodeId)) {
          return;
        }
        setSaved(parsed.value);
        setDraftEnabled(parsed.value.panelProxyEnabled);
        setDraftLimit(String(parsed.value.panelDownloadLimitKiBps));
        setPhase('ready');
      })
      .catch((error: unknown) => {
        if (cancelled || !appliesToCurrentNode(requestNodeId)) {
          return;
        }
        setPhase('error');
        setLoadError(messageOf(error));
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
    // appliesToCurrentNode 只读取 ref，换节点或重试时由 nodeId/loadToken 重建请求
  }, [nodeId, loadToken]);

  const validation = validatePanelDownloadLimitInput(draftLimit);
  const draftError = validation.ok
    ? undefined
    : draftLimit.trim() === ''
      ? '请填写 0 到 2147483647 的整数'
      : validation.message;
  const dirty =
    saved !== undefined &&
    isFileTransferDirty(saved, {
      panelProxyEnabled: draftEnabled,
      panelDownloadLimitKiBps: draftLimit,
    });
  const canSave =
    phase === 'ready' &&
    saved !== undefined &&
    validation.ok &&
    !saving &&
    !reconciling &&
    reconcileIntended === null;

  const applySaved = (value: FileTransferSettings, description: string) => {
    setSaved(value);
    setDraftEnabled(value.panelProxyEnabled);
    setDraftLimit(String(value.panelDownloadLimitKiBps));
    setSaveFailure(null);
    showToastNotice({
      type: 'success',
      title: `已保存「${nodeName}」的文件传输设置`,
      description,
      id: 'node-file-transfer-saved',
    });
  };

  /** 读回核对；节点已切换或组件已卸载时返回 null，不把旧回执写进当前视图 */
  const reconcileByReading = async (
    requestNodeId: string,
    intended: FileTransferSettings,
  ): Promise<ReconcileOutcome | null> => {
    try {
      const raw = await nodeFileTransferSettingsApi.get(requestNodeId);
      if (!appliesToCurrentNode(requestNodeId)) {
        return null;
      }
      const confirmed = reconcileFileTransferSave(intended, raw);
      if (confirmed.state === 'confirmed') {
        return { state: 'confirmed', value: confirmed.value };
      }
      if (confirmed.state === 'mismatch') {
        return { state: 'mismatch', value: confirmed.value };
      }
      return { state: 'unavailable', reason: '读回值缺失或无法识别' };
    } catch (error: unknown) {
      if (!appliesToCurrentNode(requestNodeId)) {
        return null;
      }
      return { state: 'unavailable', reason: `读回失败：${messageOf(error)}` };
    }
  };

  const applyReconcile = (
    outcome: ReconcileOutcome,
    intended: FileTransferSettings,
    prefix: string,
  ) => {
    if (outcome.state === 'confirmed') {
      setReconcileIntended(null);
      applySaved(
        intended,
        '保存回执未确认，已通过读取核实为已保存；没有自动重发。',
      );
      return;
    }
    if (outcome.state === 'mismatch') {
      setReconcileIntended(null);
      setSaved(outcome.value);
      setDraftEnabled(intended.panelProxyEnabled);
      setDraftLimit(String(intended.panelDownloadLimitKiBps));
      setSaveFailure({
        tone: 'warning',
        text: `${prefix}读回值为${describeSettings(outcome.value)}，与提交值${describeSettings(intended)}不一致；未自动重发。已得到可验证的当前值，请核对后再保存。`,
      });
      return;
    }
    setReconcileIntended(intended);
    setSaveFailure({
      tone: 'warning',
      text: `${prefix}${outcome.reason}；未读到可验证值前不能再次提交，请使用「刷新核对」。`,
    });
  };

  const handleSave = async () => {
    if (!canSave || saved === undefined || !validation.ok) {
      return;
    }
    const requestNodeId = nodeId;
    const composed = composeFileTransferSettings(draftEnabled, draftLimit);
    if (!composed.ok) {
      return;
    }
    const intended = composed.value;
    setSaving(true);
    setSaveFailure(null);
    try {
      const raw = await nodeFileTransferSettingsApi.save(requestNodeId, intended);
      if (!appliesToCurrentNode(requestNodeId)) {
        return;
      }
      const echoed = reconcileFileTransferSave(intended, raw);
      if (echoed.state === 'confirmed') {
        setReconcileIntended(null);
        applySaved(intended, fileTransferEffectText(intended.panelProxyEnabled, intended.panelDownloadLimitKiBps));
        return;
      }
      const outcome = await reconcileByReading(requestNodeId, intended);
      if (outcome === null) {
        return;
      }
      applyReconcile(outcome, intended, '保存响应无法确认，');
    } catch (error: unknown) {
      if (!appliesToCurrentNode(requestNodeId)) {
        return;
      }
      if (isUncertainFileTransferSave(error)) {
        const outcome = await reconcileByReading(requestNodeId, intended);
        if (outcome === null) {
          return;
        }
        applyReconcile(outcome, intended, '保存回执未确认，');
        return;
      }
      setSaveFailure({
        tone: 'danger',
        text: `保存「${nodeName}」的文件传输设置失败：${messageOf(error)}。未自动重试，请修正后重新保存。`,
      });
    } finally {
      if (mounted.current) {
        setSaving(false);
      }
    }
  };

  const handleReconcile = async () => {
    if (reconcileIntended === null || reconciling || saving) {
      return;
    }
    const requestNodeId = nodeId;
    const intended = reconcileIntended;
    setReconciling(true);
    setSaveFailure(null);
    const outcome = await reconcileByReading(requestNodeId, intended);
    if (outcome !== null) {
      applyReconcile(outcome, intended, '刷新核对时，');
    }
    if (mounted.current && appliesToCurrentNode(requestNodeId)) {
      setReconciling(false);
    }
  };

  const currentTag =
    saved === undefined ? (
      <Tag size="small" type="ghost" color="grey">
        {phase === 'error' ? '读取失败' : '读取中'}
      </Tag>
    ) : reconcileIntended !== null ? (
      <Tag size="small" type="light" color="amber">
        保存结果待核对
      </Tag>
    ) : (
      <Tag size="small" type="light" color={saved.panelProxyEnabled ? 'blue' : 'grey'}>
        {saved.panelProxyEnabled ? '当前生效：面板代理' : '当前生效：节点直连'}
      </Tag>
    );

  const controlsDisabled = saving || reconciling || reconcileIntended !== null;

  return (
    <Card
      className={pageStyles.card}
      title="文件传输设置"
      headerExtraContent={
        <div className={pageStyles.actions}>
          <DocsGuideButton articleId="instance-files" variant="icon" />
          {currentTag}
        </div>
      }
      aria-label={`文件传输设置：${nodeName}`}
    >
      {phase === 'loading' ? (
        <div className={styles.loadingBlock} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={5} />} loading />
        </div>
      ) : phase === 'error' ? (
        <div className={styles.stack}>
          <InlineNotice
            type="danger"
            title="读取文件传输设置失败"
            description={`${loadError ?? '未返回原因'}。这里不会用默认值或关闭状态冒充「${nodeName}」的已配置结果。`}
          />
          <div>
            <Button icon={<IconRefresh />} onClick={() => setLoadToken((value) => value + 1)}>
              重试读取
            </Button>
          </div>
        </div>
      ) : (
        <div className={styles.stack}>
          <p className={styles.description}>
            实例文件上传、下载和节点升级包上传共用此设置。服务端按节点登记地址决定默认方式：回环和局域网地址默认开启面板代理，其他地址默认直连。保存后仅对新签发的票据生效。
          </p>

          <div className={styles.proxyRow}>
            <div className={styles.proxyMain}>
              <span className={styles.proxyTitle} id="node-file-transfer-proxy-label">
                启用面板代理
              </span>
              <p className={styles.hint}>
                开启后由面板转发，占用面板带宽；关闭后浏览器必须能直连节点。管理员下载和升级包上传均不受实例文件下载限速影响。
              </p>
            </div>
            <div className={styles.switchWrap}>
              <span className={styles.switchState} role="status" aria-live="polite">
                {draftEnabled ? '已开启' : '已关闭'}
              </span>
              <Switch
                checked={draftEnabled}
                loading={saving}
                disabled={controlsDisabled}
                aria-labelledby="node-file-transfer-proxy-label"
                onChange={(checked) => {
                  setSaveFailure(null);
                  setDraftEnabled(checked);
                }}
              />
            </div>
          </div>

          <div className={styles.linkGrid} role="group" aria-label="两条实例文件下载链路">
            <div className={styles.linkItem}>
              <div className={styles.linkHead}>
                <span className={styles.linkIcon} aria-hidden="true">
                  <IconServer size="small" />
                </span>
                <span>节点下载限速</span>
                <Tag size="small" type="light" color={draftEnabled ? 'blue' : 'grey'}>
                  Agent → {draftEnabled ? '面板' : '用户'}
                </Tag>
              </div>
              <p className={styles.linkText}>
                由同页「节点下载限速」维护。代理开启时限制节点→面板这一段；关闭时直接限制节点→用户。超级管理下载始终不限速。
              </p>
            </div>
            <div className={styles.linkItem}>
              <div className={styles.linkHead}>
                <span className={styles.linkIcon} aria-hidden="true">
                  <IconGlobe size="small" />
                </span>
                <span>面板下载限速</span>
                <Tag size="small" type="light" color={draftEnabled ? 'blue' : 'grey'}>
                  面板 → 普通用户
                </Tag>
              </div>
              <p className={styles.linkText}>
                仅代理下载生效：开启时按下方上限转发；关闭代理时保留数值但不参与限速。超级管理下载始终不限速。
              </p>
            </div>
          </div>

          <div className={styles.fieldRow}>
            <div className={styles.field}>
              <label className={styles.fieldLabel} htmlFor="node-panel-download-limit">
                面板 → 普通用户每笔下载上限
              </label>
              <Input
                id="node-panel-download-limit"
                name="panelDownloadLimitKiBps"
                className={styles.limitInput}
                value={draftLimit}
                inputMode="numeric"
                autoComplete="off"
                spellCheck={false}
                placeholder="0"
                showClear
                suffix="KiB/s"
                disabled={controlsDisabled}
                aria-label={`节点「${nodeName}」的面板代理下载上限，单位 KiB/s，0 表示不限速`}
                aria-describedby="node-panel-download-limit-help"
                aria-invalid={draftError !== undefined ? 'true' : undefined}
                aria-errormessage={
                  draftError === undefined ? undefined : 'node-panel-download-limit-error'
                }
                onChange={(value) => {
                  setSaveFailure(null);
                  // 保留原始文本（含小数、越界或非法字符），交给下方校验提示，不静默改值。
                  setDraftLimit(value);
                }}
              />
              <p id="node-panel-download-limit-help" className={styles.hint}>
                允许 0 到 {PANEL_DOWNLOAD_LIMIT_KIBPS_MAX} 的整数；0
                表示不限速。上限按每笔代理下载独立计算，不是面板总带宽；关闭代理时保留该值但不生效。
              </p>
              {draftError === undefined ? null : (
                <p id="node-panel-download-limit-error" className={styles.fieldError} role="alert">
                  {draftError}
                </p>
              )}
            </div>

            <div className={styles.effectBlock}>
              <span className={styles.effectLabel}>保存后生效范围</span>
              <span className={styles.effectText}>
                {validation.ok
                  ? fileTransferEffectText(draftEnabled, validation.value)
                  : '填写合法整数后显示本次设置的实际影响。'}
              </span>
            </div>
          </div>

          {saveFailure === null ? null : (
            <InlineNotice
              type={saveFailure.tone}
              title={saveFailure.tone === 'danger' ? '保存文件传输设置失败' : '保存结果需要核对'}
              description={saveFailure.text}
            />
          )}

          <div className={styles.actions}>
            <span className={styles.dirtyText} role="status" aria-live="polite">
              {reconcileIntended !== null
                ? '保存结果尚未核实；读到当前值后才能再次提交'
                : dirty
                  ? '有未保存的修改'
                  : '已与当前生效值一致；保存会将当前值写入本节点设置'}
            </span>
            {reconcileIntended === null ? null : (
              <Button
                icon={<IconRefresh />}
                loading={reconciling}
                disabled={saving}
                onClick={() => void handleReconcile()}
              >
                刷新核对
              </Button>
            )}
            <Button
              theme="solid"
              type="primary"
              loading={saving}
              disabled={!canSave}
              onClick={() => void handleSave()}
            >
              保存文件传输设置
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}
