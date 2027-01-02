import { useRef } from 'react';
import { instancesApi, type InstanceOperationView, type InstanceSummary } from '../../api/instances';
import { instanceTemplatesApi } from '../../api/instanceTemplates';
import { createRequestId } from '../instances/model';
import { cloneSourceGates } from '../instances/cloneModel';
import { messageOf } from '../../lib/format';
import { isDefiniteRejected } from './operation';
import { TemplateNameDialog } from './TemplateNameDialog';
import { useNodeMode } from '../../state/nodeMode/NodeModeProvider';
import { useAsyncTasks } from '../../tasks/AsyncTasksProvider';

/** 从实例列表克隆为模板：POST 只负责登记原请求，202 后回到任务中心按原编号查证，不在弹窗内等终态。 */
export function CloneTemplateDialog({
  visible,
  source,
  onCancel,
  onCompleted,
  onAccepted,
}: {
  visible: boolean;
  source: InstanceSummary;
  onCancel: () => void;
  onCompleted: (name: string) => void;
  /** 已受理（202 pending/running）：关闭弹窗并提示原操作编号，不声称模板已创建。 */
  onAccepted: (name: string, operationId: string) => void;
}) {
  const pending = useRef<{ fingerprint: string; id: string } | null>(null);
  const nodeMode = useNodeMode();
  const { refresh: refreshTasks } = useAsyncTasks();
  const gates = cloneSourceGates(source);
  const blocked =
    gates.blockedReason ??
    gates.stopReason ??
    (source.status === 'deploying' ? '实例正在部署或维护，请等待结束后再克隆为模板。' : undefined);

  /** 只看原操作回执本身：completed 且带模板编号才报完成；202 只回任务，不提前跳转或报成功。 */
  const settleAccepted = (
    view: InstanceOperationView,
    fallbackId: string,
    name: string,
  ): string | null => {
    const status = (view.status ?? '').trim().toLowerCase();
    const operationId = (view.id ?? '').trim() || fallbackId;
    if (status === 'completed') {
      if (typeof view.templateId === 'string' && view.templateId !== '') {
        pending.current = null;
        void refreshTasks();
        onCompleted(name);
        return null;
      }
      return `操作已结束但未返回模板编号，不能确认模板已创建；请保留原操作编号 ${operationId} 核对，不会自动重发。`;
    }
    if (status === 'failed') {
      pending.current = null;
      return `克隆为模板失败：${view.message ?? '节点未返回失败原因'}（原操作编号 ${operationId}）；本次没有自动重试。`;
    }
    if (status === 'needsreview') {
      return `克隆为模板结果待核查：${view.message ?? '请保留原操作编号核对'}（原操作编号 ${operationId}）；任务中心会显示对应任务的状态，核对前不要重复提交。`;
    }
    // 202 受理（pending/running）：立即回到任务，后台失败由任务中心提示，原编号可在任务中心查证。
    void refreshTasks();
    onAccepted(name, operationId);
    return null;
  };

  const submit = async (value: { name: string; description: string }): Promise<string | null> => {
    if (blocked !== undefined) return blocked;
    const fingerprint = `${source.id}\n${value.name}\n${value.description}`;
    if (pending.current?.fingerprint !== fingerprint) {
      pending.current = { fingerprint, id: createRequestId() };
    }
    const requestId = pending.current.id;
    try {
      const verified = await nodeMode.verifyTargetContext(nodeMode.contextSignature());
      if (!verified.ok) return verified.reason ?? '正式节点模式已变化，本次没有创建模板。';
      const accepted = await instanceTemplatesApi.cloneFromInstance(source.id, {
        requestId,
        name: value.name,
        ...(value.description === '' ? {} : { description: value.description }),
      });
      return settleAccepted(accepted, requestId, value.name);
    } catch (error: unknown) {
      if (isDefiniteRejected(error)) {
        pending.current = null;
        return `克隆为模板未受理：${messageOf(error)}。原请求编号 ${requestId}；请修正后重新提交。`;
      }
      // 回执不明：只按原请求号只读核对，绝不自动重发克隆。
      try {
        const original = await instancesApi.operation(requestId);
        return settleAccepted(original, requestId, value.name);
      } catch {
        return `克隆为模板未确认完成：${messageOf(error)}。原请求编号 ${requestId}；请到任务中心核对对应任务，不会自动重发。`;
      }
    }
  };

  return (
    <TemplateNameDialog
      visible={visible}
      title={`克隆为模板：${source.name}`}
      description={
        blocked ??
        '在源实例所在节点复制其运行规格与文件到独立模板目录。源实例保持停止；不改动源实例定义、文件或绑定。克隆不会绑定源实例，也不复制受管备份库。提交后由后台核对并复制，任务中心会显示对应任务的结果与失败原因。'
      }
      confirmLabel="克隆为模板"
      initialName={`${source.name} 模板`}
      onCancel={onCancel}
      onSubmit={submit}
    />
  );
}
