import { useCallback, useEffect, useRef, useState } from 'react';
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
  IconCopy,
  IconExternalOpen,
  IconImage,
  IconRefresh,
  IconSearch,
} from '@douyinfe/semi-icons';
import { InlineNotice } from '../../components/InlineNotice';
import { ApiError } from '../../api/http';
import { useApiResource } from '../../hooks/useApiResource';
import type { NodeRecord } from '../../api/nodes';
import {
  gameDeploymentsApi,
  type GameDeploymentType,
  type SteamDeploymentCatalog,
  type SteamMarketGame,
  type SteamOperation,
} from '../../api/gameDeployments';
import { steamAuthApi } from '../../api/steamAuth';
import { instancesApi } from '../../api/instances';
import { copyWithNotice } from '../../lib/clipboard';
import { messageOf } from '../../lib/format';
import { validateBasePath } from '../instances/model';
import type { PanelRoute } from '../../routes';
import { SteamAccountsPanel } from './SteamAccountsPanel';
import { DeployGameDialog } from './DeployGameDialog';
import {
  basePathText,
  catalogBlockerViews,
  catalogPlatformText,
  createRequestId,
  filterMarketGames,
  gameLoginText,
  gameModeText,
  gamePlatformsText,
  gamePortsText,
  isUncertainSubmitStatus,
  launchCommandPreview,
  launchPresetOf,
  pullCommandOf,
  sanitizeDirectoryName,
  suggestGameDirectory,
} from './model';
import pageStyles from '../page.module.css';
import styles from './deployments.module.css';

interface NodeWorkspaceProps {
  node: NodeRecord;
  types: GameDeploymentType[];
  typesLoading?: boolean;
  /** 探测成功后由页面递增，触发该节点重新预检 */
  catalogReloadSignal: number;
  onNavigate: (route: PanelRoute) => void;
  onNotice: (tone: 'success' | 'warning' | 'danger' | 'info', text: string) => void;
  onProbeSubmitted: (operation: SteamOperation) => void;
  onDeploySubmitted: (
    operation: SteamOperation,
    context: { gameName: string; nodeName: string },
  ) => void;
}

/**
 * 选定节点后的部署工作区：预检、目录起点、部署类型、节点账号与游戏清单。
 * 组件以节点 ID 作为 key 挂载，切换节点即重建：旧节点的目录草稿、账号与清单不会带到新节点；
 * 已提交操作由父页面按原编号跟踪，不受这里重建影响。
 */
