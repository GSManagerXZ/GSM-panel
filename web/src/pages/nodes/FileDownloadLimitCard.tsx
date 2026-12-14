import { useEffect, useRef, useState } from 'react';
import { Button, Card, Input, Skeleton, Tag } from '@douyinfe/semi-ui';
import { IconRefresh } from '@douyinfe/semi-icons';
import { InlineNotice } from '../../components/InlineNotice';
import { nodeFileDownloadSettingsApi } from '../../api/nodeFileDownloadSettings';
import { messageOf } from '../../lib/format';
import { showToastNotice } from '../../lib/notify';
import {
  USER_FILE_DOWNLOAD_LIMIT_KIBPS_MAX,
  fileDownloadLimitEffectText,
  formatFileDownloadLimit,
  isFileDownloadLimitDirty,
  isUncertainFileDownloadSave,
  readFileDownloadLimitSettings,
  reconcileFileDownloadSave,
  shouldApplyNodeFileDownload,
  validateFileDownloadLimitInput,
} from './fileDownloadLimitModel';
import pageStyles from '../page.module.css';
import styles from './fileDownloadLimit.module.css';

type Phase = 'loading' | 'ready' | 'error';

interface SaveFailure {
  tone: 'warning' | 'danger';
  text: string;
}

interface FileDownloadLimitCardProps {
  /** 当前节点的稳定 ID；所有读写都绑定它，换节点后迟到回执不写回 */
  nodeId: string;
  nodeName: string;
}

/**
 * 节点详情里的「节点下载限速」：按节点保存普通用户新签发实例文件下载的每笔上限。
 * 0 表示不限速；面板代理开启时作用于节点→面板，关闭时直接作用于节点→用户；超级管理始终不限速。
 * 离线或维护节点同样可读可写（只改面板主库）。保存回执未知时只 GET 读回核对，不重发 PUT；
 * 读取失败不用 0 或默认值冒充已配置状态。
 */
