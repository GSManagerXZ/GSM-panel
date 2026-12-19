import { Button, Tag } from '@douyinfe/semi-ui';
import {
  IconBox,
  IconPlay,
  IconServer,
  IconTickCircle,
} from '@douyinfe/semi-icons';
import { InlineNotice } from '../components/InlineNotice';
import type { PanelRoute } from '../routes';
import type { OnboardingSubmittedDeploy } from './OnboardingProvider';
import styles from './onboarding.module.css';

interface OnboardingStepDoneProps {
  nodeName?: string;
  instancesCount: number;
  submittedDeploy: OnboardingSubmittedDeploy | null;
  onNavigate: (route: PanelRoute) => void;
  onClose: () => void;
}

/**
 * 结束页面：总结已完成步骤、展示刚提交的部署任务并提供后续常用入口。
 */
export function OnboardingStepDone({
  nodeName,
  instancesCount,
  submittedDeploy,
  onNavigate,
  onClose,
}: OnboardingStepDoneProps) {
  const hasDeploy = submittedDeploy !== null || instancesCount > 0;

  return (
    <div className={styles.stepBody}>
      <section className={styles.doneHero} aria-label="初始配置向导结束">
        <span className={styles.doneIcon} aria-hidden="true">
          <IconTickCircle size="extra-large" />
        </span>
        <h3 className={styles.doneTitle}>
          {hasDeploy ? '初始配置已完成，祝你开服顺利！' : '向导已结束，随时可继续配置'}
        </h3>
        <p className={styles.doneDesc}>
          {hasDeploy
            ? `你已完成节点${nodeName ? `「${nodeName}」` : ''}的能力识别、运行环境准备与游戏部署入口设置。所有配置完毕后，概览页的「初始配置」卡片也会自动隐藏，保持界面清爽。`
            : '如果你暂时还没有添加节点或部署第一个游戏，概览页的「初始配置」卡片会继续为你保留，方便随时回来接着完成后续步骤。'}
        </p>
      </section>

      {submittedDeploy === null ? null : (
        <InlineNotice
          type="success"
          title={`已提交「${submittedDeploy.gameName}」部署任务`}
          description={
            <span>
              目标节点：{submittedDeploy.nodeName} · 操作编号：
              <code className={styles.mono}>{submittedDeploy.operationId}</code>
              。游戏文件下载与实例创建在后台持久执行，你可以点击顶部「异步任务」或前往「游戏部署 / 实例列表」查看进度。
            </span>
          }
        />
      )}

      <div className={styles.doneTipsGrid}>
        <div className={styles.doneTipCard}>
          <div className={styles.overviewTitleRow}>
            <IconPlay size="small" aria-hidden="true" />
            <h4 className={styles.doneTipTitle}>启动与控制台</h4>
          </div>
          <p className={styles.doneTipDesc}>
            部署完成后前往「实例列表」，点击实例即可启动服务器、查看实时日志并向控制台发送指令。
          </p>
          <Button
            size="small"
            theme="light"
            onClick={() => {
              onClose();
              onNavigate('instances');
            }}
          >
            前往实例列表
          </Button>
        </div>

        <div className={styles.doneTipCard}>
          <div className={styles.overviewTitleRow}>
            <IconBox size="small" aria-hidden="true" />
            <h4 className={styles.doneTipTitle}>异步任务追踪</h4>
          </div>
          <p className={styles.doneTipDesc}>
            JDK 下载、Docker 镜像拉取与游戏安装均为持久异步任务，关闭页面不会中断执行。
          </p>
          <Button
            size="small"
            theme="light"
            onClick={() => {
              onClose();
              onNavigate('tasks');
            }}
          >
            查看异步任务
          </Button>
        </div>

        <div className={styles.doneTipCard}>
          <div className={styles.overviewTitleRow}>
            <IconServer size="small" aria-hidden="true" />
            <h4 className={styles.doneTipTitle}>节点与插件扩展</h4>
            <Tag size="small" type="ghost" color="grey">
              随时扩展
            </Tag>
          </div>
          <p className={styles.doneTipDesc}>
            日后可在「节点管理」或「升级/安装插件」随时新增节点、安装新插件或调整运行环境。
          </p>
          <Button
            size="small"
            theme="light"
            onClick={() => {
              onClose();
              onNavigate('nodes');
            }}
          >
            前往节点管理
          </Button>
        </div>
      </div>
    </div>
  );
}
