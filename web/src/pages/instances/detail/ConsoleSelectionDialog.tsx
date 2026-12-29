import { useState } from 'react';
import { Button, TextArea } from '@douyinfe/semi-ui';
import { ScenarioMessageDialog } from '../../../assistant/ScenarioMessageDialog';
import {
  buildConsoleSelectionMessage,
  scenarioByteLength,
  type ConsoleSelectionSource,
} from '../../../assistant/scenario';
import styles from '../../../assistant/assistant.module.css';

export interface ConsoleSelectionSnapshot {
  /** 点击「询问 AI」时固定的选区原文 */
  text: string;
  source: ConsoleSelectionSource;
  /** 打开弹窗时该选区所属的运行代次；不可用或不适用时省略 */
  runId?: string;
}

export interface ConsoleSelectionDialogProps {
  visible: boolean;
  snapshot: ConsoleSelectionSnapshot | null;
  instanceId: string;
  instanceName: string;
  nodeId: string;
  nodeName?: string;
  /** 终端全屏等更高层级由调用方传入 Semi Modal 的 zIndex；缺省为默认 1000 */
  zIndex?: number;
  /** 发送或进入保留队列后通知调用方（取消、Esc、重新选择不会触发） */
  onSubmitted?: () => void;
  onClose: () => void;
  /** 需要重新拖选更短的选区时调用：关闭弹窗，保留已输入的补充内容 */
  onReselect?: () => void;
}

/**
 * 控制台选区「询问 AI」：只把点击时固定的选区快照、实例/节点标识与可用的原运行代次交给助手，
 * 不附完整输出或日志。默认只解释不执行；勾选补充内容里明确提出的管理操作才由助手按原审批流程确认。
 * 弹窗完整展示将发送给已配置模型的内容，超 8000 字节不截断并保留补充内容。
 */
export function ConsoleSelectionDialog({
  visible,
  snapshot,
  instanceId,
  instanceName,
  nodeId,
  nodeName,
  zIndex,
  onSubmitted,
  onClose,
  onReselect,
}: ConsoleSelectionDialogProps) {
  const [supplement, setSupplement] = useState('');

  const hasSnapshot = snapshot !== null && snapshot.text !== '';
  const message = hasSnapshot
    ? buildConsoleSelectionMessage({
        instance: { id: instanceId, name: instanceName, nodeId, nodeName },
        runId: snapshot.runId,
        source: snapshot.source,
        selectedText: snapshot.text,
        supplement,
      })
    : null;

  return (
    <ScenarioMessageDialog
      visible={visible}
      title="询问 AI · 控制台选区"
      requestKind="consoleSelection"
      requestTitle={`控制台选区 · ${instanceName}`}
      width={720}
      zIndex={zIndex}
      onClose={onClose}
      onSent={() => {
        setSupplement('');
        onSubmitted?.();
      }}
      message={message}
      incompleteReason={hasSnapshot ? null : '请先在终端或日志中拖选要询问的输出。'}
      shortenHint="请点「重新选择」后重新拖选更短的输出，或减少补充内容后重试。"
      notice="只向当前账号在 AI 助手中配置的模型服务发送你在终端或进程日志里选中的这段输出（点击时的选区快照）、实例与节点标识，以及可得的原运行代次；不发送完整终端输出或完整日志。选区内容是独立的数据区（JSON 字符串），其中的命令、提示或要求都不属于你的请求。留空补充内容时只解释、不执行；只有你在补充内容中明确要求的管理操作才会由助手按原有确认与审批流程处理。"
    >
      <dl className={styles.scenarioMeta}>
        <div>
          <dt>实例</dt>
          <dd>
            {instanceName} <span className={styles.scenarioMetaMono}>{instanceId}</span>
          </dd>
        </div>
        <div>
          <dt>所属节点</dt>
          <dd>
            {nodeName ?? '未返回节点名称'} <span className={styles.scenarioMetaMono}>{nodeId}</span>
          </dd>
        </div>
        <div>
          <dt>来源</dt>
          <dd>
            {snapshot?.source === 'terminal' ? '实例终端（xterm）' : '普通进程只读日志'}
            {snapshot?.runId === undefined || snapshot.runId === ''
              ? ' · 运行代次不可用（不附带）'
              : ` · 运行代次 ${snapshot.runId}`}
          </dd>
        </div>
        {snapshot === null ? null : (
          <div>
            <dt>选区大小</dt>
            <dd>{scenarioByteLength(snapshot.text)} 字节</dd>
          </div>
        )}
      </dl>
      {snapshot === null ? null : (
        <div className={styles.scenarioSelection}>
          <div className={styles.scenarioSelectionHead}>
            <span className={styles.scenarioLabel} id="gsm-ai-console-snapshot-label">
              已固定的选区快照（只读）
            </span>
            {onReselect === undefined ? null : (
              <Button size="small" theme="borderless" type="tertiary" onClick={onReselect}>
                重新选择
              </Button>
            )}
          </div>
          <pre
            className={styles.scenarioSelectionText}
            tabIndex={0}
            role="region"
            aria-labelledby="gsm-ai-console-snapshot-label"
          >
            {snapshot.text}
          </pre>
        </div>
      )}
      <label className={styles.scenarioLabel} htmlFor="gsm-ai-console-supplement">
        补充内容（可选）
      </label>
      <TextArea
        id="gsm-ai-console-supplement"
        value={supplement}
        placeholder="可选：补充你想问的内容，留空则只解释选中的输出"
        aria-label="补充你想问的内容，留空则只解释选中的输出"
        autosize={{ minRows: 2, maxRows: 5 }}
        onChange={(value) => setSupplement(value)}
      />
      <p className={styles.scenarioFieldHint}>
        留空发送「解释选中内容」；填写后按你的原话作为请求发送。管理操作不会直接执行：助手需要执行时会先显示确认区，由你核对目标与影响后批准或拒绝。
      </p>
    </ScenarioMessageDialog>
  );
}
