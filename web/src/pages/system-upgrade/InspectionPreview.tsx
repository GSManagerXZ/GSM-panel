import { Tag } from '@douyinfe/semi-ui';
import {
  IconArchive,
  IconComponent,
  IconDesktop,
  IconLayers,
  IconServer,
} from '@douyinfe/semi-icons';
import type { InspectionResult } from '../../api/systemUpgrade';
import { platformLabel, signatureMeta, textOr } from '../../lib/systemUpgrade';
import {
  sameUpgradeSelection,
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
 * 多个可更新组件时支持单选切换，面板与节点操作仍分别确认、互不捆绑。
 */
export function InspectionPreview({
  result,
  items,
  selected,
  disabled = false,
  onSelect,
}: InspectionPreviewProps) {
  const signature = signatureMeta(result.signatureStatus ?? '');
  const sha256 = (result.archiveSha256 ?? '').trim();
  const selectableCount = items.filter((item) => item.selectable && item.selection !== undefined).length;
  const actionableCount = items.filter((item) => item.actionable).length;

  return (
    <>
      <div className={styles.packageBar}>
        <div className={styles.packageMeta}>
          <span>
            {platformLabel(result.targetOS ?? '')} /{' '}
            <span className={pageStyles.mono}>{textOr(result.targetArch)}</span>
          </span>
          <Tag size="small" color={signature.tone}>
            {signature.label}
          </Tag>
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
          {selectableCount > 1 ? (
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
              const isSelected =
                item.selection !== undefined && sameUpgradeSelection(selected, item.selection);
              const canClick =
                selectableCount > 1 && item.selectable && item.selection !== undefined && !disabled;
              const cardClass = [
                styles.componentCard,
                canClick ? styles.componentCardSelectable : '',
                isSelected ? styles.componentCardSelected : '',
                !item.actionable ? styles.componentCardReadonly : '',
              ]
                .filter(Boolean)
                .join(' ');

              const content = (
                <>
                  <div className={styles.componentLeft}>
                    <span className={styles.componentIcon}>{componentIcon(item.kind)}</span>
                    <div className={styles.componentInfo}>
                      <div className={styles.componentHead}>
                        <span className={styles.componentName}>{item.title}</span>
                        {item.code === undefined ? null : (
                          <span className={`${styles.componentCode} ${pageStyles.mono}`}>
                            {item.code}
                          </span>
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
                    <span className={`${styles.componentVersion} ${pageStyles.mono}`}>
                      {item.versionText}
                    </span>
                    <Tag size="small" color={item.statusTone}>
                      {item.statusLabel}
                    </Tag>
                  </div>
                </>
              );

              return (
                <li key={item.key}>
                  {canClick && item.selection !== undefined ? (
                    <button
                      type="button"
                      className={cardClass}
                      aria-pressed={isSelected}
                      onClick={() => onSelect(item.selection!)}
                    >
                      {content}
                    </button>
                  ) : (
                    <div className={cardClass}>{content}</div>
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
