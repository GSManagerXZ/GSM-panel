import { Tag } from '@douyinfe/semi-ui';
import {
  IconBookOpenStroked,
  IconComponent,
  IconExternalOpen,
  IconGithubLogo,
  IconGlobe,
  IconServer,
  IconShield,
} from '@douyinfe/semi-icons';
import { PROJECT_LINKS } from '../lib/projectInfo';
import styles from './onboarding.module.css';

/**
 * 步骤 1：欢迎页面，从新手视角简单介绍 GSManager 4.0 项目与四步开服流程。
 */
export function OnboardingStepWelcome() {
  return (
    <div className={styles.stepBody}>
      <section className={styles.welcomeHero} aria-label="欢迎使用 GSManager 4.0">
        <div className={styles.welcomeHeroTop}>
          <span className={styles.welcomeLogoBadge} aria-hidden="true">
            <img src="/logo/logo2.png" alt="" width={32} height={32} />
          </span>
          <div>
            <div className={styles.overviewTitleRow}>
              <h3 className={styles.welcomeHeading}>欢迎使用 GSManager 4.0</h3>
              <Tag size="small" type="light" color="blue">
                开源游戏服务器管理面板
              </Tag>
            </div>
            <p className={styles.welcomeSub}>
              你已成功部署并登录面板！GSManager 4.0 采用 <strong>Panel（面板）+ Agent（节点）</strong>
              架构，让你通过浏览器轻松完成单机或跨多台服务器的 Steam、Minecraft 等游戏服务端部署、监控与日常运维。
            </p>
          </div>
        </div>
      </section>

      <div className={styles.featureGrid}>
        <div className={styles.featureCard}>
          <span className={styles.featureIcon} aria-hidden="true">
            <IconComponent />
          </span>
          <h4 className={styles.featureTitle}>按需插件化能力</h4>
          <p className={styles.featureDesc}>
            节点功能均以插件形式提供（Steam 部署、Minecraft 部署、Java 环境、Docker、文件管理等），可单独安装和热更新。
          </p>
        </div>

        <div className={styles.featureCard}>
          <span className={styles.featureIcon} aria-hidden="true">
            <IconServer />
          </span>
          <h4 className={styles.featureTitle}>单机与多节点统一</h4>
          <p className={styles.featureDesc}>
            无论只管理本机一台服务器，还是同时调度多台 Windows / Linux 主机，都使用同一套简洁直观的操作界面。
          </p>
        </div>

        <div className={styles.featureCard}>
          <span className={styles.featureIcon} aria-hidden="true">
            <IconShield />
          </span>
          <h4 className={styles.featureTitle}>游戏进程独立运行</h4>
          <p className={styles.featureDesc}>
            游戏进程、容器与终端会话独立于面板和插件运行；升级面板或热重载插件都不会意外中断正在运行的服务器。
          </p>
        </div>
      </div>

      <section className={styles.roadmapBox} aria-label="接下来的初始化步骤">
        <h4 className={styles.sectionLabel}>接下来只需 4 步，即可完成首次开服准备：</h4>
        <ol className={styles.roadmapList}>
          <li className={styles.roadmapItem}>
            <span className={styles.roadmapIndex}>1</span>
            <span>
              <strong>了解项目</strong>：认识面板与节点分工，准备开始配置。
            </span>
          </li>
          <li className={styles.roadmapItem}>
            <span className={styles.roadmapIndex}>2</span>
            <span>
              <strong>接入节点并识别插件</strong>：登记你的 Agent 节点，自动检查已安装的游戏部署插件。
            </span>
          </li>
          <li className={styles.roadmapItem}>
            <span className={styles.roadmapIndex}>3</span>
            <span>
              <strong>安装运行环境</strong>：按节点实际选装的插件，引导安装所需的 JDK、项目镜像或 SteamCMD。
            </span>
          </li>
          <li className={styles.roadmapItem}>
            <span className={styles.roadmapIndex}>4</span>
            <span>
              <strong>选择并部署游戏</strong>：从已支持的清单中挑好游戏，创建你的第一个服务器实例。
            </span>
          </li>
        </ol>
      </section>

      <div className={styles.quickLinksRow} aria-label="项目帮助链接">
        <a
          className={styles.quickLink}
          href={PROJECT_LINKS.docs}
          target="_blank"
          rel="noopener noreferrer"
        >
          <IconBookOpenStroked size="small" aria-hidden="true" />
          <span>新手使用文档</span>
          <IconExternalOpen size="extra-small" aria-hidden="true" />
        </a>
        <a
          className={styles.quickLink}
          href={PROJECT_LINKS.website}
          target="_blank"
          rel="noopener noreferrer"
        >
          <IconGlobe size="small" aria-hidden="true" />
          <span>项目官网</span>
          <IconExternalOpen size="extra-small" aria-hidden="true" />
        </a>
        <a
          className={styles.quickLink}
          href={PROJECT_LINKS.github}
          target="_blank"
          rel="noopener noreferrer"
        >
          <IconGithubLogo size="small" aria-hidden="true" />
          <span>GitHub 开源仓库</span>
          <IconExternalOpen size="extra-small" aria-hidden="true" />
        </a>
      </div>
    </div>
  );
}
