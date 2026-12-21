import { Button, Checkbox, CheckboxGroup, Radio, RadioGroup, TextArea } from '@douyinfe/semi-ui';
import type { AssistantInteraction } from '../api/assistant';
import type { InteractionAction } from './model';
import styles from './assistant.module.css';

interface AssistantInteractionCardProps {
  interaction: AssistantInteraction;
  busy: boolean;
  locked: boolean;
  pendingAction: InteractionAction | null;
  value: string;
  selected: string[];
  onValueChange: (value: string) => void;
  onSelectedChange: (values: string[]) => void;
  onSubmit: () => void;
  onSkip: () => void;
}

/**
 * 普通交互（文本输入或单选/多选）：独立于消息气泡的轻量卡片。
 * 提交仅在已填写/已选择时可用，跳过始终可用；两者在请求中或已派发后同时禁用。
 * 高风险审批不走这里（由 AssistantRiskApproval 单独呈现）。
 */
export function AssistantInteractionCard({
  interaction,
  busy,
  locked,
  pendingAction,
  value,
  selected,
  onValueChange,
  onSelectedChange,
  onSubmit,
  onSkip,
}: AssistantInteractionCardProps) {
  if (interaction.kind === 'risk') return null;

  const options = interaction.options ?? [];
  const controlsDisabled = busy || locked;
  const canSubmit =
    interaction.kind === 'input' ? value.trim() !== '' : selected.length > 0 && options.length > 0;
  const skipLoading = busy && pendingAction === 'skip';
  const submitLoading = busy && pendingAction === 'submit';
  const skipDisabled = busy ? !skipLoading : locked;
  const submitDisabled = busy ? !submitLoading : locked || !canSubmit;
  const heading =
    interaction.kind === 'input'
      ? '需要你的输入'
      : interaction.multiple === true
        ? '请选择（可多选）'
        : '请选择（单选）';

  return (
    <div className={styles.interactionCard} role="group" aria-labelledby="assistant-interaction-prompt">
      <span className={styles.interactionKind}>{heading}</span>
      <p id="assistant-interaction-prompt" className={styles.interactionPrompt}>
        {interaction.prompt.trim() === '' ? '助手请求你补充信息。' : interaction.prompt}
      </p>

      {interaction.kind === 'input' ? (
        <TextArea
          className={styles.interactionTextArea}
          value={value}
          placeholder="输入你的回复"
          aria-labelledby="assistant-interaction-prompt"
          autosize={{ minRows: 2, maxRows: 4 }}
          disabled={controlsDisabled}
          onChange={(next) => onValueChange(next)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              if (!controlsDisabled && canSubmit) onSubmit();
            }
          }}
        />
      ) : null}

      {interaction.kind === 'select' && options.length === 0 ? (
        <p className={styles.emptyOptions} role="status">
          当前没有可选选项，可以直接跳过。
        </p>
      ) : null}

      {interaction.kind === 'select' && options.length > 0 && interaction.multiple === true ? (
        <CheckboxGroup
          className={styles.optionGroup}
          value={selected}
          direction="vertical"
          disabled={controlsDisabled}
          aria-label="选择一项或多项"
          onChange={(checkedValues) => {
            onSelectedChange(Array.isArray(checkedValues) ? checkedValues.map((item) => String(item)) : []);
          }}
        >
          {options.map((option, index) => (
            <Checkbox key={`${index}-${option.value}`} value={option.value} className={styles.optionItem}>
              {option.label}
            </Checkbox>
          ))}
        </CheckboxGroup>
      ) : null}

      {interaction.kind === 'select' && options.length > 0 && interaction.multiple !== true ? (
        <RadioGroup
          className={styles.optionGroup}
          value={selected[0] ?? ''}
          direction="vertical"
          disabled={controlsDisabled}
          aria-label="选择一个选项"
          name={`assistant-select-${interaction.id}`}
          onChange={(event) => {
            const next = event.target.value;
            onSelectedChange(next === undefined || next === null || next === '' ? [] : [String(next)]);
          }}
        >
          {options.map((option, index) => (
            <Radio key={`${index}-${option.value}`} value={option.value} className={styles.optionItem}>
              {option.label}
            </Radio>
          ))}
        </RadioGroup>
      ) : null}

      <div className={styles.cardActions}>
        <Button
          theme="light"
          type="tertiary"
          loading={skipLoading}
          disabled={skipDisabled}
          onClick={onSkip}
        >
          跳过
        </Button>
        <Button
          theme="solid"
          type="primary"
          loading={submitLoading}
          disabled={submitDisabled}
          onClick={onSubmit}
        >
          {interaction.kind === 'input' ? '提交回复' : '提交选择'}
        </Button>
      </div>
    </div>
  );
}
