import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Button,
  Checkbox,
  InputNumber,
  Modal,
  Radio,
  RadioGroup,
  Skeleton,
  Switch,
  Tag,
  Toast,
} from '@douyinfe/semi-ui';
import { InlineNotice } from '../../../../components/InlineNotice';
import { DocsGuideButton } from '../../../../components/docsGuide/DocsGuideButton';
import {
  joinClassNames,
  useMinecraftTheme,
} from '../../../../components/minecraftTheme/MinecraftThemeContext';
import {
  instanceDetailApi,
  type InstanceEventPolicy,
  type InstanceEventRecord,
  type InstanceEventsView,
} from '../api';
import { messageOf } from '../../../../lib/format';
import {
  DEFAULT_EVENT_POLICY,
  eventKindLabel,
  eventOutcomeMeta,
  hasEventChanges,
  normalizeEventPolicy,
  validateEventPolicy,
} from './eventsModel';
import { formatChinaTimestamp } from '../../model';
import shared from '../detail.module.css';
import styles from './events.module.css';

interface EventsDialogProps {
  visible: boolean;
  instanceId: string;
  instanceName: string;
  /** 到期后不允许开启崩溃重启或自启动，只允许关闭 */
  expired: boolean;
  onClose: () => void;
  onSaved: () => void;
}

/** atMs 是 epoch 毫秒；统一按北京时间展示，与详情页时间口径一致 */
function formatMs(ms: number): string {
  return formatChinaTimestamp(new Date(ms).toISOString());
}

function attemptText(record: InstanceEventRecord): string {
  return record.attempt === null ? '—' : String(record.attempt);
}

