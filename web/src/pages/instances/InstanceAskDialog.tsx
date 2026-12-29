import { useEffect, useState } from 'react';
import { Input } from '@douyinfe/semi-ui';
import { ScenarioMessageDialog } from '../../assistant/ScenarioMessageDialog';
import { buildInstanceAskMessage, type ScenarioInstanceRef } from '../../assistant/scenario';
import styles from '../../assistant/assistant.module.css';

export interface InstanceAskTarget extends ScenarioInstanceRef {
  id: string;
  nodeId: string;
}

export interface InstanceAskDialogProps {
  visible: boolean;
  /** 打开时固定的实例快照；关闭后保留到退出动画结束由调用方传入 */
  instance: InstanceAskTarget | null;
  onClose: () => void;
}

/**
 * 实例列表「询问 AI」：上下文固定为这一条实例与归属节点；用户输入问题按 Enter 直接发送。
 * 只发送提问与实例/节点名称编号，不发送目录、配置或日志；打开本身不发任何请求。
 */
export function InstanceAskDialog({ visible, instance, onClose }: InstanceAskDialogProps) {
  const [question, setQuestion] = useState('');

  // 关闭后清空；切换目标实例时也不把上一条实例的问题带过去
  useEffect(() => {
    if (!visible) setQuestion('');
  }, [visible]);
  useEffect(() => {
    setQuestion('');
  }, [instance?.id]);

  if (instance === null) return null;
  const trimmed = question.trim();
  const message = trimmed === '' ? null : buildInstanceAskMessage(instance, trimmed);

  return (
    <ScenarioMessageDialog
      visible={visible}
      title={`询问 AI · ${instance.name ?? instance.id}`}
      requestKind="instanceAsk"
      requestTitle={`实例列表 · ${instance.name ?? instance.id}`}
      onClose={onClose}
      message={message}
      incompleteReason={trimmed === '' ? '请输入要询问这个实例的问题。' : null}
      shortenHint="请缩短提问内容后重试。"
      notice="将向当前账号在 AI 助手中配置的模型服务发送这条提问，以及这个实例和所属节点的名称与编号。不会发送工作目录、配置、环境变量或日志；实例状态由助手按编号重新查询，这里不会自动执行任何操作。未配置模型或助手忙碌时，请求会保留在助手里，待手动发送，不会自动重发。"
    >
      <dl className={styles.scenarioMeta}>
        <div>
          <dt>实例</dt>
          <dd>
            {instance.name ?? '未返回名称'} <span className={styles.scenarioMetaMono}>{instance.id}</span>
          </dd>
        </div>
        <div>
          <dt>所属节点</dt>
          <dd>
            {instance.nodeName ?? '未返回节点名称'} <span className={styles.scenarioMetaMono}>{instance.nodeId}</span>
          </dd>
        </div>
      </dl>
      <label className={styles.scenarioLabel} htmlFor="gsm-ai-instance-question">
        要询问的问题
      </label>
      <Input
        id="gsm-ai-instance-question"
        value={question}
        autoFocus
        placeholder="输入要询问这个实例的问题，按 Enter 发送"
        aria-label="要询问这个实例的问题"
        onChange={(value) => setQuestion(value)}
      />
    </ScenarioMessageDialog>
  );
}
