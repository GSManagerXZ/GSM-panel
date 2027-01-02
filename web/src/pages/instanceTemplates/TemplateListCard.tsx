import { useState } from 'react';
import { Button, Card, Tag, Tooltip } from '@douyinfe/semi-ui';
import {
  IconDelete,
  IconEdit,
  IconFolderOpen,
  IconRefresh,
  IconSync,
  IconTemplate,
} from '@douyinfe/semi-icons';
import type { TemplateView } from '../../api/instanceTemplates';
import { InlineNotice } from '../../components/InlineNotice';
import { formatChinaTime } from '../../lib/format';
import { instanceModeLabel } from '../instances/model';
import { steamBranchDisplayLabel } from '../deployments/model';
import { SteamTemplateUpdateDialog } from './SteamTemplateUpdateDialog';
import {
  sourceLabel,
  templateCanCreate,
  templateFilesBadge,
  templateStatusMeta,
  type TemplateDetailState,
} from './templateListModel';
import pageStyles from '../page.module.css';
import styles from './templates.module.css';

export interface TemplateListCardProps {
  template: TemplateView;
  detailState?: TemplateDetailState;
  nodeName: string;
  focused: boolean;
  deleteBusy: boolean;
  deleteLoadingThis: boolean;
  cardRef?: (element: HTMLElement | null) => void;
  onRefresh: () => void;
  onManageFiles: (template: TemplateView) => void;
  onEditSpec: (template: TemplateView) => void;
  onCreateInstance: (template: TemplateView) => void;
  onDelete: (template: TemplateView) => void;
  onSteamChanged: () => void;
}

/**
 * 单个实例模板的完整管理卡片（直接呈现在模板列表中，不再跳转子页面）：
 * - 占满容器宽度；
 * - 顶部集中展示名称、状态、文件核实状态、来源/版本以及全部管理动作；
 * - 主体展示独占目录、运行方式、绑定实例数、最近更新时间、异常提示及（若后端给出可信目标）Steam 游戏更新区。
 */
