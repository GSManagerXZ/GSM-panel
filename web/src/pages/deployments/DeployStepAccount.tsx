import { Button, Tag } from '@douyinfe/semi-ui';
import {
  IconArrowLeft,
  IconArrowRight,
  IconGlobe,
  IconKey,
  IconServer,
  IconTickCircle,
} from '@douyinfe/semi-icons';
import type { NodeRecord } from '../../api/nodes';
import type { SteamDeploymentCatalog, SteamLoginMode } from '../../api/gameDeployments';
import type { SteamAccounts } from '../../api/steamAuth';
import type { NodeResourcePhase } from './useNodeDeployData';
import { SteamAccountsPanel } from './SteamAccountsPanel';
import { SteamLogo } from './SteamLogo';
import { catalogPlatformText } from './model';
import pageStyles from '../page.module.css';
import styles from './deployments.module.css';

export interface DeployStepAccountProps {
  node: NodeRecord;
  catalog: SteamDeploymentCatalog;
  /** 生效的 Linux 原生模式（节点返回或本次确认）；用于认证提交与模式提示 */
  runtime?: 'native';
  accounts?: SteamAccounts;
  accountsPhase: NodeResourcePhase;
  accountsError?: string;
  loginMode: SteamLoginMode;
  selectedAccountId: string;
  canNext: boolean;
  onSelectLoginMode: (mode: SteamLoginMode) => void;
  onSelectAccount: (accountId: string) => void;
  onReloadAccounts: () => void;
  onNotice: (tone: 'success' | 'warning' | 'danger', text: string) => void;
  onBack: () => void;
  onNext: () => void;
  /** 单节点时可见步骤更少，由页面换算步骤序号与返回目标 */
  stepText?: string;
  backLabel?: string;
}

/**
 * 引导第三步：选择 Steam 账户模式（匿名登录 / 绑定 Steam 账号）。
 * 选择绑定模式时可直接在当前节点选择、添加认证、切换默认或删除账号缓存。
 */
