import { Button, Checkbox, Tag } from '@douyinfe/semi-ui';
import {
  IconChevronDown,
  IconChevronUp,
  IconComponent,
  IconDesktop,
  IconInfoCircle,
  IconServer,
} from '@douyinfe/semi-icons';
import type { InspectionResult, ReleaseOptions } from '../../api/systemUpgrade';
import { formatBytes } from '../../lib/format';
import { nodeSignatureMeta } from '../../lib/pluginSigning';
import {
  isReleaseNodeEnabled,
  releaseFoldIdentity,
  releaseNodeBlockedHint,
  releaseNodeCurrentHint,
  releaseNodeOpen,
  releaseNodeSelectionState,
  releaseNodeUpdateState,
  releasePanelMeta,
  releasePluginMeta,
  releaseScopedNodes,
  releaseVersionText,
  selectablePlugins,
  setReleaseNodeAllPlugins,
  setReleaseNodeEnabled,
  setReleasePanelSelected,
  setReleasePluginSelected,
  toggleReleaseNodeOpen,
  type ReleaseSelection,
  type ReleaseNodeFoldState,
} from '../../lib/releaseUpgrade';
import { panelCompatibilityMeta, platformLabel, signatureMeta, textOr } from '../../lib/systemUpgrade';
import { shortId } from '../../lib/systemUpgradeNode';
import pageStyles from '../page.module.css';
import styles from './upgrade.module.css';
import { useState, type ReactNode } from 'react';

interface ReleaseCandidatesProps {
  options: ReleaseOptions;
  result: InspectionResult;
  selection: ReleaseSelection;
  disabled?: boolean;
  onSelect: (next: ReleaseSelection) => void;
  /** 单节点（共享模式）已绑定的目标；该节点默认纳入并预填默认插件 */
  lockedNodeId?: string;
  /** 节点程序（Agent）仍走原独立确认，由页面把该区块传进来 */
  agentSlot?: ReactNode;
}

/**
 * 完整发行包的候选清单：面板一张卡，节点按台分组列出插件，Agent 单独一块。
 * 勾选状态完全由页面持有，本组件只渲染与上报；候选的「可选/不可选」以服务端判定为准。
 */
