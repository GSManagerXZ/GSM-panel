import type { FormEvent } from 'react';
import { Button, Input, Select } from '@douyinfe/semi-ui';
import { IconInfoCircle, IconSave } from '@douyinfe/semi-icons';
import { InlineNotice } from '../components/InlineNotice';
import { useAssistant } from './context';
import { ASSISTANT_PROTOCOLS, DEFAULT_REQUEST_URLS, isConnectionChanged, isAssistantProtocol } from './model';
import styles from './assistant.module.css';

const PROTOCOL_OPTIONS = ASSISTANT_PROTOCOLS.map((item) => ({ value: item.value, label: item.label }));
const URL_INPUT_ID = 'assistant-settings-url';
const MODEL_INPUT_ID = 'assistant-settings-model';
const KEY_INPUT_ID = 'assistant-settings-key';

/**
 * 助手配置表单：协议、完整请求地址、模型与 API 密钥。
 * 密钥输入只存在内存；保存成功后由 Provider 清空并丢弃旧对话。后端不回显密钥明文。
 */
export function AssistantSettingsForm() {
  const {
    settings,
    draft,
    setDraftField,
    setProtocol,
    resetRequestUrlToDefault,
    fieldErrors,
    savingSettings,
    saveError,
    saveSettings,
    cancelEditSettings,
    conversation,
    pendingScenarios,
  } = useAssistant();

  const configured = settings?.configured === true;
  const hasApiKey = settings?.hasApiKey === true;
  const connectionChanged = isConnectionChanged(settings, draft);
  const keyMustBeEntered = !configured || !hasApiKey || connectionChanged;
  const defaultUrl = DEFAULT_REQUEST_URLS[draft.protocol];
  const isOfficialDefault = draft.requestUrl.trim() === defaultUrl;
  const saveBlockedByConversation = conversation.busy;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (savingSettings || saveBlockedByConversation) return;
    saveSettings();
  };

  const urlDescribedBy = fieldErrors.requestUrl
    ? 'assistant-url-help assistant-url-error'
    : 'assistant-url-help';
  const keyDescribedBy = fieldErrors.apiKey ? 'assistant-key-help assistant-key-error' : 'assistant-key-help';

  return (
    <form className={styles.settingsForm} onSubmit={handleSubmit} noValidate>
      <div className={styles.settingsScroll}>
        <div className={styles.settingsIntro}>
          <h3 className={styles.sectionHeading}>{configured ? '助手设置' : '配置 AI 助手'}</h3>
          <p className={styles.bodyText}>
            {configured
              ? '修改模型服务或密钥。保存成功后旧对话会被丢弃，并开始新对话。'
              : '填写模型服务信息后即可开始对话。配置保存在当前账号，密钥不会回显。'}
          </p>
        </div>

        <p className={styles.privacyNote}>
          <IconInfoCircle size="small" aria-hidden="true" className={styles.privacyIcon} />
          <span>
            对话内容与完成操作所需的实例状态、回执会发送到所配置的模型服务；请勿输入密码、API
            密钥等秘密。密钥只保存在面板后端，保存后不再显示。
          </span>
        </p>

        {pendingScenarios.length === 0 ? null : (
          <InlineNotice
            type="info"
            title={`有 ${pendingScenarios.length} 条保留的场景请求尚未发送`}
            description="保存或取消设置后，在对话输入框上方可以查看完整内容并手动发送；请求已保留，不会丢失，也不会自动重发。"
          />
        )}

        {configured && !hasApiKey ? (
          <InlineNotice
            type="warning"
            title={settings?.mcpReady === false ? '模型密钥与内部 MCP 接入均不可用' : '尚未保存可用的 API 密钥'}
            description={
              settings?.mcpReady === false
                ? '已保存的模型密钥可能因备份缺失而无法读取，内部 MCP 接入也未就绪。请在下方重新填写模型密钥并保存配置；保存时会重新签发内部访问密钥，其明文不会展示。'
                : '请在下方重新填写 API 密钥并保存配置，否则无法调用模型服务。'
            }
          />
        ) : null}

        {configured && hasApiKey && settings?.mcpReady === false ? (
          <InlineNotice
            type="warning"
            title="内部 MCP 接入未就绪"
            description="重新保存配置会重试签发面板内部访问密钥，其明文不会展示；仍不可用时请查看面板日志。"
          />
        ) : null}

        <div className={styles.field}>
          <span className={styles.fieldLabel} id="assistant-protocol-label">
            模型协议
          </span>
          <Select
            style={{ width: '100%' }}
            aria-label="模型协议"
            value={draft.protocol}
            optionList={PROTOCOL_OPTIONS}
            validateStatus={fieldErrors.protocol ? 'error' : 'default'}
            onChange={(value) => {
              if (isAssistantProtocol(value)) setProtocol(value);
            }}
          />
          {fieldErrors.protocol ? (
            <p className={styles.fieldError} role="alert">
              {fieldErrors.protocol}
            </p>
          ) : null}
          <p className={styles.fieldHelp}>
            OpenAI 协议调用 Chat Completions 接口，Anthropic 协议调用 Messages 接口。
          </p>
        </div>

        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor={URL_INPUT_ID}>
            请求地址
          </label>
          <Input
            id={URL_INPUT_ID}
            value={draft.requestUrl}
            placeholder={defaultUrl}
            autoComplete="off"
            spellCheck={false}
            validateStatus={fieldErrors.requestUrl ? 'error' : 'default'}
            aria-invalid={fieldErrors.requestUrl ? true : undefined}
            aria-describedby={urlDescribedBy}
            onChange={(value) => setDraftField('requestUrl', value)}
          />
          {fieldErrors.requestUrl ? (
            <p className={styles.fieldError} id="assistant-url-error" role="alert">
              {fieldErrors.requestUrl}
            </p>
          ) : null}
          <p className={styles.fieldHelp} id="assistant-url-help">
            填写完整的请求地址（包含接口路径），支持 http:// 与 https://，可指向本机、内网或公网服务；地址不能包含查询参数、片段或中文域名。使用
            http:// 时对话和密钥以明文传输，请仅用于可信网络。
            <span className={styles.defaultUrlLine}>
              官方默认：
              <code className={styles.mono}>{defaultUrl}</code>
              {isOfficialDefault ? null : (
                <Button
                  theme="borderless"
                  type="primary"
                  size="small"
                  aria-label="把请求地址填为当前协议的官方默认地址"
                  onClick={resetRequestUrlToDefault}
                >
                  填入官方地址
                </Button>
              )}
            </span>
          </p>
        </div>

        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor={MODEL_INPUT_ID}>
            模型
          </label>
          <Input
            id={MODEL_INPUT_ID}
            value={draft.model}
            placeholder="填写模型服务提供的模型标识"
            autoComplete="off"
            spellCheck={false}
            validateStatus={fieldErrors.model ? 'error' : 'default'}
            aria-invalid={fieldErrors.model ? true : undefined}
            aria-describedby={fieldErrors.model ? 'assistant-model-error' : undefined}
            onChange={(value) => setDraftField('model', value)}
          />
          {fieldErrors.model ? (
            <p className={styles.fieldError} id="assistant-model-error" role="alert">
              {fieldErrors.model}
            </p>
          ) : null}
        </div>

        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor={KEY_INPUT_ID}>
            API 密钥
          </label>
          <Input
            id={KEY_INPUT_ID}
            mode="password"
            value={draft.apiKey}
            placeholder={
              configured && hasApiKey
                ? connectionChanged
                  ? '协议或请求地址已变更，请重新填写'
                  : '已保存，留空则保持不变'
                : '输入 API 密钥'
            }
            autoComplete="new-password"
            spellCheck={false}
            validateStatus={fieldErrors.apiKey ? 'error' : 'default'}
            aria-invalid={fieldErrors.apiKey ? true : undefined}
            aria-describedby={keyDescribedBy}
            onChange={(value) => setDraftField('apiKey', value)}
          />
          {fieldErrors.apiKey ? (
            <p className={styles.fieldError} id="assistant-key-error" role="alert">
              {fieldErrors.apiKey}
            </p>
          ) : null}
          <p className={styles.fieldHelp} id="assistant-key-help">
            {keyMustBeEntered
              ? configured && hasApiKey
                ? '协议或请求地址已变更，需要重新填写密钥；已保存的密钥不会回显。'
                : configured
                  ? '请重新填写模型密钥并保存配置；保存后密钥不再显示，面板会同时核对内部 MCP 接入。'
                  : '密钥只保存在面板后端，保存后不再显示；请勿在聊天中输入秘密。'
              : '已保存密钥：只修改模型时留空即可保持不变；修改协议或请求地址后需要重新填写。'}
          </p>
        </div>

        {saveError !== null ? (
          <div role="alert">
            <InlineNotice
              type="danger"
              title="保存助手设置失败"
              description={`${saveError}。已保留当前草稿与旧对话，可修改后手动再次保存。`}
            />
          </div>
        ) : null}
      </div>

      <div className={styles.formFooter}>
        {saveBlockedByConversation ? (
          <p className={styles.saveHint} role="status">
            对话请求进行中，完成后可保存设置。
          </p>
        ) : null}
        <div className={styles.formActions}>
          {configured ? (
            <Button
              htmlType="button"
              theme="light"
              type="tertiary"
              disabled={savingSettings}
              onClick={cancelEditSettings}
            >
              取消
            </Button>
          ) : null}
          <Button
            htmlType="submit"
            theme="solid"
            type="primary"
            icon={<IconSave aria-hidden="true" />}
            loading={savingSettings}
            disabled={saveBlockedByConversation}
          >
            保存配置
          </Button>
        </div>
      </div>
    </form>
  );
}