export function DeployStepAccount({
  node,
  catalog,
  runtime,
  accounts,
  accountsPhase,
  accountsError,
  loginMode,
  selectedAccountId,
  canNext,
  onSelectLoginMode,
  onSelectAccount,
  onReloadAccounts,
  onNotice,
  onBack,
  onNext,
  stepText,
  backLabel,
}: DeployStepAccountProps) {
  const accountList = accounts?.accounts ?? [];
  const selectedAccount = accountList.find((item) => item.accountId === selectedAccountId);

  return (
    <section className={`${pageStyles.surfaceCard} ${styles.stepStage}`} aria-labelledby="deploy-step-account-title">
      <div className={styles.contextStrip}>
        <span className={styles.contextBadge}>
          <SteamLogo size={14} />
          <span>Steam</span>
        </span>
        <span className={styles.contextDivider} aria-hidden="true">/</span>
        <span className={styles.contextBadge}>
          <IconServer size="small" aria-hidden="true" />
          <span>{node.name}</span>
          <span className={`${pageStyles.mono} ${styles.contextMeta}`}>{catalogPlatformText(catalog)}</span>
        </span>
        <Tag size="small" type="light" color={catalog.ready ? 'green' : 'amber'}>
          {catalog.ready ? '环境检测：就绪' : '环境检测：未就绪'}
        </Tag>
        {runtime === 'native' ? (
          <Tag size="small" type="light" color="blue">
            Linux 原生运行
          </Tag>
        ) : null}
      </div>

      <div className={styles.stepHeader}>
        <div className={styles.stepHeaderMain}>
          <h2 id="deploy-step-account-title" className={styles.stepTitle}>
            选择 Steam 账户
          </h2>
          <p className={styles.stepSubtitle}>
            选择本次部署使用的 Steam 登录方式。匿名适合绝大多数公开专用服务端；需要购买或订阅权限的游戏请选择该节点已绑定的 Steam 账号。
          </p>
          {runtime === 'native' ? (
            <p className={pageStyles.fieldDesc}>
              Linux 原生模式与 Docker 模式分别使用各自的认证缓存；已有节点账号如果尚未在当前模式认证，请在这里重新认证。
            </p>
          ) : null}
        </div>
        <Tag size="small" type="light" color="blue">
          {stepText ?? '第 3 步 / 共 4 步'}
        </Tag>
      </div>

      <div className={styles.accountModeGrid} role="radiogroup" aria-label="选择 Steam 账户方式">
        <button
          type="button"
          role="radio"
          aria-checked={loginMode === 'anonymous'}
          className={`${styles.choiceCard} ${styles.modeChoiceCard} ${loginMode === 'anonymous' ? styles.choiceCardSelected : ''}`}
          onClick={() => onSelectLoginMode('anonymous')}
        >
          <div className={`${styles.modeIconWrap} ${loginMode === 'anonymous' ? styles.modeIconWrapActive : ''}`}>
            <IconGlobe size="large" aria-hidden="true" />
          </div>
          <div className={styles.modeChoiceBody}>
            <div className={styles.choiceHead}>
              <span className={styles.choiceTitle}>匿名登录</span>
              <Tag size="small" type="light" color="green">
                默认推荐
              </Tag>
              {loginMode === 'anonymous' ? (
                <span className={styles.selectedPill}>
                  <IconTickCircle size="small" aria-hidden="true" />
                  <span>已选择</span>
                </span>
              ) : null}
            </div>
            <p className={styles.choiceDesc}>
              免登录直接下载支持匿名访问的 Steam 专用服务端，无需输入密码或令牌，部署弹窗将默认采用匿名模式。
            </p>
          </div>
        </button>

        <button
          type="button"
          role="radio"
          aria-checked={loginMode === 'account'}
          className={`${styles.choiceCard} ${styles.modeChoiceCard} ${loginMode === 'account' ? styles.choiceCardSelected : ''}`}
          onClick={() => onSelectLoginMode('account')}
        >
          <div className={`${styles.modeIconWrap} ${loginMode === 'account' ? styles.modeIconWrapActive : ''}`}>
            <IconKey size="large" aria-hidden="true" />
          </div>
          <div className={styles.modeChoiceBody}>
            <div className={styles.choiceHead}>
              <span className={styles.choiceTitle}>绑定 Steam 账号</span>
              <Tag size="small" type="light" color={accountList.length > 0 ? 'teal' : 'grey'}>
                {accountsPhase === 'loading' && accounts === undefined
                  ? '读取中'
                  : accountList.length > 0
                    ? `已绑定 ${accountList.length} 个`
                    : '尚未绑定'}
              </Tag>
              {loginMode === 'account' ? (
                <span className={styles.selectedPill}>
                  <IconTickCircle size="small" aria-hidden="true" />
                  <span>已选择</span>
                </span>
              ) : null}
            </div>
            <p className={styles.choiceDesc}>
              使用目标节点已认证的 Steam 账号缓存部署需登录的游戏；凭据与缓存仅保存在节点本地，不跨节点共享。
            </p>
          </div>
        </button>
      </div>

      {loginMode === 'anonymous' ? (
        <div className={styles.anonymousNoteCard}>
          <div className={styles.anonymousNoteMain}>
            <strong className={styles.anonymousNoteTitle}>当前将使用匿名登录进入可部署游戏列表</strong>
            <p className={styles.anonymousNoteDesc}>
              适用于标注「支持匿名」的游戏服务端；若稍后要部署需要账号购买/订阅权限的游戏，可随时返回此步切换绑定账号，或在部署弹窗内单独调整。
            </p>
          </div>
          <div className={styles.anonymousNoteAction}>
            {accountList.length > 0 ? (
              <Tag size="small" type="ghost" color="grey">
                本节点已有 {accountList.length} 个已认证账号
              </Tag>
            ) : null}
            <Button size="small" onClick={() => onSelectLoginMode('account')}>
              {accountList.length > 0 ? '改用或管理绑定账号' : '添加绑定账号'}
            </Button>
          </div>
        </div>
      ) : (
        <div className={styles.boundAccountBox}>
          <SteamAccountsPanel
            embedded
            selectable
            nodeId={node.id}
            nodeName={node.name}
            runtime={runtime}
            accounts={accounts}
            phase={accountsPhase}
            error={accountsError}
            selectedAccountId={selectedAccountId}
            onSelectAccount={onSelectAccount}
            onReload={onReloadAccounts}
            onChanged={onReloadAccounts}
            onNotice={onNotice}
          />
        </div>
      )}

      <div className={styles.stepFooter}>
        <Button icon={<IconArrowLeft />} onClick={onBack}>
          {backLabel ?? '上一步：目标节点与环境'}
        </Button>
        <div className={styles.stepFooterRight}>
          <span className={styles.stepFooterHint}>
            {!catalog.ready
              ? '节点环境已变为未就绪，请返回上一步重新检测'
              : loginMode === 'anonymous'
                ? '已选定匿名登录，可进入可部署游戏列表'
                : selectedAccount !== undefined
                  ? `已选定账号「${selectedAccount.loginName}」，可查看可部署游戏`
                  : '请先添加并选择一个已认证的 Steam 账号，或改用匿名登录'}
          </span>
          <Button
            type="primary"
            theme="solid"
            icon={<IconArrowRight />}
            iconPosition="right"
            disabled={!canNext}
            onClick={onNext}
          >
            下一步：查看可部署游戏
          </Button>
        </div>
      </div>
    </section>
  );
}
