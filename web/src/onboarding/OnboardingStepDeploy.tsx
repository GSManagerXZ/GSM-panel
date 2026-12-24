import { useEffect, useMemo, useState } from 'react';
import {
  Button,
  Empty,
  Input,
  Radio,
  RadioGroup,
  Skeleton,
  Tag,
} from '@douyinfe/semi-ui';
import {
  IconArrowRight,
  IconRefresh,
  IconSearch,
  IconTickCircle,
} from '@douyinfe/semi-icons';
import {
  gameDeploymentsApi,
  type MinecraftCore,
  type MinecraftEnvironment,
  type SteamDeploymentCatalog,
  type SteamMarketGame,
  type SteamOperation,
} from '../api/gameDeployments';
import { instancesApi, type InstanceNodeOptions } from '../api/instances';
import type { NodeRecord } from '../api/nodes';
import { steamAuthApi, type SteamAccounts } from '../api/steamAuth';
import { InlineNotice } from '../components/InlineNotice';
import { messageOf } from '../lib/format';
import { DeployGameDialog } from '../pages/deployments/DeployGameDialog';
import { MinecraftCoreIcon, MinecraftJavaTypeIcon } from '../pages/deployments/MinecraftCoreIcons';
import { SteamLogo } from '../pages/deployments/SteamLogo';
import {
  MINECRAFT_CORES,
  minecraftRuntimeSummary,
} from '../pages/deployments/minecraftModel';
import {
  deploymentDirectorySuggestion,
  filterMarketGamesByLogin,
  gameLoginText,
  gameModeText,
  gamePortsText,
  type GameLoginFilter,
} from '../pages/deployments/model';
import { directoryRootOf } from '../pages/instances/directoryModel';
import type { NodePluginCapabilityReport } from './model';
import type { DeployHandoffPreset, OnboardingSubmittedDeploy } from './OnboardingProvider';
import styles from './onboarding.module.css';

interface OnboardingStepDeployProps {
  node: NodeRecord;
  pluginReport: NodePluginCapabilityReport;
  isPreview: boolean;
  previewSteamCatalog?: SteamDeploymentCatalog;
  previewMinecraftEnv?: MinecraftEnvironment;
  onBackToEnvironment: () => void;
  onHandoffToDeployPage: (preset: DeployHandoffPreset) => void;
  onDeploySubmitted: (item: OnboardingSubmittedDeploy) => void;
}

const CORE_NEWCOMER_BADGE: Record<MinecraftCore, { badge: string; tip: string }> = {
  paper: { badge: '推荐新手', tip: '高性能优化分支，兼容主流插件，适合大多数多人联机生存服。' },
  vanilla: { badge: '官方原版', tip: 'Mojang 原汁原味服务端，适合纯粹原版体验。' },
  fabric: { badge: '轻量模组', tip: '启动快、更新及时，适合生电或轻量级模组服。' },
  forge: { badge: '大型模组', tip: '经典模组生态，适合安装大型整合包。' },
};

/**
 * 步骤 4：选择部署的游戏。
 * 严格按目标节点已就绪的游戏部署插件（steam.deployment / minecraft.deployment）展示可选游戏：
 * - Steam 支持直接搜索筛选并在向导内打开正式部署弹窗（或前往完整部署页绑定账号）；
 * - Minecraft Java 展示 4 类核心与环境就绪状态，点击后携带节点与类型直接前往游戏部署页配置启动。
 */
