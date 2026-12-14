import { Checkbox, Tag } from '@douyinfe/semi-ui';
import {
  IconArchive,
  IconComponent,
  IconDesktop,
  IconLayers,
  IconServer,
} from '@douyinfe/semi-icons';
import type { InspectionResult } from '../../api/systemUpgrade';
import { platformLabel, signatureMeta, textOr } from '../../lib/systemUpgrade';
import { nodeSignatureMeta } from '../../lib/pluginSigning';
import {
  isNodeComponentSelected,
  selectablePluginIds,
  toggleAllNodeComponents,
  toggleNodeComponent,
  type UpgradeComponentItem,
  type UpgradeComponentKind,
  type UpgradeTargetSelection,
} from '../../lib/systemUpgradeFlow';
import { shortId } from '../../lib/systemUpgradeNode';
import pageStyles from '../page.module.css';
import styles from './upgrade.module.css';

interface InspectionPreviewProps {
  result: InspectionResult;
  items: UpgradeComponentItem[];
  selected: UpgradeTargetSelection | null;
  disabled?: boolean;
  onSelect: (selection: UpgradeTargetSelection) => void;
}

function componentIcon(kind: UpgradeComponentKind) {
  switch (kind) {
    case 'panel':
      return <IconDesktop aria-hidden="true" />;
    case 'agent':
      return <IconServer aria-hidden="true" />;
    case 'fileComponents':
      return <IconLayers aria-hidden="true" />;
    case 'plugin':
      return <IconComponent aria-hidden="true" />;
    default:
      return <IconArchive aria-hidden="true" />;
  }
}

/**
 * 步骤二组件清单：展示压缩包基础信息与自动识别出的更新组件列表。
 * 独立插件可多选并按包内插件全选；面板、Agent 与文件组件组合仍单选，两类互斥。
 */
