import { useState } from 'react';
import { Button, Input, InputNumber, Tag } from '@douyinfe/semi-ui';
import type {
  InstanceConfig,
  InstancePortAssignment,
} from '../../../../api/instances';
import {
  assignmentUsage,
  draftForAssignment,
  protocolsLabel,
  type AssignmentDraft,
  type AssignmentDrafts,
} from '../../portModel';
import styles from '../detail.module.css';

interface PortAssignmentEditorProps {
  assignments: InstancePortAssignment[];
  /** 当前（未保存）配置：判断端口是否仍被引用，引用时只能换号 */
  config: InstanceConfig | undefined;
  drafts: AssignmentDrafts;
  onChange: (port: number, patch: Partial<AssignmentDraft>) => void;
  /** key: `port.<端口>` */
  errors: Record<string, string>;
  disabled?: boolean;
}

/**
 * 编辑实例的端口归属：用途可改，释放与换号先成为待提交项，随保存一起提交 portChanges。
 * 仍被启动命令或 Docker 映射引用的数字不允许只释放；不在这里单独发请求，避免结果不明时盲发。
 */
export function PortAssignmentEditor({
  assignments,
  config,
  drafts,
  onChange,
  errors,
  disabled = false,
}: PortAssignmentEditorProps) {
  const [swapFor, setSwapFor] = useState<number | null>(null);
  const [swapValue, setSwapValue] = useState<number | undefined>();
  const [swapError, setSwapError] = useState<string | null>(null);

  const openSwap = (port: number) => {
    setSwapFor(port);
    setSwapValue(undefined);
    setSwapError(null);
  };

  const confirmSwap = (port: number) => {
    if (
      swapValue === undefined ||
      !Number.isInteger(swapValue) ||
      swapValue < 1 ||
      swapValue > 65535
    ) {
      setSwapError('请填写 1–65535 的整数端口。');
      return;
    }
    if (swapValue === port) {
      setSwapError('换号必须填写与当前不同的端口。');
      return;
    }
    onChange(port, { replacement: swapValue, released: false });
    setSwapFor(null);
    setSwapValue(undefined);
    setSwapError(null);
  };

  if (assignments.length === 0) {
    return (
      <p className={styles.fieldHint}>
        该实例没有面板分配的端口。创建时没有使用端口变量或自动宿主端口，或端口已全部显式释放；
        使用手动池外端口的旧配置不在此列。
      </p>
    );
  }

  return (
    <div className={styles.assignmentList}>
      <p className={styles.fieldHint}>
        端口改动随本次保存一起提交，结果不明时重发需手动操作。释放只对当前配置不再引用的数字开放；
        仍被启动命令变量或 Docker 映射使用的端口只能换号。
      </p>
      {assignments.map((assignment) => {
        const draft = drafts[assignment.port] ?? draftForAssignment(assignment);
        const usage = assignmentUsage(assignment, config);
        const rowError = errors[`port.${assignment.port}`];
        const inUse = usage.used;
        const swapping = swapFor === assignment.port;
        return (
          <div
            className={styles.assignmentRow}
            data-released={draft.released ? 'true' : undefined}
            key={assignment.port}
          >
            <div className={styles.assignmentHead}>
              <span className={`${styles.mono} ${styles.assignmentPort}`}>
                {assignment.port}
              </span>
              <Tag size="small" type="ghost" color="grey">
                {protocolsLabel(assignment.protocols)}
              </Tag>
              {assignment.split === true ? (
                <Tag size="small" type="light" color="amber">
                  协议端口已拆分
                </Tag>
              ) : null}
              {(assignment.variables ?? []).map((variable) => (
                <code className={styles.assignmentVar} key={variable}>
                  {variable}
                </code>
              ))}
              {draft.released ? (
                <Tag size="small" type="light" color="amber">
                  待释放
                </Tag>
              ) : null}
              {!draft.released && draft.replacement !== undefined ? (
                <Tag size="small" type="light" color="blue">
                  待换号 → {draft.replacement}
                </Tag>
              ) : null}
            </div>

            <div className={styles.assignmentPurposeRow}>
              <label
                className={styles.fieldLabel}
                htmlFor={`port-purpose-${assignment.port}`}
              >
                用途（可选，最多 120 个字符）
              </label>
              <Input
                id={`port-purpose-${assignment.port}`}
                value={draft.purpose}
                disabled={disabled || draft.released}
                autoComplete="off"
                spellCheck={false}
                maxLength={120}
                placeholder="例如 游戏主端口 / 语音端口"
                onChange={(value) => onChange(assignment.port, { purpose: value })}
              />
            </div>

            {inUse && !draft.released && draft.replacement === undefined ? (
              <p className={styles.assignmentUsage}>
                仍被当前配置引用：{usage.reasons.join('；')}。要腾出这个数字，请先移除引用，或改用「换号」。
              </p>
            ) : null}

            {swapping ? (
              <div className={styles.assignmentSwap}>
                <label className={styles.fieldLabel} htmlFor={`port-swap-${assignment.port}`}>
                  换到新端口
                </label>
                <InputNumber
                  id={`port-swap-${assignment.port}`}
                  value={swapValue}
                  min={1}
                  max={65535}
                  precision={0}
                  hideButtons
                  disabled={disabled}
                  placeholder="1–65535"
                  style={{ width: 160 }}
                  onChange={(value) => {
                    setSwapValue(typeof value === 'number' ? Math.trunc(value) : undefined);
                    setSwapError(null);
                  }}
                />
                <Button
                  size="small"
                  theme="solid"
                  type="primary"
                  disabled={disabled}
                  onClick={() => confirmSwap(assignment.port)}
                >
                  确定换号
                </Button>
                <Button
                  size="small"
                  disabled={disabled}
                  onClick={() => {
                    setSwapFor(null);
                    setSwapValue(undefined);
                    setSwapError(null);
                  }}
                >
                  取消
                </Button>
                <span className={styles.fieldHint}>
                  新端口保存时由后端核对端口池与占用；不属于原变量需要的协议组会被拒绝。
                </span>
                {swapError === null ? null : (
                  <p className={styles.fieldError} role="alert">
                    {swapError}
                  </p>
                )}
              </div>
            ) : (
              <div className={styles.assignmentActions}>
                {draft.released ? (
                  <Button
                    size="small"
                    disabled={disabled}
                    onClick={() =>
                      onChange(assignment.port, { released: false, replacement: undefined })
                    }
                  >
                    撤销释放
                  </Button>
                ) : (
                  <Button
                    size="small"
                    type="danger"
                    theme="borderless"
                    disabled={disabled || inUse}
                    title={inUse ? '仍被当前配置引用，不能只释放' : undefined}
                    onClick={() =>
                      onChange(assignment.port, { released: true, replacement: undefined })
                    }
                  >
                    释放此端口
                  </Button>
                )}
                {!draft.released && draft.replacement !== undefined ? (
                  <Button
                    size="small"
                    disabled={disabled}
                    onClick={() =>
                      onChange(assignment.port, { replacement: undefined, released: false })
                    }
                  >
                    撤销换号
                  </Button>
                ) : null}
                {!draft.released && draft.replacement === undefined ? (
                  <Button
                    size="small"
                    disabled={disabled}
                    onClick={() => openSwap(assignment.port)}
                  >
                    换号
                  </Button>
                ) : null}
              </div>
            )}

            {rowError === undefined ? null : (
              <p className={styles.fieldError} role="alert">
                {rowError}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}