export function FileDownloadLimitCard({ nodeId, nodeName }: FileDownloadLimitCardProps) {
  const [saved, setSaved] = useState<number | undefined>(undefined);
  // 保留用户原始文本，不用 InputNumber 的 precision/min/max 在失焦时静默四舍五入或夹取。
  const [draft, setDraft] = useState('');
  const [phase, setPhase] = useState<Phase>('loading');
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [loadToken, setLoadToken] = useState(0);
  const [saving, setSaving] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [reconcileIntended, setReconcileIntended] = useState<number | null>(null);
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
    shouldApplyNodeFileDownload({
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
    setDraft('');
    setPhase('loading');
    setLoadError(undefined);
    setSaveFailure(null);
    setReconcileIntended(null);
    nodeFileDownloadSettingsApi
      .get(requestNodeId, controller.signal)
      .then((raw) => {
        const parsed = readFileDownloadLimitSettings(raw);
        if (!parsed.ok) {
          throw new Error('接口返回的节点文件下载限速值无法识别，未按 0 或不限速处理');
        }
        if (cancelled || !appliesToCurrentNode(requestNodeId)) {
          return;
        }
        setSaved(parsed.value);
        setDraft(String(parsed.value));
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

  const validation = validateFileDownloadLimitInput(draft);
  const draftError = validation.ok
    ? undefined
    : draft.trim() === ''
      ? '请填写 0 到 2147483647 的整数'
      : validation.message;
  const dirty = saved !== undefined && isFileDownloadLimitDirty(saved, draft);
  const canSave =
    phase === 'ready' &&
    saved !== undefined &&
    validation.ok &&
    dirty &&
    !saving &&
    !reconciling &&
    reconcileIntended === null;

  const applySaved = (value: number, description: string) => {
    setSaved(value);
    setDraft(String(value));
    setSaveFailure(null);
    showToastNotice({
      type: 'success',
      title: `已保存「${nodeName}」的文件下载限速`,
      description,
      id: 'node-file-download-saved',
    });
  };

  type ReconcileOutcome =
    | { state: 'confirmed'; value: number }
    | { state: 'mismatch'; value: number }
    | { state: 'unavailable'; reason: string };

  /** 读回核对；节点已切换或组件已卸载时返回 null，不把旧回执写进当前视图 */
  const reconcileByReading = async (
    requestNodeId: string,
    intended: number,
  ): Promise<ReconcileOutcome | null> => {
    try {
      const raw = await nodeFileDownloadSettingsApi.get(requestNodeId);
      if (!appliesToCurrentNode(requestNodeId)) {
        return null;
      }
      const confirmed = reconcileFileDownloadSave(intended, raw);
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

  const applyReconcile = (outcome: ReconcileOutcome, intended: number, prefix: string) => {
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
      setDraft(String(intended));
      setSaveFailure({
        tone: 'warning',
        text: `${prefix}读回值为 ${formatFileDownloadLimit(outcome.value)}，与提交值 ${formatFileDownloadLimit(intended)} 不一致；未自动重发。已得到可验证的当前值，请核对后再保存。`,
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
    const intended = validation.value;
    setSaving(true);
    setSaveFailure(null);
    try {
      const raw = await nodeFileDownloadSettingsApi.save(requestNodeId, intended);
      if (!appliesToCurrentNode(requestNodeId)) {
        return;
      }
      const echoed = readFileDownloadLimitSettings(raw);
      if (echoed.ok && echoed.value === intended) {
        setReconcileIntended(null);
        applySaved(intended, fileDownloadLimitEffectText(intended));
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
      if (isUncertainFileDownloadSave(error)) {
        const outcome = await reconcileByReading(requestNodeId, intended);
        if (outcome === null) {
          return;
        }
        applyReconcile(outcome, intended, '保存回执未确认，');
        return;
      }
      setSaveFailure({
        tone: 'danger',
        text: `保存「${nodeName}」的文件下载限速失败：${messageOf(error)}。未自动重试，请修正后重新保存。`,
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
      <Tag size="small" type="light" color={saved === 0 ? 'grey' : 'blue'}>
        {saved === 0 ? '本节点不限速' : `本节点 ${formatFileDownloadLimit(saved)}`}
      </Tag>
    );

  return (
    <Card
      className={pageStyles.card}
      title="节点下载限速"
      headerExtraContent={currentTag}
      aria-label={`节点下载限速：${nodeName}`}
    >
      {phase === 'loading' ? (
        <div className={styles.loadingBlock} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={4} />} loading />
        </div>
      ) : phase === 'error' ? (
        <div className={styles.stack}>
          <InlineNotice
            type="danger"
            title="读取节点文件下载限速失败"
            description={`${loadError ?? '未返回原因'}。这里不会用 0 或不限速冒充「${nodeName}」的已配置状态。`}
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
            仅限制普通用户从节点「{nodeName}」发起的新实例文件下载：浏览器与 MCP
            共用签票，按每笔下载独立计算，不是节点总带宽。单位 KiB/s，填写 0
            表示不限速。面板代理开启时，本上限作用于节点→面板这一段；关闭时代理不参与，直接作用于节点→用户。
            超级管理下载始终不限速；已签发下载、上传、文本预览与离线下载不受影响。
            保存只写面板主库，节点离线或维护时也能修改。
          </p>

          <div className={styles.fieldRow}>
            <div className={styles.field}>
              <label className={styles.fieldLabel} htmlFor="node-file-download-limit">
                本节点每笔下载上限
              </label>
              <Input
                id="node-file-download-limit"
                name="userFileDownloadLimitKiBps"
                className={styles.limitInput}
                value={draft}
                inputMode="numeric"
                autoComplete="off"
                spellCheck={false}
                placeholder="0"
                showClear
                suffix="KiB/s"
                disabled={saving || reconciling || reconcileIntended !== null}
                aria-label={`节点「${nodeName}」的普通用户每笔文件下载上限，单位 KiB/s，0 表示不限速`}
                aria-describedby="node-file-download-limit-help"
                aria-invalid={draftError !== undefined ? 'true' : undefined}
                aria-errormessage={
                  draftError === undefined ? undefined : 'node-file-download-limit-error'
                }
                onChange={(value) => {
                  setSaveFailure(null);
                  // 保留原始文本（含小数、越界或非法字符），交给下方校验提示，不静默改值。
                  setDraft(value);
                }}
              />
              <p id="node-file-download-limit-help" className={styles.hint}>
                允许 0 到 {USER_FILE_DOWNLOAD_LIMIT_KIBPS_MAX} 的整数；0
                表示不限速。上限按每笔下载独立计算，不是账号或节点总带宽。
              </p>
              {draftError === undefined ? null : (
                <p id="node-file-download-limit-error" className={styles.fieldError} role="alert">
                  {draftError}
                </p>
              )}
            </div>

            <div className={styles.effectBlock}>
              <span className={styles.effectLabel}>保存后生效范围</span>
              <span className={styles.effectText}>
                {validation.ok
                  ? fileDownloadLimitEffectText(validation.value)
                  : '填写合法整数后显示本次设置的实际影响。'}
              </span>
            </div>
          </div>

          {saveFailure === null ? null : (
            <InlineNotice
              type={saveFailure.tone}
              title={saveFailure.tone === 'danger' ? '保存限速失败' : '保存结果需要核对'}
              description={saveFailure.text}
            />
          )}

          <div className={styles.actions}>
            <span className={styles.dirtyText} role="status" aria-live="polite">
              {reconcileIntended !== null
                ? '保存结果尚未核实；读到当前值后才能再次提交'
                : dirty
                  ? '有未保存的修改'
                  : '已与保存值一致'}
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
              保存本节点限速
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}