export function InspectionPreview({
  result,
  items,
  selected,
  disabled = false,
  onSelect,
}: InspectionPreviewProps) {
  const panelSignature = signatureMeta(result.signatureStatus ?? '');
  const hasPanelComponent = result.panel != null;
  const hasNodeComponents = (result.nodeComponents ?? []).length > 0;
  const nodeSignature = nodeSignatureMeta(result.nodeSignatureStatus, result.nodeSigningKeyId);
  const sha256 = (result.archiveSha256 ?? '').trim();
  const selectableCount = items.filter((item) => item.selectable && item.selection !== undefined).length;
  const actionableCount = items.filter((item) => item.actionable).length;
  const pluginIds = selectablePluginIds(items);
  const selectedPluginCount = pluginIds.filter((id) => isNodeComponentSelected(selected, id)).length;
  const allPluginsSelected = pluginIds.length > 0 && selectedPluginCount === pluginIds.length;
  const somePluginsSelected = selectedPluginCount > 0 && !allPluginsSelected;
  const panelSelected = selected?.kind === 'panel';

  const renderBody = (item: UpgradeComponentItem) => (
    <>
      <div className={styles.componentLeft}>
        <span className={styles.componentIcon}>{componentIcon(item.kind)}</span>
        <div className={styles.componentInfo}>
          <div className={styles.componentHead}>
            <span className={styles.componentName}>{item.title}</span>
            {item.code === undefined ? null : (
              <span className={`${styles.componentCode} ${pageStyles.mono}`}>{item.code}</span>
            )}
          </div>
          {item.dependenciesText === undefined ? null : (
            <p className={styles.componentReason}>依赖：{item.dependenciesText}</p>
          )}
          {item.reason === undefined ? null : (
            <p className={styles.componentReason}>{item.reason}</p>
          )}
        </div>
      </div>
      <div className={styles.componentRight}>
        <span className={`${styles.componentVersion} ${pageStyles.mono}`}>{item.versionText}</span>
        <Tag size="small" color={item.statusTone}>
          {item.statusLabel}
        </Tag>
      </div>
    </>
  );

  return (
    <>
      <div className={styles.packageBar}>
        <div className={styles.packageMeta}>
          <span>
            {platformLabel(result.targetOS ?? '')} /{' '}
            <span className={pageStyles.mono}>{textOr(result.targetArch)}</span>
          </span>
          {hasPanelComponent ? (
            <span className={styles.signatureTagGroup}>
              面板签名
              <Tag size="small" color={panelSignature.tone}>
                {panelSignature.label}
              </Tag>
            </span>
          ) : null}
          {hasNodeComponents ? (
            <span className={styles.signatureTagGroup}>
              节点签名
              <Tag size="small" color={nodeSignature.tone}>
                {nodeSignature.label}
              </Tag>
            </span>
          ) : null}
          {!hasPanelComponent && !hasNodeComponents ? (
            <Tag size="small" color={panelSignature.tone}>
              {panelSignature.label}
            </Tag>
          ) : null}
          {hasNodeComponents && nodeSignature.keyId !== undefined ? (
            <span className={styles.signatureKey} title={nodeSignature.keyId}>
              节点 Key <span className={pageStyles.mono}>{shortId(nodeSignature.keyId, 16)}</span>
            </span>
          ) : null}
        </div>
        {sha256 === '' ? null : (
          <span className={`${styles.sectionHint} ${pageStyles.mono}`} title={sha256}>
            SHA-256 {shortId(sha256, 16)}
          </span>
        )}
      </div>

      <section className={styles.sectionBlock} aria-labelledby="upgrade-components-title">
        <div className={styles.sectionHead}>
          <h2 id="upgrade-components-title" className={styles.sectionTitle}>
            更新组件
          </h2>
          {disabled ? (
            <span className={styles.sectionHint}>仅查看原预检结果</span>
          ) : pluginIds.length > 1 ? (
            <div className={styles.sectionHeadActions}>
              <span className={styles.sectionHint}>
                已选 <span className={pageStyles.mono}>{selectedPluginCount}</span> /{' '}
                <span className={pageStyles.mono}>{pluginIds.length}</span> 个插件
              </span>
              <Checkbox
                checked={allPluginsSelected}
                indeterminate={somePluginsSelected}
                disabled={disabled}
                onChange={(event) => onSelect(toggleAllNodeComponents(items, event.target.checked === true))}
              >
                全选插件
              </Checkbox>
            </div>
          ) : selectableCount > 1 ? (
            <span className={styles.sectionHint}>请选择一个组件</span>
          ) : actionableCount === 0 ? (
            <Tag size="small" color="grey">
              无可更新组件
            </Tag>
          ) : null}
        </div>

        {items.length === 0 ? (
          <p className={styles.sectionHint}>包内未识别到可更新组件。</p>
        ) : (
          <ul className={styles.componentList} aria-label="识别到的更新组件">
            {items.map((item) => {
              const itemSelection = item.selection;
              const componentId =
                itemSelection?.kind === 'node' ? itemSelection.componentIds[0] : undefined;
              const isMultiPlugin =
                !disabled && item.kind === 'plugin' &&
                item.selectable &&
                item.actionable &&
                componentId !== undefined;
              const isSelected =
                itemSelection?.kind === 'panel'
                  ? panelSelected
                  : componentId !== undefined && isNodeComponentSelected(selected, componentId);
              const canClick =
                selectableCount > 1 && item.selectable && itemSelection !== undefined && !disabled;
              const cardClass = [
                styles.componentCard,
                isMultiPlugin ? styles.componentChoice : '',
                canClick && !isMultiPlugin ? styles.componentCardSelectable : '',
                isSelected ? styles.componentCardSelected : '',
                !item.actionable ? styles.componentCardReadonly : '',
              ]
                .filter(Boolean)
                .join(' ');

              if (isMultiPlugin && componentId !== undefined) {
                return (
                  <li key={item.key}>
                    <Checkbox
                      className={cardClass}
                      checked={isSelected}
                      disabled={disabled}
                      onChange={(event) =>
                        onSelect(
                          toggleNodeComponent(selected, componentId, event.target.checked === true),
                        )
                      }
                      aria-label={`选择插件 ${item.title}`}
                    >
                      <span className={styles.componentCardBody}>{renderBody(item)}</span>
                    </Checkbox>
                  </li>
                );
              }

              return (
                <li key={item.key}>
                  {canClick && itemSelection !== undefined && !isMultiPlugin ? (
                    <button
                      type="button"
                      className={cardClass}
                      aria-pressed={isSelected}
                      onClick={() => onSelect(itemSelection)}
                    >
                      {renderBody(item)}
                    </button>
                  ) : (
                    <div className={cardClass}>{renderBody(item)}</div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </>
  );
}
