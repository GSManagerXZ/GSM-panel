import { useEffect, useMemo, useState } from 'react';
import { Input, Select } from '@douyinfe/semi-ui';
import { ScenarioMessageDialog } from '../../assistant/ScenarioMessageDialog';
import { MINECRAFT_CORES } from './minecraftModel';
import {
  deployHandoffDraft,
  deployPolicyText,
  type DeployEnvironmentInput,
} from './deployHandoff';
import styles from '../../assistant/assistant.module.css';

export interface DeployAiHandoffDialogProps {
  visible: boolean;
  onClose: () => void;
  /** 目标取自共享的单/多节点上下文：单节点（含预览绑定目标）或多节点选定节点 */
  nodeMode: 'single' | 'multi';
  node: { id: string; name?: string; os?: string; blockers: string[] } | null;
  gameType: string;
  gameLabel: string;
  environment: DeployEnvironmentInput;
}

const CORE_OPTIONS = MINECRAFT_CORES.map((item) => ({ value: item.id, label: item.label }));

/**
 * 「交给 AI 部署」弹窗：只让用户选对应游戏和必要细项，不经过原「下一步」的环境就绪门槛。
 * Steam 可手填准确的游戏名称或 AppID（不依赖节点环境的可靠游戏列表不存在，故不伪造列表）；
 * Minecraft Java 选核心并手填版本；Bedrock 由助手读取官方当前稳定版，无需额外输入。
 * 发送内容包含明确的目标节点、游戏、入口时已读到的有限环境结论/阻塞项与运行方式规则；
 * 实际部署仍由助手复核环境、处理阻塞项并走原有确认与审批。
 */
