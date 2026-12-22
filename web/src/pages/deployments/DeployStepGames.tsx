import { useState } from 'react';
import {
  Button,
  Empty,
  Input,
  Radio,
  RadioGroup,
  Skeleton,
  Tag,
  Tooltip,
} from '@douyinfe/semi-ui';
import {
  IconArrowLeft,
  IconExternalOpen,
  IconGlobe,
  IconImage,
  IconKey,
  IconRefresh,
  IconSearch,
  IconServer,
} from '@douyinfe/semi-icons';
import { InlineNotice } from '../../components/InlineNotice';
import type { NodeRecord } from '../../api/nodes';
import type {
  SteamDeploymentCatalog,
  SteamLoginMode,
  SteamMarketGame,
  SteamOperation,
} from '../../api/gameDeployments';
import type { InstanceNodeOptions } from '../../api/instances';
import type { SteamAccounts } from '../../api/steamAuth';
import type { NodeResourcePhase } from './useNodeDeployData';
import { DeployGameDialog } from './DeployGameDialog';
import { SteamLogo } from './SteamLogo';
import {
  catalogPlatformText,
  deploymentDirectorySuggestion,
  filterMarketGamesByLogin,
  gameLoginText,
  gameModeText,
  gamePlatformsText,
  gamePortsText,
  launchDefaultCommandOf,
  launchCommandPreview,
  sanitizeDirectoryName,
  type DeployWizardStep,
  type GameLoginFilter,
} from './model';
import pageStyles from '../page.module.css';
import styles from './deployments.module.css';

export interface DeployStepGamesProps {
  node: NodeRecord;
  catalog?: SteamDeploymentCatalog;
  /** 生效的 Linux 原生模式（节点返回或本次确认）；部署与分支查询显式携带 */
  runtime?: 'native';
  catalogPhase: NodeResourcePhase;
  catalogError?: string;
  options?: InstanceNodeOptions;
  accounts?: SteamAccounts;
  steamSupported: boolean;
  typesLoading: boolean;
  typeId: string;
  loginMode: SteamLoginMode;
  selectedAccountId: string;
  /** 单节点：目标自动绑定，节点摘要不再跳到已隐藏的节点步骤 */
  targetBound?: boolean;
  backLabel?: string;
  onJumpStep: (step: DeployWizardStep) => void;
  onReloadAll: () => void;
  /** 只重读当前节点 Steam 清单：清单在别处更新后使用，不重取目录选项 */
  onReloadCatalog?: () => void;
  onDeploySubmitted: (
    operation: SteamOperation,
    context: { gameName: string; nodeName: string },
  ) => void;
}

/**
 * 引导第四步：展示当前节点可部署的 Steam 游戏清单，并承接部署弹窗。
 * 顶部保留可一键回跳的配置总览条，支持按登录方式与关键词实时筛选。
 */