export function TemplateListCard({
  template,
  detailState,
  nodeName,
  focused,
  deleteBusy,
  deleteLoadingThis,
  cardRef,
  onRefresh,
  onManageFiles,
  onEditSpec,
  onCreateInstance,
  onDelete,
  onSteamChanged,
}: TemplateListCardProps) {
  const [steamOpen, setSteamOpen] = useState(false);

  const detailPhase = detailState?.phase;
  const statusMeta = templateStatusMeta(template.status);
  const filesMeta = templateFilesBadge(template, detailState);
  const blocked = templateCanCreate(template, detailPhase);
  const createDisabled = blocked !== undefined || template.status !== 'ready';
  const ready = template.status === 'ready';
  const titleId = `template-card-title-${template.id}`;
  const steamTitleId = `template-steam-title-${template.id}`;

  const createButton = (
    <Button
      size="small"
      icon={<IconTemplate />}
      theme="solid"
      type="primary"
      disabled={createDisabled}
      onClick={() => onCreateInstance(template)}
    >
      创建实例并绑定
    </Button>
  );

  return (
    <div ref={cardRef} className={styles.cardAnchor} data-template-id={template.id}>
      <Card
        className={`${pageStyles.card} ${styles.templateCard}${focused ? ` ${styles.templateCardFocused}` : ''}`}
        headerLine
        aria-label={`实例模板 ${template.name}`}
        header={
          <div className={styles.cardHeader}>
            <div className={styles.cardIdentity}>
              <span className={styles.cardIconBox} data-ready={ready ? 'true' : 'false'} aria-hidden="true">
                <IconTemplate size="large" />
              </span>
              <div className={styles.cardTitleBlock}>
                <div className={styles.cardTitleRow}>
                  <h3 id={titleId} className={styles.cardTitle}>
                    {template.name}
                  </h3>
                  <Tag size="small" type="light" color={statusMeta.color}>
                    {statusMeta.label}
                  </Tag>
                  <Tag size="small" type="light" color={filesMeta.color}>
                    {filesMeta.label}
                  </Tag>
                  {focused ? (
                    <Tag size="small" type="ghost" color="blue">
                      当前定位
                    </Tag>
                  ) : null}
                </div>
                <div className={styles.cardMetaRow}>
                  <span>版本 v{template.version}</span>
                  <span className={styles.metaDot} aria-hidden="true">·</span>
                  <span>{sourceLabel(template.source.kind)}</span>
                  <span className={styles.metaDot} aria-hidden="true">·</span>
                  <span className={styles.mono}>{template.id}</span>
                </div>
              </div>
            </div>

            <div className={styles.cardActions}>
              {createDisabled ? (
                <Tooltip content={blocked ?? '模板当前不可用'} trigger="hover">
                  <span className={styles.tooltipAnchor} tabIndex={0}>
                    {createButton}
                  </span>
                </Tooltip>
              ) : (
                createButton
              )}
              <Button
                size="small"
                icon={<IconFolderOpen />}
                disabled={!ready}
                onClick={() => onManageFiles(template)}
              >
                管理模板文件
              </Button>
              <Button
                size="small"
                icon={<IconEdit />}
                disabled={!ready}
                onClick={() => onEditSpec(template)}
              >
                编辑运行规格
              </Button>
              <Tooltip content="刷新该模板状态与文件核实" trigger="hover">
                <span>
                  <Button
                    size="small"
                    theme="borderless"
                    type="tertiary"
                    icon={<IconRefresh />}
                    loading={detailPhase === 'loading'}
                    aria-label={`刷新模板「${template.name}」`}
                    onClick={() => {
                      if (detailPhase !== 'loading') onRefresh();
                    }}
                  />
                </span>
              </Tooltip>
              <Button
                size="small"
                type="danger"
                theme="light"
                icon={<IconDelete />}
                disabled={!ready || (deleteBusy && !deleteLoadingThis)}
                loading={deleteLoadingThis}
                onClick={() => onDelete(template)}
              >
                删除模板
              </Button>
            </div>
          </div>
        }
      >
        <div className={styles.cardBody}>
          {template.description ? (
            <p className={styles.cardDescription}>{template.description}</p>
          ) : null}

          <dl className={styles.factsGrid}>
            <div className={`${styles.factItem} ${styles.factItemWide}`}>
              <dt>独占目录</dt>
              <dd className={styles.mono}>{template.workDir}</dd>
            </div>
            <div className={styles.factItem}>
              <dt>运行方式</dt>
              <dd>
                {template.spec === undefined ? (
                  <Tag size="small" type="light" color="amber">未配置</Tag>
                ) : (
                  instanceModeLabel(template.spec.mode)
                )}
              </dd>
            </div>
            <div className={styles.factItem}>
              <dt>本节点绑定实例</dt>
              <dd>{template.instanceCount} 个</dd>
            </div>
            <div className={styles.factItem}>
              <dt>最近更新</dt>
              <dd>{formatChinaTime(template.updatedAt)}</dd>
            </div>
          </dl>

          {detailPhase === 'error' && detailState?.error ? (
            <InlineNotice
              type="warning"
              title="模板文件状态未核实"
              description={`${detailState.error}；当前展示列表基础信息，可点击右上角刷新重试核实。`}
            />
          ) : null}

          {template.spec === undefined ? (
            <InlineNotice
              type="warning"
              title="尚未配置启动规格"
              description="可以先上传模板文件；创建或维护实例前必须保存有效运行规格。"
            />
          ) : null}

          {template.fileReason ? (
            <InlineNotice type="warning" description={template.fileReason} />
          ) : null}

          {blocked !== undefined &&
          template.spec !== undefined &&
          !template.fileReason &&
          detailPhase !== 'loading' &&
          detailPhase !== 'error' ? (
            <p className={styles.blockedHint}>{blocked}</p>
          ) : null}

          {template.steam === undefined ? null : (
            <section className={styles.steamPanel} aria-labelledby={steamTitleId}>
              <div className={styles.steamHead}>
                <div className={styles.steamTitleRow}>
                  <h4 id={steamTitleId} className={styles.steamTitle}>
                    Steam 游戏更新
                  </h4>
                  <Tag size="small" type="light" color={template.steam.requiresAccount ? 'amber' : 'teal'}>
                    {template.steam.requiresAccount ? '需要节点已认证账号' : '支持匿名更新'}
                  </Tag>
                </div>
                <Button
                  size="small"
                  icon={<IconSync />}
                  theme="solid"
                  type="primary"
                  disabled={template.status !== 'ready'}
                  onClick={() => setSteamOpen(true)}
                >
                  更新模板游戏
                </Button>
              </div>
              <dl className={styles.steamFacts}>
                <div className={styles.steamFact}>
                  <dt>Steam AppID</dt>
                  <dd className={styles.mono}>{template.steam.appId}</dd>
                </div>
                <div className={styles.steamFact}>
                  <dt>更新分支</dt>
                  <dd>{steamBranchDisplayLabel(template.steam.branch)}</dd>
                </div>
                <div className={styles.steamFact}>
                  <dt>登录方式</dt>
                  <dd>
                    {template.steam.requiresAccount
                      ? '使用该节点已认证的 Steam 账号（每次选择）'
                      : '匿名，或选择该节点已认证的 Steam 账号'}
                  </dd>
                </div>
              </dl>
              <p className={styles.steamDesc}>
                通过该节点上的 SteamCMD 更新模板自身目录中的游戏文件，沿用原分支。只更新模板，已创建实例保持原状，模板目录不会被清空。
                {template.status === 'ready' ? null : ' 模板当前不可更新，请等待办理中的任务结束后再试。'}
              </p>
            </section>
          )}
        </div>
      </Card>

      {template.steam === undefined ? null : (
        <SteamTemplateUpdateDialog
          key={`steam-update:${template.nodeId}:${template.id}`}
          visible={steamOpen}
          template={template}
          steam={template.steam}
          nodeName={nodeName}
          onClose={() => setSteamOpen(false)}
          onChanged={onSteamChanged}
        />
      )}
    </div>
  );
}
