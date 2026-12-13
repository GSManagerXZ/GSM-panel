import { useEffect, useState } from 'react';
import { Button, Radio, RadioGroup, Skeleton, Tag } from '@douyinfe/semi-ui';
import { IconBranch, IconRefresh, IconServer } from '@douyinfe/semi-icons';
import { InlineNotice } from '../../components/InlineNotice';
import type { PanelNodeMode, PanelNodeModeView } from '../../api/nodeMode';
import type { ResourcePhase } from '../../state/nodeMode/NodeModeProvider';
import { modeSwitchGate, nodeModeLabel } from '../../state/nodeMode/model';
import pageStyles from '../page.module.css';
import local from './nodes.module.css';

interface NodeModePanelProps {
  view: PanelNodeModeView | undefined;
  phase: ResourcePhase;
  error: string | undefined;
  /** 临时预览不提供保存正式模式按钮，只说明当前正式模式 */
  previewActive: boolean;
  busy: boolean;
  onSave: (mode: PanelNodeMode) => void;
  onRetry: () => void;
}

/**
 * 正式节点模式：超级管理在这里切换单节点/多节点。
 * 单节点只省略重复选目标，不改变任何写入的节点绑定；切换不迁移、不取消已受理任务。
 * 临时预览期间只读展示正式模式，不提供保存入口。
 */
export function NodeModePanel({
  view,
  phase,
  error,
  previewActive,
  busy,
  onSave,
  onRetry,
}: NodeModePanelProps) {
  const current = view?.mode;
  const [selected, setSelected] = useState<PanelNodeMode | ''>('');
  const [touched, setTouched] = useState(false);

  useEffect(() => {
    if (view === undefined) {
      return;
    }
    setSelected(view.mode);
    setTouched(false);
  }, [view]);

  const next = selected === '' ? undefined : selected;
  const gate = next === undefined ? { allowed: false } : modeSwitchGate(view, next);
  const dirty = next !== undefined && current !== undefined && next !== current;
  const canSave = !previewActive && !busy && dirty && gate.allowed;

  return (
    <section className={`${pageStyles.surfaceCard} ${local.modePanel}`} aria-labelledby="node-mode-title">
      <div className={local.modeHead}>
        <div className={local.modeHeadText}>
          <h2 id="node-mode-title" className={pageStyles.surfaceTitle}>
            节点模式
          </h2>
          <span className={pageStyles.fieldDesc}>
            正式模式由面板保存，按已登记节点数判断；不按在线数。单节点只省略重复选目标的步骤，
            所有写入仍绑定明确节点。
          </span>
        </div>
        <div className={local.modeFacts}>
          <Tag size="small" type="light" color={current === 'single' ? 'blue' : 'grey'}>
            {nodeModeLabel(current)}
          </Tag>
          <span className={pageStyles.countBadge}>{view === undefined ? '节点数未读取' : `${view.nodeCount} 个节点`}</span>
          {view?.singleNodeId === undefined || view.singleNodeId.trim() === '' ? null : (
            <span className={pageStyles.metaText}>
              单节点目标 <span className={pageStyles.mono}>{view.singleNodeId}</span>
            </span>
          )}
        </div>
      </div>

      {error === undefined ? null : (
        <InlineNotice
          type="warning"
          title="读取正式模式失败"
          description={`${error}。已提交的任务回执仍按原编号保留；可重试读取后再切换。`}
        />
      )}

      {previewActive ? (
        <InlineNotice
          type="info"
          title="临时预览中不能保存正式模式"
          description="预览只改本标签页的呈现与默认值，不绕过权限或接口。退出预览后才能切换正式模式。"
        />
      ) : null}

      {view === undefined && phase === 'loading' ? (
        <div className={local.modeSkeleton} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={2} />} loading />
        </div>
      ) : (
        <div className={local.modeBody}>
          <RadioGroup
            type="card"
            className={local.modeOptions}
            value={selected === '' ? undefined : selected}
            disabled={previewActive || busy}
            aria-label="正式节点模式"
            onChange={(event) => {
              const value = String(event.target.value);
              if (value === 'single' || value === 'multi') {
                setSelected(value);
                setTouched(true);
              }
            }}
          >
            <Radio value="single" disabled={view !== undefined && view.nodeCount !== 1}>
              <span className={local.modeOption}>
                <span className={local.modeOptionTitle}>
                  <IconServer aria-hidden="true" />
                  单节点
                </span>
                <span className={local.modeOptionDesc}>
                  省略重复选目标；所有写入仍绑定该节点。只有恰好一个已登记节点时可用。
                </span>
              </span>
            </Radio>
            <Radio value="multi">
              <span className={local.modeOption}>
                <span className={local.modeOptionTitle}>
                  <IconBranch aria-hidden="true" />
                  多节点
                </span>
                <span className={local.modeOptionDesc}>
                  保留节点名册、详情与逐项选择目标；适合继续登记更多节点。
                </span>
              </span>
            </Radio>
          </RadioGroup>

          <div className={local.modeActions}>
            <span className={pageStyles.metaText}>
              登记第二个节点自动进入多节点；此后再减为一个不会自动切回，需要在此手动切换。
              切换不迁移、不取消已受理任务。
            </span>
            {previewActive ? null : (
              <div className={pageStyles.actions}>
                <Button
                  size="small"
                  icon={<IconRefresh />}
                  loading={phase === 'loading'}
                  disabled={busy}
                  onClick={onRetry}
                >
                  重新读取
                </Button>
                <Button
                  size="small"
                  type="primary"
                  theme="solid"
                  loading={busy}
                  disabled={!canSave}
                  onClick={() => {
                    if (next !== undefined) {
                      onSave(next);
                    }
                  }}
                >
                  保存正式模式
                </Button>
              </div>
            )}
          </div>

          {!gate.allowed && touched && !previewActive ? (
            <p className={pageStyles.fieldError}>{gate.reason}</p>
          ) : null}
        </div>
      )}
    </section>
  );
}