function parseNumericInput(value: number | string, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

/** 事件结果的色调直接映射 Semi Tag 的同名颜色 */
function outcomeTone(tone: 'green' | 'amber' | 'red' | 'grey'): 'green' | 'amber' | 'red' | 'grey' {
  return tone;
}

/**
 * 事件管理：崩溃重启与随 Agent 自启动两类策略 + 实时观测。
 * 每次打开或换实例都重新拉取，防止旧实例状态串台；supported=false 只展示原因，不渲染零值策略。
 */
export function EventsDialog({ visible, instanceId, instanceName, expired, onClose, onSaved }: EventsDialogProps) {
  const mc = useMinecraftTheme();
  const [view, setView] = useState<InstanceEventsView | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<InstanceEventPolicy>(DEFAULT_EVENT_POLICY);
  const [version, setVersion] = useState(0);
  const [resetCircuit, setResetCircuit] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const load = useCallback(async (signalId: string) => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setLoadError(null);
    setFailure(null);
    try {
      const next = await instanceDetailApi.getEvents(signalId);
      if (requestSeqRef.current !== seq || next.instanceId !== signalId) {
        return;
      }
      setView(next);
      setVersion(next.version);
      setDraft(
        next.supported
          ? normalizeEventPolicy(next.events)
          : { crashRestart: { ...DEFAULT_EVENT_POLICY.crashRestart }, autoStart: { ...DEFAULT_EVENT_POLICY.autoStart } },
      );
      setResetCircuit(false);
    } catch (error: unknown) {
      if (requestSeqRef.current !== seq) {
        return;
      }
      setLoadError(`读取事件策略失败：${messageOf(error)}`);
    } finally {
      if (requestSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, []);

  // 打开、换实例、关闭重开都重新加载；回执代次或实例不匹配时丢弃，不写入界面
  useEffect(() => {
    if (!visible) {
      requestSeqRef.current += 1;
      return;
    }
    setView(null);
    setLoadError(null);
    void load(instanceId);
  }, [visible, instanceId, load]);

  const supported = view?.supported === true;
  const eventState = view?.eventState;
  const circuitOpen = eventState?.circuitOpen === true;
  const crashLast = eventState?.lastEvent?.kind === 'crash_restart' ? eventState.lastEvent : null;
  const autoLast = eventState?.lastEvent?.kind === 'auto_start' ? eventState.lastEvent : null;

  const patchCrash = (patch: Partial<InstanceEventPolicy['crashRestart']>) => {
    setDraft((previous) => ({ ...previous, crashRestart: { ...previous.crashRestart, ...patch } }));
  };
  const patchAuto = (patch: Partial<InstanceEventPolicy['autoStart']>) => {
    setDraft((previous) => ({ ...previous, autoStart: { ...previous.autoStart, ...patch } }));
  };

  const handleSubmit = async () => {
    if (view === null || !supported) {
      return;
    }
    const invalid = validateEventPolicy(draft);
    if (invalid !== null) {
      setFailure(invalid);
      return;
    }
    if (expired && (draft.crashRestart.enabled || draft.autoStart.enabled)) {
      setFailure('实例已到期，只能关闭崩溃重启或自启动，不能开启新的策略。');
      return;
    }
    setSaving(true);
    setFailure(null);
    try {
      const next = await instanceDetailApi.saveEvents(instanceId, {
        version,
        events: draft,
        resetCircuit,
      });
      // 回执若不是当前实例的（理论不可能），不当作成功关闭的依据
      if (next.instanceId !== instanceId) {
        throw new Error('保存回执的实例与当前不符，已放弃关闭；请刷新后核对。');
      }
      setView(next);
      setVersion(next.version);
      setDraft(normalizeEventPolicy(next.events));
      setResetCircuit(false);
      Toast.success({ content: `已保存「${instanceName}」的事件策略`, duration: 3 });
      onSaved();
    } catch (error: unknown) {
      setFailure(`保存事件策略失败：${messageOf(error)}`);
    } finally {
      setSaving(false);
    }
  };

  const crashStatusTag = (() => {
    if (!supported) {
      return null;
    }
    if (circuitOpen) {
      return (
        <Tag size="small" type="light" color="amber">
          熔断暂停
        </Tag>
      );
    }
    return draft.crashRestart.enabled ? (
      <Tag size="small" type="light" color="green">
        已开启
      </Tag>
    ) : (
      <Tag size="small" type="light" color="grey">
        未开启
      </Tag>
    );
  })();

  const autoStatusTag = (() => {
    if (!supported) {
      return null;
    }
    return draft.autoStart.enabled ? (
      <Tag size="small" type="light" color="green">
        已开启
      </Tag>
    ) : (
      <Tag size="small" type="light" color="grey">
        未开启
      </Tag>
    );
  })();

  return (
    <Modal
      title={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span>{`事件管理：${instanceName}`}</span>
          <DocsGuideButton articleId="automation" variant="icon" tooltipZIndex={1100} />
        </span>
      }
      visible={visible}
      className={joinClassNames(mc.active && mc.modalClass, mc.active && styles.mc, mc.active && shared.mcDetail)}
      width={640}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      bodyStyle={{ maxHeight: '68vh', overflowY: 'auto' }}
      maskClosable={false}
      closeOnEsc={!saving}
      onCancel={onClose}
      footer={
        <div className={styles.dialogFooter}>
          <Button onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button
            theme="solid"
            type="primary"
            loading={saving}
            disabled={!supported || loading || loadError !== null}
            onClick={() => void handleSubmit()}
          >
            保存策略
          </Button>
        </div>
      }
    >
      {expired ? (
        <div className={styles.warnBox} role="status">
          实例已到期，禁止开启崩溃重启或自启动（仅允许关闭）。
        </div>
      ) : null}

      {loading ? (
        <div className={styles.loadingBox} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={8} />} loading />
        </div>
      ) : null}

      {!loading && loadError !== null ? (
        <>
          <InlineNotice type="danger" description={loadError} />
          <div className={styles.warnBox} role="status">读取失败，可点击下方按钮重试。</div>
          <Button iconPosition="right" onClick={() => void load(instanceId)}>
            重试读取
          </Button>
        </>
      ) : null}

      {!loading && loadError === null && view !== null && !supported ? (
        <div className={styles.warnBox} role="status">
          当前节点不支持事件管理：{view.unsupportedReason ?? '节点版本较旧或未启用事件管理，本面板不展示策略配置。'}
        </div>
      ) : null}

      {!loading && loadError === null && view !== null && supported ? (
        <>
          {failure === null ? null : (
            <InlineNotice type="danger" description={failure} />
          )}

          <section className={styles.card} aria-label="崩溃重启策略">
            <header className={styles.cardHead}>
              <h4 className={styles.cardTitle}>崩溃重启</h4>
              {crashStatusTag}
              <Switch
                checked={draft.crashRestart.enabled}
                disabled={saving}
                aria-label="开关崩溃重启"
                onChange={(checked) => patchCrash({ enabled: checked })}
              />
            </header>
            <p className={shared.dialogNote}>
              进程意外自行退出时按下方标准自动重启；用户手动点击停止、立即终止、重启或到期/删除停机固定不触发。
            </p>
            <fieldset className={styles.configBox} disabled={!draft.crashRestart.enabled}>
              <legend className={shared.fieldLabel}>触发标准</legend>
              <RadioGroup
                value={draft.crashRestart.condition}
                disabled={!draft.crashRestart.enabled || saving}
                onChange={(event) => patchCrash({ condition: event.target.value as 'on_failure' | 'always' })}
              >
                <Radio value="on_failure">标准异常退出（非零退出码 / 信号终止 / OOM）</Radio>
                <Radio value="always">除手动停止外的所有自行退出（含退出码 0）</Radio>
              </RadioGroup>

              <div className={styles.numberRow}>
                <label className={shared.fieldLabel} htmlFor="events-crash-delay">
                  重启延迟（秒）
                </label>
                <InputNumber
                  id="events-crash-delay"
                  min={1}
                  max={300}
                  step={1}
                  precision={0}
                  disabled={!draft.crashRestart.enabled || saving}
                  value={draft.crashRestart.delaySeconds}
                  style={{ width: 120 }}
                  onChange={(value) => patchCrash({ delaySeconds: parseNumericInput(value, draft.crashRestart.delaySeconds) })}
                />
              </div>
              <div className={styles.numberRow}>
                <label className={shared.fieldLabel} htmlFor="events-crash-window">
                  稳定运行重置窗口（秒）
                </label>
                <InputNumber
                  id="events-crash-window"
                  min={10}
                  max={3600}
                  step={1}
                  precision={0}
                  disabled={!draft.crashRestart.enabled || saving}
                  value={draft.crashRestart.stableWindowSeconds}
                  style={{ width: 120 }}
                  onChange={(value) =>
                    patchCrash({ stableWindowSeconds: parseNumericInput(value, draft.crashRestart.stableWindowSeconds) })
                  }
                />
              </div>
              <div className={styles.numberRow}>
                <label className={shared.fieldLabel} htmlFor="events-crash-retries">
                  窗口内最大重试次数
                </label>
                <InputNumber
                  id="events-crash-retries"
                  min={0}
                  max={20}
                  step={1}
                  precision={0}
                  disabled={!draft.crashRestart.enabled || saving}
                  value={draft.crashRestart.maxRetries}
                  style={{ width: 120 }}
                  onChange={(value) => patchCrash({ maxRetries: parseNumericInput(value, draft.crashRestart.maxRetries) })}
                />
              </div>
              <p className={shared.fieldHint}>
                运行满稳定窗口后连续崩溃计数清零；最大重试次数填 0 表示窗口内不限次数。
              </p>
            </fieldset>

            <div className={styles.observe}>
              <div className={styles.observeTitle}>实时观测</div>
              <dl className={styles.observeList}>
                <div>
                  <dt>当前连续重试</dt>
                  <dd className={shared.mono}>{eventState?.crashRetries ?? 0}</dd>
                </div>
                {eventState?.pendingRestartAtMs != null ? (
                  <div>
                    <dt>计划重启</dt>
                    <dd>计划于 {formatMs(eventState.pendingRestartAtMs)}（北京时间）自动重启</dd>
                  </div>
                ) : null}
              </dl>
              {circuitOpen ? (
                <>
                  <div className={styles.warnBox} role="status">
                    熔断已触发：{eventState?.circuitReason ?? '窗口内重试次数达到上限，自动重启暂停'}。
                  </div>
                  <Checkbox
                    className={styles.resetRow}
                    checked={resetCircuit}
                    disabled={saving}
                    onChange={(event) => setResetCircuit(event.target.checked === true)}
                  >
                    保存时重置熔断状态
                  </Checkbox>
                </>
              ) : null}
              {crashLast !== null ? (
                <div className={styles.lastEvent}>
                  <div className={styles.lastEventHead}>
                    <span>{formatMs(crashLast.atMs)}（北京时间）</span>
                    <Tag size="small" type="light" color={outcomeTone(eventOutcomeMeta(crashLast.outcome).tone)}>
                      {eventOutcomeMeta(crashLast.outcome).label}
                    </Tag>
                  </div>
                  <div className={styles.lastEventMeta}>
                    第 {attemptText(crashLast)} 次尝试 · 退出码 {crashLast.exitCode === null ? '—' : crashLast.exitCode} · 信号{' '}
                    {crashLast.signal === null ? '—' : crashLast.signal}
                  </div>
                  {crashLast.message === '' ? null : (
                    <p className={styles.lastEventMessage}>{crashLast.message}</p>
                  )}
                </div>
              ) : (
                <p className={shared.note}>还没有崩溃重启记录。</p>
              )}
            </div>
          </section>

          <section className={styles.card} aria-label="随 Agent 自启动策略">
            <header className={styles.cardHead}>
              <h4 className={styles.cardTitle}>随 Agent 自启动</h4>
              {autoStatusTag}
              <Switch
                checked={draft.autoStart.enabled}
                disabled={saving}
                aria-label="开关随 Agent 自启动"
                onChange={(checked) => patchAuto({ enabled: checked })}
              />
            </header>
            <p className={shared.dialogNote}>
              当节点 Agent 启动时，自动启动处于已停止状态的本实例；同次 Agent 运行期间的插件热重载不会重复触发，
              运行中或状态未知的实例自动跳过。
            </p>
            <fieldset className={styles.configBox} disabled={!draft.autoStart.enabled}>
              <div className={styles.numberRow}>
                <label className={shared.fieldLabel} htmlFor="events-auto-delay">
                  启动延迟（秒）
                </label>
                <InputNumber
                  id="events-auto-delay"
                  min={0}
                  max={300}
                  step={1}
                  precision={0}
                  disabled={!draft.autoStart.enabled || saving}
                  value={draft.autoStart.delaySeconds}
                  style={{ width: 120 }}
                  onChange={(value) => patchAuto({ delaySeconds: parseNumericInput(value, draft.autoStart.delaySeconds) })}
                />
              </div>
              <p className={shared.fieldHint}>延迟用于多实例错峰启动，避免节点启动瞬间同时拉起全部实例。</p>
            </fieldset>
            {autoLast !== null ? (
              <div className={styles.observe}>
                <div className={styles.lastEvent}>
                  <div className={styles.lastEventHead}>
                    <span>最近一次自启动：{formatMs(autoLast.atMs)}（北京时间）</span>
                    <Tag size="small" type="light" color={outcomeTone(eventOutcomeMeta(autoLast.outcome).tone)}>
                      {eventOutcomeMeta(autoLast.outcome).label}
                    </Tag>
                  </div>
                  {autoLast.message === '' ? null : (
                    <p className={styles.lastEventMessage}>{autoLast.message}</p>
                  )}
                </div>
              </div>
            ) : (
              <p className={shared.note}>还没有随 Agent 自启动记录。</p>
            )}
          </section>

          <p className={shared.fieldHint}>
            事件类型：{eventKindLabel('crash_restart')}、{eventKindLabel('auto_start')}。保存成功后策略立即生效，
            版本号会递增；详情页将自动刷新。
          </p>
          {hasEventChanges(
            normalizeEventPolicy(view.events),
            draft,
            resetCircuit,
          ) ? null : (
            <p className={shared.note}>当前与已保存策略一致；可直接关闭或修改后再保存。</p>
          )}
        </>
      ) : null}
    </Modal>
  );
}