export function NodeWorkspace({
  node,
  types,
  typesLoading = false,
  catalogReloadSignal,
  onNavigate,
  onNotice,
  onProbeSubmitted,
  onDeploySubmitted,
}: NodeWorkspaceProps) {
  const loadCatalog = useCallback(() => gameDeploymentsApi.catalog(node.id), [node.id]);
  const catalogResource = useApiResource(loadCatalog, node.id);
  const loadOptions = useCallback(() => instancesApi.options(node.id), [node.id]);
  const optionsResource = useApiResource(loadOptions, node.id);
  const loadAccounts = useCallback(() => steamAuthApi.list(node.id), [node.id]);
  const accountsResource = useApiResource(loadAccounts, node.id);

  const catalog: SteamDeploymentCatalog | undefined =
    catalogResource.dataKey === node.id ? catalogResource.data : undefined;
  const options = optionsResource.dataKey === node.id ? optionsResource.data : undefined;
  const accounts = accountsResource.dataKey === node.id ? accountsResource.data : undefined;

  const [typeId, setTypeId] = useState('steam');
  const [search, setSearch] = useState('');
  const [basePathDraft, setBasePathDraft] = useState('');
  const [savingBasePath, setSavingBasePath] = useState(false);
  const [basePathError, setBasePathError] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);
  const [deployGame, setDeployGame] = useState<SteamMarketGame | null>(null);
  const [coverErrors, setCoverErrors] = useState<Record<string, boolean>>({});
  const pullRef = useRef<HTMLPreElement | null>(null);
  const lastSignalRef = useRef(catalogReloadSignal);
  const basePathAppliedRef = useRef('');

  const windows =
    /^win/i.test((node.os ?? '').trim()) ||
    (catalog?.platform ?? '').trim().toLowerCase() === 'windows';

  useEffect(() => {
    if (types.length === 0) {
      return;
    }
    if (!types.some((item) => item.id === typeId)) {
      setTypeId(types[0].id);
    }
  }, [types, typeId]);

  // 目录起点来自该节点共享的实例设置；只在首次读到或节点数据更新时覆盖输入
  useEffect(() => {
    if (catalog === undefined) {
      return;
    }
    const key = `${node.id}:${catalog.basePath}`;
    if (basePathAppliedRef.current === key) {
      return;
    }
    basePathAppliedRef.current = key;
    setBasePathDraft(catalog.basePath);
  }, [catalog, node.id]);

  useEffect(() => {
    if (catalogReloadSignal === lastSignalRef.current) {
      return;
    }
    lastSignalRef.current = catalogReloadSignal;
    catalogResource.reload();
    optionsResource.reload();
  }, [catalogReloadSignal, catalogResource.reload, optionsResource.reload]);

  const blockers = catalogBlockerViews(catalog?.blockers);
  const platformText = catalogPlatformText(catalog);
  const ready = catalog?.ready === true;
  const steamSupported = types.some((item) => item.id === 'steam');
  const canDeploy = steamSupported && typeId === 'steam' && ready && !typesLoading;
  const pullCommand = pullCommandOf(catalog);
  const games = filterMarketGames(catalog?.games, search);

  const saveBasePath = async () => {
    if (savingBasePath) {
      return;
    }
    const invalid = validateBasePath(basePathDraft);
    if (invalid !== undefined) {
      setBasePathError(invalid);
      return;
    }
    setSavingBasePath(true);
    setBasePathError(null);
    try {
      const saved = await instancesApi.saveBasePath(node.id, basePathDraft.trim());
      setBasePathDraft(saved.basePath);
      onNotice(
        'success',
        saved.suggestedPath.trim() === ''
          ? '已保存该节点的实例目录起点。'
          : `已保存该节点的实例目录起点；新的建议目录为 ${saved.suggestedPath}。`,
      );
      catalogResource.reload();
      optionsResource.reload();
    } catch (error: unknown) {
      setBasePathError(`保存目录起点失败：${messageOf(error)}`);
    } finally {
      setSavingBasePath(false);
    }
  };

  const probe = async () => {
    if (probing) {
      return;
    }
    setProbing(true);
    try {
      const accepted = await gameDeploymentsApi.probeSteam({
        requestId: createRequestId(),
        nodeId: node.id,
      });
      onProbeSubmitted(accepted);
    } catch (error: unknown) {
      if (error instanceof ApiError && isUncertainSubmitStatus(error.status)) {
        onNotice(
          'danger',
          `环境探测回执未确认：${messageOf(error)}。请在「已提交操作」或「异步任务」核对；不要连续重发。`,
        );
      } else {
        onNotice('danger', `提交环境探测失败：${messageOf(error)}`);
      }
    } finally {
      setProbing(false);
    }
  };

  const copyPullCommand = async () => {
    const message = await copyWithNotice(pullCommand, '镜像拉取命令', pullRef.current);
    onNotice(message.startsWith('已复制') ? 'success' : 'warning', message);
  };

  const suggestedDirectory =
    (options?.suggestedPath ?? '').trim() !== ''
      ? (options?.suggestedPath ?? '')
      : deployGame === null
        ? ''
        : suggestGameDirectory(catalog?.basePath ?? '', deployGame.marketGameId, node.os);
  const pickerStart = (options?.fileRoot ?? '').trim() !== '' ? (options?.fileRoot ?? '') : (catalog?.basePath ?? '');

  return (
    <>
      <section className={pageStyles.surfaceCard} aria-label="节点环境与目录">
        <div className={pageStyles.surfaceHead}>
          <h2 className={pageStyles.surfaceTitle}>环境与目录</h2>
          <div className={pageStyles.actions}>
            <Tag size="small" type="ghost" color="grey">
              {node.name}
            </Tag>
            <Tag size="small" type="light" color={ready ? 'green' : 'amber'}>
              {catalog === undefined ? '读取中' : ready ? '环境已就绪' : '环境未就绪'}
            </Tag>
            <Button
              icon={<IconRefresh />}
              loading={catalogResource.phase === 'loading'}
              onClick={() => {
                catalogResource.reload();
                optionsResource.reload();
                accountsResource.reload();
              }}
            >
              重新校验
            </Button>
          </div>
        </div>

        {catalogResource.error === undefined ? null : (
          <InlineNotice
            type="danger"
            title="读取该节点预检失败"
            description={`${catalogResource.error}${catalog === undefined ? '；未就绪时不展示可部署游戏。' : '；当前显示上一次成功读取的结果。'} 可重试。`}
          />
        )}

        {catalog === undefined && catalogResource.error === undefined ? (
          <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
            <Skeleton active placeholder={<Skeleton.Paragraph rows={4} />} loading />
          </div>
        ) : null}

        <dl className={styles.factGrid}>
          <div>
            <dt>平台 / 架构</dt>
            <dd className={pageStyles.mono}>{platformText}</dd>
          </div>
          <div>
            <dt>部署类型</dt>
            <dd>{typesLoading ? '读取中' : steamSupported ? 'Steam' : '未启用 Steam 部署类型'}</dd>
          </div>
          <div>
            <dt>{windows ? '目录起点（与实例创建共用）' : '节点授权根（跟随脚本授权）'}</dt>
            <dd className={`${pageStyles.mono} ${pageStyles.wrapAny}`}>
              {catalog === undefined
                ? '未读取'
                : windows
                  ? basePathText(catalog)
                  : catalog.basePath.trim() === ''
                    ? '未核实到授权根'
                    : catalog.basePath}
            </dd>
          </div>
          {windows ? (
            <div>
              <dt>SteamCMD 安装目录</dt>
              <dd className={`${pageStyles.mono} ${pageStyles.wrapAny}`}>
                {(node.steamcmdDirectory ?? '').trim() === ''
                  ? '未配置（前往节点管理填写）'
                  : node.steamcmdDirectory}
              </dd>
            </div>
          ) : null}
        </dl>

        {blockers.length > 0 ? (
          <InlineNotice
            type="warning"
            title="该节点还不能部署 Steam 游戏"
            description={
              <div className={styles.blockerList}>
                {blockers.map((blocker) => (
                  <p key={`${blocker.code}:${blocker.text}`}>
                    <span className={pageStyles.mono}>{blocker.code === '' ? '未给出代码' : blocker.code}</span>
                    {' · '}
                    {blocker.text}
                  </p>
                ))}
              </div>
            }
          />
        ) : null}

        {catalog !== undefined && !ready && blockers.length === 0 ? (
          <InlineNotice type="warning" description="节点预检未通过，但没有返回具体阻塞原因；不展示可部署游戏。" />
        ) : null}

        <div className={styles.toolRow}>
          <Button onClick={() => onNavigate('nodes')}>前往节点管理</Button>
          {catalog?.probeRequired === true ? (
            <Button loading={probing} onClick={() => void probe()}>
              开始环境探测
            </Button>
          ) : null}
          {options === undefined ? null : (
            <span className={pageStyles.fieldDesc}>
              当前建议目录：<span className={pageStyles.mono}>{options.suggestedPath.trim() === '' ? '未生成' : options.suggestedPath}</span>
            </span>
          )}
        </div>

        {catalog?.probeRequired === true ? (
          <p className={pageStyles.fieldDesc}>
            该节点需要先做一次持久环境探测（Windows SteamCMD 首次执行可能联网）。探测是异步任务，完成前不展示可部署游戏。
          </p>
        ) : null}

        {pullCommand === '' ? null : (
          <div className={styles.commandBlock}>
            <span className={styles.commandLabel}>
              本地缺少该镜像。请在节点本机手动执行（面板不会调用 pull，也不自动替你拉取）：
            </span>
            <pre ref={pullRef} className={styles.commandText}>
              {pullCommand}
            </pre>
            <div className={pageStyles.actions}>
              <Button icon={<IconCopy />} onClick={() => void copyPullCommand()}>
                复制命令
              </Button>
              <Button onClick={() => onNavigate('nodes')}>查看节点插件状态</Button>
            </div>
          </div>
        )}

        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor={windows ? 'deploy-base-path' : undefined}>
            {windows ? '节点实例目录起点' : '节点授权根'}
          </label>
          {windows ? (
            <>
              <div className={styles.directoryRow}>
                <Input
                  id="deploy-base-path"
                  value={basePathDraft}
                  disabled={savingBasePath || catalog === undefined}
                  autoComplete="off"
                  spellCheck={false}
                  className={pageStyles.mono}
                  placeholder="D:\\GSM"
                  onChange={setBasePathDraft}
                  onEnterPress={() => void saveBasePath()}
                />
                <Button loading={savingBasePath} disabled={catalog === undefined} onClick={() => void saveBasePath()}>
                  保存起点
                </Button>
              </div>
              <p className={pageStyles.fieldDesc}>
                与实例创建页读取和保存同一份节点设置；这里只改建议起点，不限制自定义绝对路径，也不改变已有实例。
              </p>
              {basePathError === null ? null : <InlineNotice type="danger" description={basePathError} />}
            </>
          ) : (
            <>
              <p className={`${pageStyles.mono} ${pageStyles.wrapAny}`}>
                {catalog === undefined
                  ? '未读取'
                  : catalog.basePath.trim() === ''
                    ? '未核实到授权根'
                    : catalog.basePath}
              </p>
              <p className={pageStyles.fieldDesc}>
                跟随节点脚本授权根，不能在这里修改；授权根变化后重新校验或重新选择节点即可跟随。
                每次部署仍可手填其他合法绝对路径，不改变已有实例和在途任务。
              </p>
            </>
          )}
        </div>
      </section>

      <section className={pageStyles.surfaceCard} aria-label="部署类型">
        <div className={pageStyles.surfaceHead}>
          <h2 className={pageStyles.surfaceTitle}>部署类型</h2>
          <span className={pageStyles.fieldDesc}>只列出面板已实现且该节点实际支持的类型。</span>
        </div>
        {typesLoading ? (
          <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
            <Skeleton active placeholder={<Skeleton.Paragraph rows={1} />} loading />
          </div>
        ) : types.length === 0 ? (
          <InlineNotice
            type="warning"
            description="面板没有返回已实现的部署类型。首期仅支持 Steam；在类型可用前不能提交部署。"
          />
        ) : types.length === 1 ? (
          <div className={pageStyles.actions}>
            <Tag size="small" type="light" color="blue">
              {types[0].label}
            </Tag>
            <span className={pageStyles.fieldDesc}>首期只实现 Steam；选择游戏后会按该节点平台确定运行方式。</span>
          </div>
        ) : (
          <RadioGroup
            type="button"
            value={typeId}
            aria-label="选择部署类型"
            onChange={(event) => setTypeId(String(event.target.value ?? ''))}
          >
            {types.map((type) => (
              <Radio key={type.id} value={type.id}>
                {type.label}
              </Radio>
            ))}
          </RadioGroup>
        )}
      </section>

      <SteamAccountsPanel
        nodeId={node.id}
        nodeName={node.name}
        accounts={accounts}
        phase={accountsResource.phase}
        error={accountsResource.error}
        onReload={accountsResource.reload}
        onChanged={accountsResource.reload}
        onNotice={onNotice}
      />

      <section className={pageStyles.surfaceCard} aria-label="可部署游戏">
        <div className={pageStyles.surfaceHead}>
          <h2 className={pageStyles.surfaceTitle}>可部署游戏</h2>
          <div className={pageStyles.actions}>
            <span className={pageStyles.fieldDesc}>
              {canDeploy
                ? ready
                  ? `该节点可部署 ${filterMarketGames(catalog?.games, '').length} 款 Steam 游戏`
                  : '环境未就绪'
                : '当前不可部署'}
            </span>
            <div className={styles.searchBox}>
              <Input
                prefix={<IconSearch />}
                value={search}
                showClear
                placeholder="搜索游戏名或 AppID"
                aria-label="搜索可部署的 Steam 游戏"
                onChange={setSearch}
              />
            </div>
          </div>
        </div>

        {catalogResource.phase === 'loading' && catalog === undefined ? (
          <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
            <Skeleton active placeholder={<Skeleton.Paragraph rows={5} />} loading />
          </div>
        ) : null}

        {catalog !== undefined && !canDeploy ? (
          <Empty
            title={
              typesLoading
                ? '正在读取部署类型'
                : steamSupported
                  ? '环境未就绪，暂不显示游戏清单'
                  : '面板未启用 Steam 部署类型'
            }
            description={
              typesLoading
                ? '读取完成后按该节点实际环境展示可部署条目。'
                : steamSupported
                  ? '先按上方阻塞原因处理节点平台、镜像、SteamCMD 或连接状态，再重新校验。'
                  : '部署类型由面板后端决定；启用 Steam 部署能力后再进入本页。'
            }
          />
        ) : null}

        {canDeploy && (catalog?.games ?? []).length === 0 ? (
          <Empty title="清单没有适配该平台的游戏" description="预检通过但可部署清单为空；请核对节点平台与内置清单。" />
        ) : null}

        {canDeploy && (catalog?.games ?? []).length > 0 && games.length === 0 ? (
          <Empty title="没有匹配的游戏" description={`没有名称或 AppID 包含「${search.trim()}」的条目；清空搜索可查看全部。`} />
        ) : null}

        {canDeploy && games.length > 0 ? (
          <ul className={styles.gameGrid}>
            {games.map((game) => {
              const coverFailed = coverErrors[game.marketGameId] === true;
              const presetCommand = launchPresetOf(game);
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
                    <span className={styles.coverMode}>{gameModeText(game.mode)}</span>
                  </div>
                  <div className={styles.gameBody}>
                    <div className={styles.gameTitleRow}>
                      <h3 className={styles.gameTitle}>{game.name}</h3>
                      <Tag size="small" type="ghost" color={game.anonymous ? 'green' : 'amber'}>
                        {gameLoginText(game)}
                      </Tag>
                    </div>
                    <p className={styles.gameMeta}>
                      AppID <span className={pageStyles.mono}>{game.appId}</span>
                      {' · '}端口 {gamePortsText(game.ports)}
                    </p>
                    <p className={styles.gameMeta}>
                      平台 {gamePlatformsText(game.platforms)}
                      {' · '}部署目录 <span className={pageStyles.mono}>…/{sanitizeDirectoryName(game.marketGameId)}</span>
                    </p>
                    <p className={styles.gameMeta}>
                      启动命令{' '}
                      <span
                        className={`${styles.commandPreview} ${pageStyles.mono}`}
                        title={presetCommand === '' ? undefined : presetCommand}
                      >
                        {launchCommandPreview(presetCommand)}
                      </span>
                    </p>
                    {(game.hint ?? '').trim() === '' ? null : (
                      <p className={styles.gameHint}>{game.hint}</p>
                    )}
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
                      <Button type="primary" theme="solid" size="small" onClick={() => setDeployGame(game)}>
                        部署
                      </Button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : null}

        {ready && catalog !== undefined ? (
          <p className={pageStyles.fieldDesc}>
            可部署列表来自面板内置清单，只显示当前平台可部署的条目；首次部署完成后实例保持停止，不会自动启动。
            清单缺少可信启动命令的条目显示「未提供，部署时填写」，需在部署弹窗确认命令后才能提交；游戏预设只影响之后新建的实例。
          </p>
        ) : null}
      </section>

      {deployGame === null || catalog === undefined ? null : (
        <DeployGameDialog
          key={`${node.id}:${deployGame.marketGameId}`}
          visible
          node={node}
          catalog={catalog}
          game={deployGame}
          accounts={accounts}
          suggestedDirectory={suggestedDirectory}
          pickerStart={pickerStart}
          onClose={() => setDeployGame(null)}
          onSubmitted={(operation, context) => {
            setDeployGame(null);
            onDeploySubmitted(operation, context);
          }}
        />
      )}
    </>
  );
}