export function ReleaseCandidates({
  options,
  result,
  selection,
  disabled = false,
  onSelect,
  lockedNodeId,
  agentSlot,
}: ReleaseCandidatesProps) {
  const panelMeta = releasePanelMeta(options.panel);
  const panelSignature = signatureMeta(options.panel.signatureStatus || result.signatureStatus || '');
  const compatibility = panelCompatibilityMeta(options.panel.compatible);
  const nodeSignature = nodeSignatureMeta(result.nodeSignatureStatus, result.nodeSigningKeyId);
  const change = (next: ReleaseSelection) => {
    if (!disabled) onSelect(next);
  };

  const panelVersion = releaseVersionText(options.panel.currentVersion, options.panel.version);
  // 单节点共享模式只渲染已绑定的唯一目标；后端列出的其它节点不进入本次界面
  const scopedNodes = releaseScopedNodes(options, { lockedNodeId });
  const hiddenNodeCount = options.nodes.length - scopedNodes.length;
  // 折叠状态绑定「本次包 + 当前目标」身份：同一份候选重新读取不抢手动展开/折叠，
  // 换新包或换节点目标时回到默认（需升级的展开，明确无需更新的折叠）。
  const foldIdentity = releaseFoldIdentity(options, { lockedNodeId });
  const [fold, setFold] = useState<ReleaseNodeFoldState>({ identity: '', open: {} });
  const panelReasonParts: string[] = [];
  if ((options.panel.reason ?? '').trim() !== '') {
    panelReasonParts.push((options.panel.reason ?? '').trim());
  }
  for (const mismatch of result.panel?.mismatches ?? []) {
    const text = mismatch.trim();
    if (text !== '' && !panelReasonParts.includes(text)) {
      panelReasonParts.push(text);
    }
  }

  return (
    <>
      <div className={styles.packageBar}>
        <div className={styles.packageMeta}>
          <span>
            完整发行包 · {platformLabel(result.targetOS ?? '')} /{' '}
            <span className={pageStyles.mono}>{textOr(result.targetArch)}</span>
          </span>
          <span>大小 {formatBytes(options.size)}</span>
          <span className={styles.signatureTagGroup}>
            面板签名
            <Tag size="small" color={panelSignature.tone}>
              {panelSignature.label}
            </Tag>
          </span>
          <span className={styles.signatureTagGroup}>
            节点签名
            <Tag size="small" color={nodeSignature.tone}>
              {nodeSignature.label}
            </Tag>
          </span>
        </div>
        <span className={styles.sectionHint} title={options.archiveSha256}>
          <span className={pageStyles.mono}>SHA-256 {shortId(options.archiveSha256, 16)}</span>
        </span>
      </div>

      <p className={styles.sectionHint}>
        节点收到的是包内原签名子包：
        <span className={pageStyles.mono}> main {formatBytes(options.main.size)}</span>
        {options.fileComponents === undefined ? null : (
          <>
            ，<span className={pageStyles.mono}>文件组件组合 {formatBytes(options.fileComponents.size)}</span>
          </>
        )}
        。页面只按区间切片上传，不把整包读进内存。
      </p>

      <section className={styles.sectionBlock} aria-labelledby="release-panel-title">
        <div className={styles.sectionHead}>
          <h2 id="release-panel-title" className={styles.sectionTitle}>
            面板程序
          </h2>
          <span className={styles.sectionHint}>
            {options.panel.defaultSelected
              ? '默认已勾选：可信签名、兼容且版本更高'
              : '默认未勾选'}
          </span>
        </div>
        <ul className={styles.componentList}>
          <li>
            <Checkbox
              className={`${styles.componentCard} ${styles.componentChoice} ${selection.panel ? styles.componentCardSelected : ''}`}
              checked={selection.panel}
              disabled={disabled || !options.panel.available}
              onChange={(event) =>
                change(setReleasePanelSelected(options, selection, event.target.checked === true))
              }
              aria-label="选择更新面板程序"
            >
              <span className={styles.componentCardBody}>
                <span className={styles.componentLeft}>
                  <span className={styles.componentIcon}>
                    <IconDesktop aria-hidden="true" />
                  </span>
                  <span className={styles.componentInfo}>
                    <span className={styles.componentHead}>
                      <span className={styles.componentName}>面板程序</span>
                      <span className={`${styles.componentCode} ${pageStyles.mono}`}>gsm-panel</span>
                      <Tag size="small" color={compatibility.tone}>
                        {compatibility.label}
                      </Tag>
                    </span>
                    {panelReasonParts.length === 0 ? (
                      <p className={styles.componentReason}>
                        更新完成后面板会重启；该步骤在所有节点完成后由面板自动交接。
                      </p>
                    ) : (
                      <p className={styles.componentReason}>{panelReasonParts.join('；')}</p>
                    )}
                  </span>
                </span>
                <span className={styles.componentRight}>
                  <span className={`${styles.componentVersion} ${pageStyles.mono}`}>{panelVersion}</span>
                  <Tag size="small" color={panelMeta.tone}>
                    {panelMeta.label}
                  </Tag>
                </span>
              </span>
            </Checkbox>
          </li>
        </ul>
      </section>

      <section className={styles.sectionBlock} aria-labelledby="release-nodes-title">
        <div className={styles.sectionHead}>
          <h2 id="release-nodes-title" className={styles.sectionTitle}>
            节点插件
          </h2>
          <span className={styles.sectionHint}>
            {hiddenNodeCount > 0
              ? '单节点共享模式只显示已绑定的目标节点；其它节点不参与本次升级。'
              : '多节点默认不纳入任何节点；纳入某台后只预选它「已安装、版本严格更低且预检通过」的插件。'}
          </span>
        </div>

        {scopedNodes.length === 0 ? (
          <p className={styles.sectionHint}>本次包内没有可在节点上安装或升级的插件。</p>
        ) : (
          <ul className={styles.candidateGroups} aria-label="逐节点插件候选">
            {scopedNodes.map((node, index) => {
              const selectable = selectablePlugins(node);
              const enabled = isReleaseNodeEnabled(selection, node.nodeId);
              const pluginState = releaseNodeSelectionState(selection, node);
              const selectedCount = (selection.plugins[node.nodeId] ?? []).filter((id) =>
                node.plugins.some((plugin) => plugin.id === id),
              ).length;
              // 只有「明确无需更新」的节点默认折叠：不可选、未预检完或需升级的都保持展开
              const updateState = releaseNodeUpdateState(node);
              const open = releaseNodeOpen(fold, foldIdentity, node.nodeId, updateState !== 'current');
              const panelId = `release-node-plugins-${index}`;
              const currentHint = releaseNodeCurrentHint(node);
              const blockedHint = releaseNodeBlockedHint(node, open);
              return (
                <li key={node.nodeId} className={styles.candidateGroup}>
                  <div className={styles.candidateGroupHead}>
                    <Checkbox
                      checked={enabled}
                      disabled={disabled || selectable.length === 0}
                      onChange={(event) => {
                        change(
                          setReleaseNodeEnabled(
                            options,
                            selection,
                            node.nodeId,
                            event.target.checked === true,
                          ),
                        );
                      }}
                      aria-label={`将节点 ${node.name} 纳入本次升级`}
                    >
                      <span className={styles.candidateGroupTitle}>
                        <IconServer aria-hidden="true" />
                        <span className={styles.nodeName}>{node.name}</span>
                        {node.nodeId === lockedNodeId ? (
                          <Tag size="small" color="light-blue">
                            共享模式目标
                          </Tag>
                        ) : null}
                        {updateState === 'current' ? (
                          <Tag size="small" color="grey">
                            版本一致
                          </Tag>
                        ) : null}
                      </span>
                    </Checkbox>
                    <div className={styles.candidateGroupActions}>
                      <span className={styles.nodeMeta}>
                        {node.os === undefined ? null : (
                          <span>
                            {platformLabel(node.os)} / <span className={pageStyles.mono}>{textOr(node.arch)}</span>
                          </span>
                        )}
                        {node.agentVersion === undefined ? null : (
                          <span>
                            节点程序 <span className={pageStyles.mono}>{node.agentVersion}</span>
                          </span>
                        )}
                        <span>
                          已勾选 <span className={pageStyles.mono}>{selectedCount}</span> /{' '}
                          <span className={pageStyles.mono}>{selectable.length}</span>
                        </span>
                      </span>
                      {enabled && selectable.length > 0 ? (
                        <Button
                          size="small"
                          theme="borderless"
                          disabled={disabled}
                          onClick={() =>
                            change(
                              setReleaseNodeAllPlugins(
                                options,
                                selection,
                                node.nodeId,
                                pluginState !== 'all',
                              ),
                            )
                          }
                        >
                          {pluginState === 'all' ? '清空该节点插件' : '选入该节点全部可选插件'}
                        </Button>
                      ) : null}
                      {node.plugins.length === 0 ? null : (
                        <Button
                          size="small"
                          theme="borderless"
                          icon={open ? <IconChevronUp /> : <IconChevronDown />}
                          aria-expanded={open}
                          aria-controls={panelId}
                          aria-label={`${open ? '收起' : '展开'}节点 ${node.name} 的插件候选`}
                          onClick={() =>
                            setFold(toggleReleaseNodeOpen(fold, foldIdentity, node.nodeId, open))
                          }
                        >
                          {open ? '收起' : '展开'}
                        </Button>
                      )}
                    </div>
                  </div>

                  {currentHint === '' ? null : (
                    <p className={styles.candidateGroupHint}>{currentHint}</p>
                  )}
                  {enabled && selectedCount === 0 ? (
                    <p className={styles.candidateGroupHint}>
                      已纳入本次升级，但还没有勾选插件：请展开后选择要更新的插件，或取消纳入本节点。
                    </p>
                  ) : null}
                  {!enabled && selectable.length > 0 ? (
                    <p className={styles.candidateGroupHint}>
                      勾选本行复选框才会把该节点纳入本次升级；单独勾选插件也会自动纳入本节点。
                    </p>
                  ) : null}
                  {blockedHint === '' ? null : (
                    <p className={styles.candidateGroupHint}>{blockedHint}</p>
                  )}
                  {updateState === 'empty' ? (
                    <p className={styles.candidateGroupHint}>该节点本次没有可勾选的插件。</p>
                  ) : null}

                  <ul
                    id={panelId}
                    hidden={!open}
                    className={styles.pluginList}
                    aria-label={node.plugins.length === 0 ? undefined : `${node.name} 的插件候选`}
                  >
                    {node.plugins.map((plugin) => {
                      const meta = releasePluginMeta(plugin);
                      const updateNotice = (plugin.updateNotice ?? '').trim();
                      const selected =
                        plugin.eligible && (selection.plugins[node.nodeId] ?? []).includes(plugin.id);
                      return (
                        <li key={plugin.id} className={styles.pluginItem}>
                          <Checkbox
                            checked={selected}
                            disabled={disabled || !plugin.eligible}
                            onChange={(event) => {
                              change(
                                setReleasePluginSelected(
                                  options,
                                  selection,
                                  node.nodeId,
                                  plugin.id,
                                  event.target.checked === true,
                                ),
                              );
                            }}
                            aria-label={`选择插件 ${plugin.id}（${node.name}）`}
                          >
                            <span className={styles.pluginBody}>
                              <span className={styles.componentLeft}>
                                <span className={styles.componentIcon}>
                                  <IconComponent aria-hidden="true" />
                                </span>
                                <span className={styles.componentInfo}>
                                  <span className={styles.componentHead}>
                                    <span className={styles.componentName}>{plugin.id}</span>
                                    {plugin.defaultSelected ? (
                                      <Tag size="small" color="light-blue">
                                        默认勾选
                                      </Tag>
                                    ) : null}
                                  </span>
                                  {plugin.id === 'file.manager' && node.os === 'linux' ? (
                                    <p className={styles.componentReason}>
                                      与文件执行器作为同一签名组合更新；节点会核对原包摘要，网页不写信任。
                                    </p>
                                  ) : null}
                                  {plugin.reason === undefined ? null : (
                                    <p className={styles.componentReason}>{plugin.reason}</p>
                                  )}
                                  {plugin.eligible && updateNotice !== '' ? (
                                    <p className={styles.noticeLine}>
                                      <IconInfoCircle
                                        size="small"
                                        className={styles.noticeIcon}
                                        aria-hidden="true"
                                      />
                                      <span>{updateNotice}</span>
                                    </p>
                                  ) : null}
                                </span>
                              </span>
                              <span className={styles.componentRight}>
                                <span className={`${styles.componentVersion} ${pageStyles.mono}`}>
                                  {releaseVersionText(plugin.currentVersion, plugin.version)}
                                </span>
                                <Tag size="small" color={meta.tone}>
                                  {meta.label}
                                </Tag>
                              </span>
                            </span>
                          </Checkbox>
                        </li>
                      );
                    })}
                  </ul>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {agentSlot}
    </>
  );
}