export function DeployStepGames({
  node,
  catalog,
  runtime,
  catalogPhase,
  catalogError,
  options,
  accounts,
  steamSupported,
  typesLoading,
  typeId,
  loginMode,
  selectedAccountId,
  targetBound = false,
  backLabel,
  onJumpStep,
  onReloadAll,
  onReloadCatalog,
  onDeploySubmitted,
}: DeployStepGamesProps) {
  const [search, setSearch] = useState('');
  const [loginFilter, setLoginFilter] = useState<GameLoginFilter>('all');
  const [deployGame, setDeployGame] = useState<SteamMarketGame | null>(null);
  const [coverErrors, setCoverErrors] = useState<Record<string, boolean>>({});

  const ready = catalog?.ready === true;
  const canDeploy = steamSupported && typeId === 'steam' && ready && !typesLoading;
  const allGames = catalog?.games ?? [];
  const anonymousCount = allGames.filter((game) => game.anonymous).length;
  const accountRequiredCount = allGames.length - anonymousCount;
  const visibleGames = filterMarketGamesByLogin(allGames, search, loginFilter);

  const selectedAccount = (accounts?.accounts ?? []).find(
    (item) => item.accountId === selectedAccountId,
  );
  const windows =
    /^win/i.test((node.os ?? '').trim()) ||
    (catalog?.platform ?? '').trim().toLowerCase() === 'windows';
  const missingWindowsBasePath =
    windows && catalog !== undefined && (catalog.basePath ?? '').trim() === '';

  const directorySuggestion =
    deployGame === null
      ? { directory: '', view: 'host' as const }
      : deploymentDirectorySuggestion(options, catalog, deployGame, node.os);
  const pickerStart =
    (options?.fileRoot ?? '').trim() !== ''
      ? (options?.fileRoot ?? '')
      : (catalog?.basePath ?? '');

  return (
    <section className={`${pageStyles.surfaceCard} ${styles.stepStage}`} aria-labelledby="deploy-step-games-title">
      <div className={styles.summaryStrip} aria-label="本次部署已选配置">
        <div className={styles.summaryStripPills}>
          <button
            type="button"
            className={styles.summaryPill}
            onClick={() => onJumpStep(0)}
          >
            <span className={styles.summaryPillIcon} aria-hidden="true">
              <SteamLogo size={16} />
            </span>
            <span className={styles.summaryPillBody}>
              <span className={styles.summaryPillLabel}>部署类型</span>
              <span className={styles.summaryPillValue}>Steam</span>
            </span>
            <span className={styles.summaryPillEdit}>修改</span>
          </button>

          <button
            type="button"
            className={styles.summaryPill}
            onClick={() => onJumpStep(targetBound ? 0 : 1)}
          >
            <span className={styles.summaryPillIcon} aria-hidden="true">
              <IconServer size="small" />
            </span>
            <span className={styles.summaryPillBody}>
              <span className={styles.summaryPillLabel}>目标节点</span>
              <span className={styles.summaryPillValue}>
                {node.name}
                <span className={`${pageStyles.mono} ${styles.summaryPillSub}`}>
                  {catalogPlatformText(catalog)}
                </span>
              </span>
            </span>
            {targetBound ? (
              <Tag size="small" type="ghost" color="grey">
                自动绑定
              </Tag>
            ) : null}
            {runtime === 'native' ? (
              <Tag size="small" type="light" color="blue">
                Linux 原生
              </Tag>
            ) : null}
            <Tag size="small" type="light" color={ready ? 'green' : 'amber'}>
              {ready ? '就绪' : '未就绪'}
            </Tag>
          </button>

          <button
            type="button"
            className={styles.summaryPill}
            onClick={() => onJumpStep(2)}
          >
            <span className={styles.summaryPillIcon} aria-hidden="true">
              {loginMode === 'account' ? <IconKey size="small" /> : <IconGlobe size="small" />}
            </span>
            <span className={styles.summaryPillBody}>
              <span className={styles.summaryPillLabel}>Steam 账户</span>
              <span className={styles.summaryPillValue}>
                {loginMode === 'account'
                  ? selectedAccount === undefined
                    ? '未选择绑定账号'
                    : `绑定 · ${selectedAccount.loginName}`
                  : '匿名登录'}
              </span>
            </span>
            <span className={styles.summaryPillEdit}>切换</span>
          </button>
        </div>

        <Tooltip content="重新校验节点环境与游戏清单" trigger="hover">
          <Button
            size="small"
            icon={<IconRefresh />}
            loading={catalogPhase === 'loading'}
            onClick={onReloadAll}
          >
            重新校验
          </Button>
        </Tooltip>
      </div>

      {catalogError === undefined ? null : (
        <InlineNotice
          type="danger"
          title="重新校验节点失败"
          description={`${catalogError}${catalog === undefined ? '；未就绪时不展示可部署游戏。' : '；当前保留上一次成功读取的结果。'} 可重试。`}
        />
      )}

      {missingWindowsBasePath ? (
        <div className={styles.noticeStack}>
          <InlineNotice
            type="warning"
            title="尚未配置该 Windows 节点的目录起点"
            description="请先在「选择目标节点与环境检测」步骤设置实例目录起点。"
          />
          <div className={pageStyles.actions}>
            <Button size="small" onClick={() => onJumpStep(1)}>
              返回配置目录起点
            </Button>
          </div>
        </div>
      ) : null}

      <div className={styles.gamesToolbar}>
        <div className={styles.gamesToolbarLeft}>
          <div className={styles.gamesHeadingGroup}>
            <h2 id="deploy-step-games-title" className={styles.stepTitle}>
              可部署游戏
            </h2>
            <Tag size="small" type="light" color={canDeploy ? 'green' : 'amber'}>
              {canDeploy ? `共 ${allGames.length} 款` : '环境未就绪'}
            </Tag>
          </div>
          {canDeploy && allGames.length > 0 ? (
            <RadioGroup
              type="button"
              buttonSize="small"
              value={loginFilter}
              aria-label="按登录要求筛选游戏"
              onChange={(event) => setLoginFilter(String(event.target.value ?? 'all') as GameLoginFilter)}
            >
              <Radio value="all">全部 ({allGames.length})</Radio>
              <Radio value="anonymous">支持匿名 ({anonymousCount})</Radio>
              <Radio value="account">需账号登录 ({accountRequiredCount})</Radio>
            </RadioGroup>
          ) : null}
        </div>
        <div className={styles.searchBox}>
          <Input
            prefix={<IconSearch />}
            value={search}
            showClear
            disabled={!canDeploy}
            placeholder="搜索游戏名或 AppID"
            aria-label="搜索可部署的 Steam 游戏"
            onChange={setSearch}
          />
        </div>
      </div>

      {catalogPhase === 'loading' && catalog === undefined ? (
        <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={5} />} loading />
        </div>
      ) : null}

      {catalog !== undefined && !canDeploy ? (
        <Empty
          title="节点环境当前未就绪，暂不显示游戏清单"
          description="请返回上一步查看具体阻塞原因、完成环境探测或镜像准备后再继续。"
        >
          <Button type="primary" theme="solid" onClick={() => onJumpStep(1)}>
            返回环境检测
          </Button>
        </Empty>
      ) : null}

      {canDeploy && allGames.length === 0 ? (
        <Empty
          title="清单没有适配该平台的游戏"
          description="环境检测已就绪，但内置清单中没有适配当前平台的可部署条目。"
        />
      ) : null}

      {canDeploy && allGames.length > 0 && visibleGames.length === 0 ? (
        <Empty
          title="没有匹配的游戏"
          description={
            search.trim() !== ''
              ? `没有名称或 AppID 包含「${search.trim()}」的条目；可清空搜索或切换筛选条件。`
              : '当前登录方式筛选下没有游戏；可切换为「全部」查看。'
          }
        >
          <Button
            onClick={() => {
              setSearch('');
              setLoginFilter('all');
            }}
          >
            重置筛选
          </Button>
        </Empty>
      ) : null}

      {canDeploy && visibleGames.length > 0 ? (
        <ul className={styles.gameGrid}>
          {visibleGames.map((game) => {
            const coverFailed = coverErrors[game.marketGameId] === true;
            const defaultCommand = launchDefaultCommandOf(game);
            const commandFallback =
              game.usesCommandLineFallback === true && defaultCommand !== '';
            const needsAccountReminder = loginMode === 'anonymous' && !game.anonymous;
            return (
              <li key={game.marketGameId} className={styles.gameCard}>
                <div className={styles.coverWrap}>
                  {coverFailed || (game.imageUrl ?? '').trim() === '' ? (
                    <span className={styles.coverFallback} aria-hidden="true">
                      <IconImage />
                    </span>
                  ) : (
                    <img
                      className={styles.cover}
                      src={game.imageUrl}
                      alt={`${game.name} 封面`}
                      loading="lazy"
                      decoding="async"
                      onError={() =>
                        setCoverErrors((previous) => ({ ...previous, [game.marketGameId]: true }))
                      }
                    />
                  )}
                  <span className={styles.coverScrim} aria-hidden="true" />
                  <span className={styles.coverMode}>{gameModeText(game.mode)}</span>
                  <span
                    className={`${styles.coverLoginBadge} ${game.anonymous ? styles.coverLoginAnon : styles.coverLoginAccount}`}
                  >
                    {game.anonymous ? '支持匿名' : '需账号登录'}
                  </span>
                </div>

                <div className={styles.gameBody}>
                  <div className={styles.gameTitleRow}>
                    <h3 className={styles.gameTitle}>{game.name}</h3>
                    <span className={`${styles.appIdPill} ${pageStyles.mono}`}>#{game.appId}</span>
                  </div>

                  <dl className={styles.gameSpecList}>
                    <div className={styles.gameSpecRow}>
                      <dt>端口</dt>
                      <dd>{gamePortsText(game.ports)}</dd>
                    </div>
                    <div className={styles.gameSpecRow}>
                      <dt>平台</dt>
                      <dd>{gamePlatformsText(game.platforms)}</dd>
                    </div>
                    <div className={styles.gameSpecRow}>
                      <dt>目录名</dt>
                      <dd className={pageStyles.mono}>{sanitizeDirectoryName(game.marketGameId)}</dd>
                    </div>
                    <div className={styles.gameSpecRow}>
                      <dt>启动</dt>
                      <dd>
                        <span
                          className={
                            commandFallback
                              ? styles.commandPreview
                              : `${styles.commandPreview} ${pageStyles.mono}`
                          }
                          title={
                            commandFallback
                              ? '命令行回退，完整命令可在部署弹窗中查看'
                              : defaultCommand === ''
                                ? undefined
                                : defaultCommand
                          }
                        >
                          {commandFallback ? '默认进入命令行' : launchCommandPreview(defaultCommand)}
                        </span>
                      </dd>
                    </div>
                  </dl>

                  {(game.hint ?? '').trim() === '' ? null : (
                    <p className={styles.gameHint}>{game.hint}</p>
                  )}

                  {needsAccountReminder ? (
                    <p className={styles.gameAccountNotice}>
                      {gameLoginText(game)}；部署时建议改选已绑定 Steam 账号。
                    </p>
                  ) : null}

                  <div className={styles.gameFoot}>
                    <div className={pageStyles.actions}>
                      {(game.storeUrl ?? '').trim() === '' ? null : (
                        <Tooltip content="在 Steam 商店打开" trigger="hover">
                          <Button
                            size="small"
                            theme="borderless"
                            icon={<IconExternalOpen />}
                            aria-label={`打开 ${game.name} 的商店页面`}
                            onClick={() => window.open(game.storeUrl, '_blank', 'noopener,noreferrer')}
                          >
                            商店
                          </Button>
                        </Tooltip>
                      )}
                      {(game.docsUrl ?? '').trim() === '' ? null : (
                        <Tooltip content="打开该游戏的部署文档" trigger="hover">
                          <Button
                            size="small"
                            theme="borderless"
                            icon={<IconExternalOpen />}
                            aria-label={`打开 ${game.name} 的文档`}
                            onClick={() => window.open(game.docsUrl, '_blank', 'noopener,noreferrer')}
                          >
                            文档
                          </Button>
                        </Tooltip>
                      )}
                    </div>
                    <Button
                      type="primary"
                      theme="solid"
                      size="small"
                      onClick={() => setDeployGame(game)}
                    >
                      立即部署
                    </Button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}

      <div className={styles.stepFooter}>
        <Button icon={<IconArrowLeft />} onClick={() => onJumpStep(2)}>
          {backLabel ?? '上一步：切换 Steam 账户'}
        </Button>
        <span className={styles.stepFooterHint}>
          首次部署完成后实例保持停止，需手动启动；启动命令会预填节点预设或命令行回退，可在部署弹窗中确认或改写。
        </span>
      </div>

      {deployGame === null || catalog === undefined ? null : (
        <DeployGameDialog
          key={`${node.id}:${deployGame.marketGameId}`}
          visible
          node={node}
          catalog={catalog}
          game={deployGame}
          runtime={runtime}
          accounts={accounts}
          options={options}
          suggestion={directorySuggestion}
          pickerStart={pickerStart}
          initialLoginMode={loginMode}
          initialAccountId={selectedAccountId}
          onCatalogChanged={onReloadCatalog}
          onClose={() => setDeployGame(null)}
          onSubmitted={(operation, context) => {
            setDeployGame(null);
            onDeploySubmitted(operation, context);
          }}
        />
      )}
    </section>
  );
}