export function DeployAiHandoffDialog({
  visible,
  onClose,
  nodeMode,
  node,
  gameType,
  gameLabel,
  environment,
}: DeployAiHandoffDialogProps) {
  const [steamGame, setSteamGame] = useState('');
  const [core, setCore] = useState('vanilla');
  const [version, setVersion] = useState('');

  const nodeId = node?.id ?? '';
  // 换节点、换类型后不沿用上一目标的细项
  useEffect(() => {
    setSteamGame('');
    setCore('vanilla');
    setVersion('');
  }, [nodeId, gameType]);

  const draft = useMemo(
    () =>
      deployHandoffDraft({
        nodeMode,
        node: {
          id: nodeId,
          name: node?.name,
          os: node?.os,
          blockers: node?.blockers ?? [],
        },
        gameType,
        gameLabel,
        steamGame,
        minecraftCore: core,
        minecraftVersion: version,
        environment,
      }),
    [nodeMode, nodeId, node?.name, node?.os, node?.blockers, gameType, gameLabel, steamGame, core, version, environment],
  );

  const isSteam = gameType === 'steam';
  const isJava = gameType === 'minecraft';
  const isBedrock = gameType === 'minecraft-bedrock';
  const blockers = (environment.blockers ?? []).map((item) => item.trim()).filter((item) => item !== '');
  const nodeName = (node?.name ?? '').trim() || nodeId;

  return (
    <ScenarioMessageDialog
      visible={visible}
      title="交给 AI 部署"
      requestKind="deployHandoff"
      requestTitle={`游戏部署 · ${nodeName} · ${gameLabel}`}
      width={720}
      onClose={onClose}
      onSent={() => {
        setSteamGame('');
        setCore('vanilla');
        setVersion('');
      }}
      message={draft.message}
      incompleteReason={draft.incompleteReason}
      shortenHint="请缩短游戏名称或版本说明后重试（目标节点、游戏类型与环境结论会自动附带，无法删减）。"
      notice="将向当前账号在 AI 助手中配置的模型服务发送你选择的游戏与必要细项、明确的目标节点与平台、入口时已读到的有限环境结论/阻塞项，以及运行方式规则。环境结论只是界面快照，可能已过期；环境未就绪也可以交接，助手会先复核并处理阻塞项，复查通过后再按原有确认与审批流程部署。不会跳过权限、节点限制或 EULA 等硬门槛，也不会自行更换节点。"
    >
      {node === null ? (
        <p className={styles.scenarioIncomplete} role="status">
          缺少明确的目标节点，请先选择节点后再交给 AI 部署。
        </p>
      ) : (
        <dl className={styles.scenarioMeta}>
          <div>
            <dt>目标节点</dt>
            <dd>
              {(node.name ?? '').trim() || '未返回节点名称'}{' '}
              <span className={styles.scenarioMetaMono}>{nodeId}</span>
              {' · '}
              {nodeMode === 'single' ? '单节点语境' : '多节点'}
            </dd>
          </div>
          <div>
            <dt>节点平台</dt>
            <dd>
              {draft.platform === 'linux' ? 'Linux（已核实）' : draft.platform === 'windows' ? 'Windows（已核实）' : '尚未核实（由助手先查询实际平台）'}
            </dd>
          </div>
          <div>
            <dt>部署类型</dt>
            <dd>{gameLabel}</dd>
          </div>
        </dl>
      )}

      {draft.policy === null ? null : (
        <p className={styles.scenarioPolicy} role="note">
          <strong>运行方式规则（仅 AI 入口）：</strong>
          {deployPolicyText(draft.policy)}
          {draft.platform !== 'unknown' ? ' 首选方式在该节点不可用或不被支持时，助手会明确说明并请你选择替代方式，不会声称可部署或悄悄换节点。' : ''}
        </p>
      )}

      {isSteam ? (
        <>
          <label className={styles.scenarioLabel} htmlFor="gsm-ai-steam-game">
            Steam 游戏名称或 AppID（必填）
          </label>
          <Input
            id="gsm-ai-steam-game"
            value={steamGame}
            autoFocus
            placeholder="例如：幻兽帕鲁 或 2394010"
            aria-label="Steam 游戏名称或 AppID"
            onChange={(value) => setSteamGame(value)}
          />
          <p className={styles.scenarioFieldHint}>
            不依赖节点环境就绪的游戏列表；直接填写准确的游戏名称或 AppID。助手按同节点 Steam 清单匹配，匹配不到时会先请你确认，不会自行换成别的游戏。
          </p>
        </>
      ) : null}

      {isJava ? (
        <>
          <span className={styles.scenarioLabel} id="gsm-ai-core-label">
            Minecraft 核心（必填）
          </span>
          <Select
            id="gsm-ai-core-select"
            style={{ width: '100%' }}
            value={core}
            optionList={CORE_OPTIONS}
            aria-label="Minecraft 核心"
            aria-labelledby="gsm-ai-core-label"
            onChange={(value) => setCore(String(value))}
          />
          <label className={styles.scenarioLabel} htmlFor="gsm-ai-mc-version">
            Minecraft 版本（必填）
          </label>
          <Input
            id="gsm-ai-mc-version"
            value={version}
            autoFocus
            placeholder="例如：1.21.1（手填准确版本）"
            aria-label="Minecraft 版本"
            onChange={(value) => setVersion(value)}
          />
          <p className={styles.scenarioFieldHint}>
            版本由你手填，不从环境或缓存猜测；助手部署前会按目标节点重新核对核心、版本与该节点实际可用的运行环境。
          </p>
        </>
      ) : null}

      {isBedrock ? (
        <p className={styles.scenarioFieldHint}>
          Minecraft Bedrock 使用目标节点查询到的官方当前稳定版，无需额外填写版本。
        </p>
      ) : null}

      <div className={styles.scenarioEnvBox}>
        <p>
          <strong>入口时环境结论（仅作提示）：</strong>
          {environment.label}
          {environment.summary === undefined || environment.summary.trim() === '' ? '' : ` — ${environment.summary.trim()}`}
        </p>
        {blockers.length === 0 ? null : (
          <ul className={styles.scenarioEnvList}>
            {blockers.slice(0, 4).map((item, index) => (
              <li key={`${index}:${item}`}>{item}</li>
            ))}
            {blockers.length > 4 ? <li>另有 {blockers.length - 4} 项阻塞，已随消息发送。</li> : null}
          </ul>
        )}
        <p className={styles.scenarioFieldHint}>
          环境未就绪也可以交接：助手会先复核并处理阻塞项，复查通过后再部署；不会跳过权限、节点限制或 EULA 等硬门槛。
        </p>
      </div>
    </ScenarioMessageDialog>
  );
}