export function OnboardingStepDeploy({
  node,
  pluginReport,
  isPreview,
  previewSteamCatalog,
  previewMinecraftEnv,
  onBackToEnvironment,
  onHandoffToDeployPage,
  onDeploySubmitted,
}: OnboardingStepDeployProps) {
  const steamSupported = pluginReport.steam.ready;
  const mcSupported = pluginReport.minecraft.ready;

  const [engine, setEngine] = useState<'steam' | 'minecraft'>(() =>
    steamSupported ? 'steam' : 'minecraft',
  );

  useEffect(() => {
    if (engine === 'steam' && !steamSupported && mcSupported) {
      setEngine('minecraft');
    } else if (engine === 'minecraft' && !mcSupported && steamSupported) {
      setEngine('steam');
    }
  }, [engine, mcSupported, steamSupported]);

  // Steam 数据
  const [liveCatalog, setLiveCatalog] = useState<SteamDeploymentCatalog | undefined>(undefined);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | undefined>(undefined);
  const [options, setOptions] = useState<InstanceNodeOptions | undefined>(undefined);
  const [accounts, setAccounts] = useState<SteamAccounts | undefined>(undefined);
  const [steamTick, setSteamTick] = useState(0);

  // Minecraft 数据
  const [liveMcEnv, setLiveMcEnv] = useState<MinecraftEnvironment | undefined>(undefined);
  const [mcLoading, setMcLoading] = useState(false);
  const [mcError, setMcError] = useState<string | undefined>(undefined);
  const [mcTick, setMcTick] = useState(0);
  const [selectedCore, setSelectedCore] = useState<MinecraftCore>('paper');

  // Steam 筛选与内嵌部署弹窗
  const [search, setSearch] = useState('');
  const [loginFilter, setLoginFilter] = useState<GameLoginFilter>('all');
  const [deployGame, setDeployGame] = useState<SteamMarketGame | null>(null);
  const [previewNotice, setPreviewNotice] = useState<string | null>(null);

  useEffect(() => {
    if (isPreview || engine !== 'steam' || !steamSupported) {
      return;
    }
    let cancelled = false;
    setCatalogLoading(true);
    setCatalogError(undefined);
    Promise.all([
      gameDeploymentsApi.catalog(node.id),
      instancesApi.options(node.id).catch(() => undefined),
      steamAuthApi.list(node.id).catch(() => undefined),
    ])
      .then(([catalog, nodeOpts, steamAccounts]) => {
        if (cancelled) {
          return;
        }
        setLiveCatalog(catalog);
        setOptions(nodeOpts);
        setAccounts(steamAccounts);
        setCatalogLoading(false);
      })
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }
        setCatalogError(messageOf(error));
        setCatalogLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [engine, isPreview, node.id, steamSupported, steamTick]);

  useEffect(() => {
    if (isPreview || engine !== 'minecraft' || !mcSupported) {
      return;
    }
    let cancelled = false;
    setMcLoading(true);
    setMcError(undefined);
    gameDeploymentsApi
      .minecraftEnvironment(node.id)
      .then((data) => {
        if (!cancelled) {
          setLiveMcEnv(data);
          setMcLoading(false);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setMcError(messageOf(error));
          setMcLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [engine, isPreview, mcSupported, mcTick, node.id]);

  const catalog = isPreview ? previewSteamCatalog : liveCatalog;
  const mcEnv = isPreview ? previewMinecraftEnv : liveMcEnv;

  const filteredGames = useMemo(
    () => filterMarketGamesByLogin(catalog?.games ?? [], search, loginFilter),
    [catalog?.games, loginFilter, search],
  );

  const activeAccountId = accounts?.activeAccountId ?? accounts?.accounts[0]?.accountId ?? '';
  const hasSteamAccount = (accounts?.accounts ?? []).length > 0;
  const directoryRoot = directoryRootOf(options);
  const pickerStart = directoryRoot?.virtualRoot ?? catalog?.basePath ?? '';

  const handleSelectSteamGame = (game: SteamMarketGame) => {
    if (isPreview) {
      setPreviewNotice(
        `演示预览：已选择「${game.name}」（AppID ${game.appId}）；真实模式会打开正式部署确认窗。`,
      );
      return;
    }
    if (!game.anonymous && !hasSteamAccount) {
      onHandoffToDeployPage({ typeId: 'steam', nodeId: node.id });
      return;
    }
    setDeployGame(game);
  };

  const handleSteamSubmitted = (
    operation: SteamOperation,
    context: { gameName: string; nodeName: string },
  ) => {
    setDeployGame(null);
    onDeploySubmitted({
      operationId: operation.operationId,
      gameName: context.gameName,
      nodeName: context.nodeName,
      engine: 'steam',
    });
  };

  const mcRuntimeSummary = minecraftRuntimeSummary(mcEnv?.runtimes);

  return (
    <div className={styles.stepBody}>
      {steamSupported && mcSupported ? (
        <div className={styles.engineSwitcher} role="radiogroup" aria-label="选择游戏部署平台">
          <button
            type="button"
            role="radio"
            aria-checked={engine === 'steam'}
            className={`${styles.engineCard} ${engine === 'steam' ? styles.engineCardSelected : ''}`}
            onClick={() => {
              setEngine('steam');
              setPreviewNotice(null);
            }}
          >
            <span className={styles.engineIconBox} aria-hidden="true">
              <SteamLogo size={24} />
            </span>
            <div className={styles.engineCardBody}>
              <div className={styles.engineCardHead}>
                <span className={styles.engineCardTitle}>Steam 游戏部署</span>
                <Tag size="small" type="light" color="blue">
                  SteamCMD
                </Tag>
              </div>
              <p className={styles.engineCardDesc}>
                支持帕鲁、泰拉瑞亚、英灵神殿、CS2 等多款 Steam 游戏服务端。
              </p>
            </div>
          </button>

          <button
            type="button"
            role="radio"
            aria-checked={engine === 'minecraft'}
            className={`${styles.engineCard} ${engine === 'minecraft' ? styles.engineCardSelected : ''}`}
            onClick={() => {
              setEngine('minecraft');
              setPreviewNotice(null);
            }}
          >
            <span className={styles.engineIconBox} aria-hidden="true">
              <MinecraftJavaTypeIcon size={24} />
            </span>
            <div className={styles.engineCardBody}>
              <div className={styles.engineCardHead}>
                <span className={styles.engineCardTitle}>Minecraft Java 服务端</span>
                <Tag size="small" type="light" color="green">
                  原版 / Paper / Fabric / Forge
                </Tag>
              </div>
              <p className={styles.engineCardDesc}>
                自动选择核心、版本与已装 JDK / Java 容器镜像，一键生成开服实例。
              </p>
            </div>
          </button>
        </div>
      ) : null}

      {previewNotice === null ? null : (
        <InlineNotice type="info" title="演示预览提示" description={previewNotice} />
      )}

      {engine === 'steam' && steamSupported ? (
        <>
          {catalogError !== undefined ? (
            <InlineNotice
              type="danger"
              title="读取 Steam 可部署游戏清单失败"
              description={`${catalogError}。`}
            />
          ) : null}

          {catalogLoading && catalog === undefined ? (
            <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
          ) : catalog !== undefined && !catalog.ready ? (
            <section className={styles.stopPanel} aria-label="Steam 环境尚未就绪">
              <h4 className={styles.stopTitle}>Steam 运行环境尚未就绪，暂不能直接创建部署</h4>
              <ul className={styles.stopReasons}>
                {catalog.blockers.length > 0 ? (
                  catalog.blockers.map((item) => (
                    <li key={`${item.code}:${item.message}`}>{item.message || item.code}</li>
                  ))
                ) : (
                  <li>请先返回上一步完成 Docker 项目镜像或 Windows SteamCMD 环境准备。</li>
                )}
              </ul>
              <div className={styles.overviewActions}>
                <Button type="primary" theme="solid" onClick={onBackToEnvironment}>
                  返回上一步准备环境
                </Button>
                <Button
                  icon={<IconRefresh />}
                  onClick={() => setSteamTick((value) => value + 1)}
                >
                  重新检测
                </Button>
              </div>
            </section>
          ) : (
            <>
              <div className={styles.filterRow}>
                <div className={styles.searchWrap}>
                  <Input
                    prefix={<IconSearch />}
                    value={search}
                    showClear
                    placeholder="搜索游戏名称或 AppID（例如 帕鲁 / Terraria / 2394010）"
                    aria-label="搜索可部署的 Steam 游戏"
                    onChange={setSearch}
                  />
                </div>
                <RadioGroup
                  type="button"
                  buttonSize="small"
                  value={loginFilter}
                  aria-label="按 Steam 登录方式筛选"
                  onChange={(event) => setLoginFilter(event.target.value as GameLoginFilter)}
                >
                  <Radio value="all">全部（{(catalog?.games ?? []).length}）</Radio>
                  <Radio value="anonymous">匿名下载（新手推荐）</Radio>
                  <Radio value="account">需绑定账号</Radio>
                </RadioGroup>
                <Button
                  size="small"
                  theme="borderless"
                  icon={<IconArrowRight />}
                  iconPosition="right"
                  onClick={() => onHandoffToDeployPage({ typeId: 'steam', nodeId: node.id })}
                >
                  完整部署页
                </Button>
              </div>

              {filteredGames.length === 0 ? (
                <Empty
                  title="没有匹配的 Steam 游戏"
                  description="可清空关键词或切换登录方式筛选，也可前往「游戏部署」页更新清单。"
                />
              ) : (
                <div className={styles.gameGrid}>
                  {filteredGames.slice(0, 12).map((game) => (
                    <div key={game.marketGameId} className={styles.gameCard}>
                      <div className={styles.gameCardTop}>
                        <div className={styles.gameCardHead}>
                          <span className={styles.gameName}>{game.name}</span>
                          <Tag
                            size="small"
                            type="light"
                            color={game.anonymous ? 'green' : 'amber'}
                          >
                            {gameLoginText(game)}
                          </Tag>
                        </div>
                        <div className={styles.gameMetaRow}>
                          <span className={styles.mono}>AppID {game.appId}</span>
                          <span>·</span>
                          <span>{gameModeText(game.mode)}</span>
                          {game.ports.length > 0 ? (
                            <>
                              <span>·</span>
                              <span className={styles.mono}>{gamePortsText(game.ports)}</span>
                            </>
                          ) : null}
                        </div>
                        {game.hint ? <p className={styles.gameHint}>{game.hint}</p> : null}
                      </div>

                      <div className={styles.gameCardFoot}>
                        <span className={styles.pluginId}>
                          {game.anonymous
                            ? '无需登录 Steam 即可下载'
                            : hasSteamAccount
                              ? '将使用已绑定的 Steam 账号'
                              : '需前往完整页绑定 Steam 账号'}
                        </span>
                        <Button
                          size="small"
                          type="primary"
                          theme={game.anonymous ? 'solid' : 'light'}
                          onClick={() => handleSelectSteamGame(game)}
                        >
                          {game.anonymous || hasSteamAccount ? '选择并部署' : '去绑定并部署'}
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {filteredGames.length > 12 ? (
                <div className={styles.footerHint}>
                  当前仅展示前 12 款匹配游戏（共 {filteredGames.length} 款），输入关键词可精确查找，或点击右上角「完整部署页」浏览全部清单。
                </div>
              ) : null}
            </>
          )}
        </>
      ) : null}

      {engine === 'minecraft' && mcSupported ? (
        <>
          {mcError !== undefined ? (
            <InlineNotice
              type="danger"
              title="读取 Minecraft 部署环境失败"
              description={`${mcError}。`}
            />
          ) : null}

          {mcLoading && mcEnv === undefined ? (
            <Skeleton active placeholder={<Skeleton.Paragraph rows={5} />} loading />
          ) : (
            <>
              {mcEnv !== undefined && !mcEnv.ready ? (
                <section className={styles.stopPanel} aria-label="Minecraft 运行环境尚未就绪">
                  <h4 className={styles.stopTitle}>当前节点还没有可用的 Java 运行环境</h4>
                  <ul className={styles.stopReasons}>
                    {mcEnv.blockers.length > 0 ? (
                      mcEnv.blockers.map((blocker) => (
                        <li key={`${blocker.code}:${blocker.message}`}>
                          {blocker.message || blocker.code}
                        </li>
                      ))
                    ) : (
                      <li>请先返回上一步准备可用的 JDK（在线安装或镜像内置）或 Linux Docker Java 项目镜像。</li>
                    )}
                  </ul>
                  <div className={styles.overviewActions}>
                    <Button type="primary" theme="solid" onClick={onBackToEnvironment}>
                      返回上一步准备 Java / 镜像
                    </Button>
                    <Button
                      icon={<IconRefresh />}
                      onClick={() => setMcTick((value) => value + 1)}
                    >
                      重新检测
                    </Button>
                  </div>
                </section>
              ) : mcEnv !== undefined ? (
                <InlineNotice
                  type="success"
                  title="Minecraft 运行环境已就绪"
                  description={`运行环境已就绪：${mcRuntimeSummary.text}。选择下方核心，前往配置版本、内存与端口并开始安装。`}
                />
              ) : null}

              <div className={styles.sectionLabel}>选择你想搭建的 Minecraft Java 服务端类型：</div>
              <div className={styles.coreGrid} role="radiogroup" aria-label="Minecraft 服务端核心">
                {MINECRAFT_CORES.map((core) => {
                  const selected = selectedCore === core.id;
                  const meta = CORE_NEWCOMER_BADGE[core.id];
                  return (
                    <button
                      key={core.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`${styles.coreCard} ${selected ? styles.coreCardSelected : ''}`}
                      onClick={() => setSelectedCore(core.id)}
                    >
                      <div className={styles.gameCardHead}>
                        <span className={styles.coreTitleRow}>
                          <span className={styles.coreIcon} aria-hidden="true">
                            <MinecraftCoreIcon core={core.id} size={22} />
                          </span>
                          <span className={styles.gameName}>{core.label}</span>
                        </span>
                        <Tag
                          size="small"
                          type="light"
                          color={selected ? 'blue' : 'grey'}
                          prefixIcon={
                            selected ? <IconTickCircle size="extra-small" aria-hidden="true" /> : undefined
                          }
                        >
                          {meta.badge}
                        </Tag>
                      </div>
                      <p className={styles.gameHint}>{meta.tip}</p>
                    </button>
                  );
                })}
              </div>

              <div className={styles.overviewActions}>
                <Button
                  type="primary"
                  theme="solid"
                  icon={<IconArrowRight />}
                  iconPosition="right"
                  disabled={mcEnv !== undefined && !mcEnv.ready}
                  onClick={() => {
                    if (isPreview) {
                      setPreviewNotice(
                        `演示预览：已选择 Minecraft（${selectedCore}）；真实模式将跳转到「游戏部署」页并选中节点「${node.name}」。`,
                      );
                      return;
                    }
                    onHandoffToDeployPage({ typeId: 'minecraft', nodeId: node.id });
                  }}
                >
                  前往配置并部署 Minecraft
                </Button>
                {mcEnv !== undefined && !mcEnv.ready ? (
                  <Button onClick={onBackToEnvironment}>先回去安装运行环境</Button>
                ) : null}
              </div>
            </>
          )}
        </>
      ) : null}

      {deployGame !== null && catalog !== undefined ? (
        <DeployGameDialog
          visible
          zIndex={1040}
          node={node}
          catalog={catalog}
          game={deployGame}
          accounts={accounts}
          options={options}
          suggestion={deploymentDirectorySuggestion(options, catalog, deployGame, node.os)}
          pickerStart={pickerStart}
          initialLoginMode={deployGame.anonymous ? 'anonymous' : 'account'}
          initialAccountId={deployGame.anonymous ? '' : activeAccountId}
          onCatalogChanged={() => setSteamTick((value) => value + 1)}
          onClose={() => setDeployGame(null)}
          onSubmitted={handleSteamSubmitted}
        />
      ) : null}
    </div>
  );
}
