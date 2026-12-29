import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Modal, Skeleton, Tag } from '@douyinfe/semi-ui';
import { InlineNotice } from '../../../../components/InlineNotice';
import {
  joinClassNames,
  useMinecraftTheme,
} from '../../../../components/minecraftTheme/MinecraftThemeContext';
import { instanceDetailApi } from '../api';
import { messageOf } from '../../../../lib/format';
import {
  actionLabel,
  formatInTimeZone,
  remainingRunsText,
  ruleWithZone,
  runPointText,
  runStatusMeta,
  type Schedule,
  type ScheduleRun,
} from './model';
import shared from '../detail.module.css';
import styles from './schedules.module.css';

interface ScheduleRunsDialogProps {
  visible: boolean;
  instanceId: string;
  schedule: Schedule;
  genericBackup?: boolean;
  onClose: () => void;
}

/**
 * 执行记录：只读查询该任务的历史与在途执行。
 * 服务端保留最近 100 条已结束执行与所有在途 / 待核查记录；这里不改任何状态，也重试需手动操作派发。
 */
export function ScheduleRunsDialog({
  visible,
  instanceId,
  schedule,
  genericBackup = false,
  onClose,
}: ScheduleRunsDialogProps) {
  const mc = useMinecraftTheme();
  const [runs, setRuns] = useState<ScheduleRun[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);
  const zone = schedule.rule?.timeZone ?? 'UTC';

  const load = useCallback(async () => {
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    try {
      const view = await instanceDetailApi.scheduleRuns(instanceId, schedule.id);
      if (seqRef.current !== seq) {
        return;
      }
      // 回显的任务编号不一致时不能把别的任务记录贴过来
      if (view.scheduleId !== undefined && view.scheduleId !== schedule.id) {
        throw new Error('执行记录回显的任务与当前任务不一致，已放弃展示；请关闭后重新打开。');
      }
      setRuns(Array.isArray(view.runs) ? view.runs : []);
    } catch (caught: unknown) {
      if (seqRef.current !== seq) {
        return;
      }
      setError(`读取执行记录失败：${messageOf(caught)}`);
    } finally {
      if (seqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [instanceId, schedule.id]);

  useEffect(() => {
    if (!visible) {
      seqRef.current += 1;
      return;
    }
    setRuns(null);
    setError(null);
    void load();
  }, [visible, load]);

  const runCount = runs?.length ?? 0;

  return (
    <Modal
      title={`执行记录：${schedule.name}`}
      visible={visible}
      className={joinClassNames(mc.active && mc.modalClass, mc.active && styles.mc, mc.active && shared.mcDetail)}
      width={720}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      bodyStyle={{ maxHeight: '60vh', overflowY: 'auto' }}
      maskClosable={false}
      onCancel={onClose}
      footer={
        <div className={styles.dialogFooter}>
          <Button onClick={() => void load()} loading={loading}>
            刷新记录
          </Button>
          <Button theme="solid" type="primary" onClick={onClose}>
            关闭
          </Button>
        </div>
      }
    >
      <p className={styles.metaText}>
        {ruleWithZone(schedule.rule)} · {remainingRunsText(schedule.remainingRuns, schedule.status)}
      </p>
      <p className={styles.fieldHint}>
        面板保留最近 100 条已结束执行以及全部在途、待核查记录；离线、实例忙碌或错过的跳过也会记录，
        连续跳过可能合并成一条并按「跳过区间」展示。时刻按任务时区显示，回执不明的步骤显示为待核查；
        打开本窗口不会重发任何动作。
      </p>

      {loading ? (
        <div className={styles.loadingBox} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
        </div>
      ) : null}

      {!loading && error !== null ? (
        <>
          <InlineNotice type="danger" description={error} />
          <div className={styles.addRow}>
            <Button onClick={() => void load()}>重试读取</Button>
          </div>
        </>
      ) : null}

      {!loading && error === null && runs !== null ? (
        runCount === 0 ? (
          <div className={styles.warnBox} role="status">
            还没有执行记录。任务到点被认领后会出现在这里；离线、实例忙碌或错过的时点同样会记为「已跳过」，
            连续跳过可能合并成一条区间记录。
          </div>
        ) : (
          <>
            <p className={shared.fieldHint} role="status">
              共 {runCount} 条记录，按服务端返回顺序展示。
            </p>
            <div className={styles.runsList}>
              {runs.map((run, index) => {
                const meta = runStatusMeta(run.status);
                const point = runPointText(run, zone);
                return (
                  <article className={styles.runCard} key={run.id ?? `run-${index}`} aria-label={`执行记录 ${index + 1}`}>
                    <div className={styles.runHead}>
                      <Tag size="small" type="light" color={meta.tone}>
                        {meta.label}
                      </Tag>
                      <span>
                        {point.text === ''
                          ? '没有记录时刻'
                          : `${point.span ? '跳过区间 ' : ''}${point.text}（${zone}）`}
                      </span>
                      {run.id === undefined || run.id === '' ? null : (
                        <span className={`${styles.mono} ${styles.metaText}`}>#{run.id}</span>
                      )}
                    </div>
                    {typeof run.message === 'string' && run.message.trim() !== '' ? (
                      <p className={styles.runMessage}>{run.message}</p>
                    ) : null}
                    {run.steps === undefined || run.steps.length === 0 ? (
                      <p className={styles.runMeta}>
                        {run.status === 'skipped' ? '本次跳过，没有派发任何动作。' : '没有步骤记录。'}
                      </p>
                    ) : (
                      <ol className={styles.stepList}>
                        {run.steps.map((step, stepIndex) => {
                          const stepMeta = runStatusMeta(step.status);
                          const stepPoint = step.finishedAt ?? step.startedAt;
                          return (
                            <li className={styles.stepRow} key={`step-${stepIndex}`}>
                              <div className={styles.stepHead}>
                                <span className={styles.mono}>
                                  第 {step.index !== undefined ? step.index + 1 : stepIndex + 1} 步
                                </span>
                                <span>{actionLabel(step.type, genericBackup)}</span>
                                <Tag size="small" type="light" color={stepMeta.tone}>
                                  {stepMeta.label}
                                </Tag>
                              </div>
                              {typeof step.message === 'string' && step.message.trim() !== '' ? (
                                <p className={styles.stepMeta}>{step.message}</p>
                              ) : null}
                              <p className={styles.stepMeta}>
                                {stepPoint === undefined || stepPoint === ''
                                  ? '没有步骤时刻'
                                  : `${formatInTimeZone(stepPoint, zone)}（${zone}）`}
                                {step.requestId === undefined || step.requestId === ''
                                  ? ''
                                  : ` · 请求 ${step.requestId}`}
                                {step.saveOperationId && ` · 存档操作 ${step.saveOperationId}`}
                                {step.saveId && ` · 存档 ${step.saveId}`}
                                {step.taskId === undefined || step.taskId === '' ? '' : ` · 任务 ${step.taskId}`}
                                {step.operationId === undefined || step.operationId === ''
                                  ? ''
                                  : ` · 操作 ${step.operationId}`}
                              </p>
                            </li>
                          );
                        })}
                      </ol>
                    )}
                  </article>
                );
              })}
            </div>
          </>
        )
      ) : null}
    </Modal>
  );
}
