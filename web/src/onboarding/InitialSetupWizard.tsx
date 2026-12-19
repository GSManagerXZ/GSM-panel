import { useEffect, useState } from 'react';
import { Button, Modal, Steps, Tag } from '@douyinfe/semi-ui';
import {
  IconArrowLeft,
  IconArrowRight,
  IconCheckCircleStroked,
  IconTickCircle,
} from '@douyinfe/semi-icons';
import { showToastNotice } from '../lib/notify';
import type { DocsGuideId } from '../lib/docsGuide';
import { DocsGuideButton } from '../components/docsGuide/DocsGuideButton';
import { NodeFormDialog } from '../pages/nodes/NodeFormDialog';
import type { PanelRoute } from '../routes';
import { WIZARD_STEPS, wizardStepIndex } from './model';
import { useOnboarding } from './OnboardingProvider';
import { OnboardingStepDeploy } from './OnboardingStepDeploy';
import { OnboardingStepDone } from './OnboardingStepDone';
import { OnboardingStepEnvironment } from './OnboardingStepEnvironment';
import { OnboardingStepNode } from './OnboardingStepNode';
import { OnboardingStepWelcome } from './OnboardingStepWelcome';
import styles from './onboarding.module.css';

interface InitialSetupWizardProps {
  onNavigate: (route: PanelRoute) => void;
  onOpenNode: (nodeId: string) => void;
  onOpenEnvironment: (nodeId: string) => void;
}

const VISIBLE_STEPPER_ITEMS = WIZARD_STEPS.filter((item) => item.id !== 'done');

/**
 * 首次部署初始配置向导（仅超级管理挂载）：
 * 1. 欢迎页（介绍项目）
 * 2. 添加节点与插件能力检测（无节点时常驻引导卡片不消失；未装游戏部署插件时下一步停止并指引）
 * 3. 按已选装插件引导安装对应运行环境
 * 4. 选择部署的游戏
 * 5. 结束
 */
export function InitialSetupWizard({
  onNavigate,
  onOpenNode,
  onOpenEnvironment,
}: InitialSetupWizardProps) {
  const onboarding = useOnboarding();
  const [addNodeOpen, setAddNodeOpen] = useState(false);
  const [stopEmphasized, setStopEmphasized] = useState(false);

  const {
    isAdmin,
    wizardOpen,
    step,
    previewFixture,
    nodes,
    nodesLoading,
    nodesError,
    instancesCount,
    activeNodeId,
    activeNode,
    pluginLoading,
    pluginError,
    pluginReport,
    submittedDeploy,
    closeWizard,
    setStep,
    selectNodeId,
    refreshNodesAndInstances,
    refreshActivePlugins,
    refreshOverviewEnvironment,
    recordSubmittedDeploy,
    handoffToDeployPage,
    exitPreview,
    previewNodeEnv,
    previewSteamCatalog,
    previewMinecraftEnv,
  } = onboarding;

  useEffect(() => {
    setStopEmphasized(false);
  }, [step, activeNodeId, pluginReport?.canProceedToEnvironment, previewFixture?.scenario]);

  if (!isAdmin || !wizardOpen) {
    return null;
  }

  const isPreview = previewFixture !== null;
  const currentIndex = wizardStepIndex(step);
  const isDone = step === 'done';

  const canAdvanceFromNode =
    nodes.length > 0 &&
    activeNode !== undefined &&
    activeNode.status === 'online' &&
    !pluginLoading &&
    pluginReport?.canProceedToEnvironment === true;

  const navigateAndClose = (route: PanelRoute) => {
    closeWizard();
    onNavigate(route);
  };

  const openNodeAndClose = (nodeId: string) => {
    closeWizard();
    onOpenNode(nodeId);
  };

  const openEnvAndClose = (nodeId: string) => {
    closeWizard();
    onOpenEnvironment(nodeId);
  };

  const handleOpenAddNode = () => {
    if (isPreview) {
      showToastNotice({
        type: 'info',
        description:
          '当前为控制台演示预览模式。退出预览（window.gsmOnboarding.exitPreview()）后可直接登记真实节点。',
      });
      return;
    }
    // 打开节点登记弹窗时保持向导与新手引导卡片不消失
    setAddNodeOpen(true);
  };

  const handleStep2Next = () => {
    if (nodes.length === 0) {
      showToastNotice({
        type: 'warning',
        description: '请先登记至少一台 Agent 节点，再继续检测插件与安装环境。',
      });
      return;
    }
    if (activeNode === undefined || activeNode.status !== 'online') {
      showToastNotice({
        type: 'warning',
        description: '目标节点当前未在线，请先确认 Agent 服务已启动并恢复连接。',
      });
      return;
    }
    if (pluginLoading) {
      showToastNotice({
        type: 'info',
        description: '正在读取节点插件能力，请稍候几秒再点击下一步。',
      });
      return;
    }
    if (pluginReport === undefined || !pluginReport.canProceedToEnvironment) {
      // 明确停止后续推进并高亮指引用户安装/启用对应游戏部署插件
      setStopEmphasized(true);
      showToastNotice({
        type: 'warning',
        description:
          pluginReport?.stopHeadline ??
          '检测到当前节点未就绪游戏部署插件，已停止后续引导；请按页面指引安装并启用对应插件。',
      });
      return;
    }
    setStep('environment');
  };

  const handleStepperClick = (index: number) => {
    const target = VISIBLE_STEPPER_ITEMS[index];
    if (target === undefined) {
      return;
    }
    const targetIdx = wizardStepIndex(target.id);
    // 允许随时回退到之前步骤；向前跨步仍严格遵守第 2 步插件能力门禁
    if (targetIdx <= currentIndex) {
      setStep(target.id);
      return;
    }
    if (targetIdx === 1) {
      setStep('node');
      return;
    }
    if (targetIdx >= 2 && canAdvanceFromNode) {
      setStep(target.id);
      return;
    }
    if (targetIdx >= 2) {
      setStep('node');
      setStopEmphasized(true);
    }
  };

  const renderFooter = () => {
    if (step === 'welcome') {
      return (
        <div className={styles.wizardFooter}>
          <div className={styles.footerLeft}>
            <Button type="tertiary" onClick={closeWizard}>
              稍后再配置
            </Button>
          </div>
          <div className={styles.footerRight}>
            <Button
              type="primary"
              theme="solid"
              icon={<IconArrowRight />}
              iconPosition="right"
              onClick={() => setStep('node')}
            >
              开始配置（第 1 / 4 步）
            </Button>
          </div>
        </div>
      );
    }

    if (step === 'node') {
      return (
        <div className={styles.wizardFooter}>
          <div className={styles.footerLeft}>
            <Button icon={<IconArrowLeft />} onClick={() => setStep('welcome')}>
              上一步
            </Button>
            <span className={styles.footerHint}>
              {nodes.length === 0
                ? '添加节点后自动识别插件能力'
                : canAdvanceFromNode
                  ? '插件能力已满足，可继续安装运行环境'
                  : '缺少可用游戏部署插件时将在此停止并给出安装指引'}
            </span>
          </div>
          <div className={styles.footerRight}>
            <Button
              type="primary"
              theme="solid"
              icon={<IconArrowRight />}
              iconPosition="right"
              loading={pluginLoading}
              onClick={handleStep2Next}
            >
              下一步：安装运行环境
            </Button>
          </div>
        </div>
      );
    }

    if (step === 'environment') {
      return (
        <div className={styles.wizardFooter}>
          <div className={styles.footerLeft}>
            <Button icon={<IconArrowLeft />} onClick={() => setStep('node')}>
              上一步
            </Button>
            <span className={styles.footerHint}>
              环境安装均为后台持久任务，提交后也可继续浏览下一步
            </span>
          </div>
          <div className={styles.footerRight}>
            <Button
              type="primary"
              theme="solid"
              icon={<IconArrowRight />}
              iconPosition="right"
              onClick={() => setStep('deploy')}
            >
              下一步：选择部署游戏
            </Button>
          </div>
        </div>
      );
    }

    if (step === 'deploy') {
      return (
        <div className={styles.wizardFooter}>
          <div className={styles.footerLeft}>
            <Button icon={<IconArrowLeft />} onClick={() => setStep('environment')}>
              上一步
            </Button>
            <span className={styles.footerHint}>
              部署完成后点击右侧按钮结束初始向导
            </span>
          </div>
          <div className={styles.footerRight}>
            <Button
              type="primary"
              theme="solid"
              icon={<IconCheckCircleStroked />}
              onClick={() => setStep('done')}
            >
              完成并结束向导
            </Button>
          </div>
        </div>
      );
    }

    return (
      <div className={styles.wizardFooter}>
        <div className={styles.footerLeft}>
          <Button icon={<IconArrowLeft />} onClick={() => setStep('deploy')}>
            返回游戏选择
          </Button>
        </div>
        <div className={styles.footerRight}>
          <Button
            type="primary"
            theme="solid"
            icon={<IconTickCircle />}
            onClick={closeWizard}
          >
            进入面板概览
          </Button>
        </div>
      </div>
    );
  };

  const renderStepContent = () => {
    if (step === 'welcome') {
      return <OnboardingStepWelcome />;
    }
    if (step === 'node') {
      return (
        <OnboardingStepNode
          nodes={nodes}
          nodesLoading={nodesLoading}
          nodesError={nodesError}
          activeNodeId={activeNodeId}
          activeNode={activeNode}
          pluginLoading={pluginLoading}
          pluginError={pluginError}
          pluginReport={pluginReport}
          stopEmphasized={stopEmphasized}
          isPreview={isPreview}
          onSelectNodeId={selectNodeId}
          onOpenAddNode={handleOpenAddNode}
          onRefreshNodes={refreshNodesAndInstances}
          onRefreshPlugins={refreshActivePlugins}
          onNavigate={navigateAndClose}
          onOpenNodeDetail={openNodeAndClose}
          onFinishWithoutDeploy={() => setStep('done')}
        />
      );
    }
    if (step === 'environment') {
      if (activeNode === undefined || pluginReport === undefined) {
        return (
          <OnboardingStepNode
            nodes={nodes}
            nodesLoading={nodesLoading}
            nodesError={nodesError}
            activeNodeId={activeNodeId}
            activeNode={activeNode}
            pluginLoading={pluginLoading}
            pluginError={pluginError}
            pluginReport={pluginReport}
            stopEmphasized
            isPreview={isPreview}
            onSelectNodeId={selectNodeId}
            onOpenAddNode={handleOpenAddNode}
            onRefreshNodes={refreshNodesAndInstances}
            onRefreshPlugins={refreshActivePlugins}
            onNavigate={navigateAndClose}
            onOpenNodeDetail={openNodeAndClose}
            onFinishWithoutDeploy={() => setStep('done')}
          />
        );
      }
      return (
        <OnboardingStepEnvironment
          node={activeNode}
          pluginReport={pluginReport}
          isPreview={isPreview}
          previewNodeEnv={previewNodeEnv(activeNode.id)}
          previewSteamCatalog={previewSteamCatalog(activeNode.id)}
          onRefreshOverviewEnvironment={refreshOverviewEnvironment}
          onNavigate={navigateAndClose}
          onOpenEnvironmentPage={openEnvAndClose}
          onOpenNodeDetail={openNodeAndClose}
        />
      );
    }
    if (step === 'deploy') {
      if (activeNode === undefined || pluginReport === undefined) {
        return null;
      }
      return (
        <OnboardingStepDeploy
          node={activeNode}
          pluginReport={pluginReport}
          isPreview={isPreview}
          previewSteamCatalog={previewSteamCatalog(activeNode.id)}
          previewMinecraftEnv={previewMinecraftEnv(activeNode.id)}
          onBackToEnvironment={() => setStep('environment')}
          onHandoffToDeployPage={handoffToDeployPage}
          onDeploySubmitted={(item) => {
            recordSubmittedDeploy(item);
            setStep('done');
          }}
        />
      );
    }
    return (
      <OnboardingStepDone
        nodeName={activeNode?.name}
        instancesCount={instancesCount}
        submittedDeploy={submittedDeploy}
        onNavigate={onNavigate}
        onClose={closeWizard}
      />
    );
  };

  const stepGuideId: DocsGuideId =
    step === 'node'
      ? 'add-node'
      : step === 'environment'
        ? 'node-environment'
        : step === 'deploy'
          ? 'steam-deploy'
          : 'deploy-overview';

  return (
    <>
      <Modal
        visible={wizardOpen}
        centered
        zIndex={1000}
        width="min(880px, calc(100vw - 24px))"
        maskClosable={false}
        closeOnEsc
        closable
        onCancel={closeWizard}
        bodyStyle={{
          maxHeight: 'calc(100vh - 210px)',
          overflowY: 'auto',
          overscrollBehavior: 'contain',
        }}
        title={
          <div className={styles.modalTitleRow}>
            <div className={styles.modalTitleLeft}>
              <img
                className={styles.modalLogo}
                src="/logo/logo2.png"
                alt=""
                width={24}
                height={24}
              />
              <span className={styles.modalTitleText}>GSManager 4.0 初始配置向导</span>
              <DocsGuideButton articleId={stepGuideId} variant="icon" tooltipZIndex={1060} />
              <Tag size="small" type="light" color={isDone ? 'green' : 'blue'}>
                {isDone ? '配置结束' : `步骤 ${Math.min(currentIndex + 1, 4)} / 4`}
              </Tag>
              {previewFixture === null ? null : (
                <Tag size="small" type="light" color="amber">
                  演示预览：{previewFixture.label}
                </Tag>
              )}
            </div>
            {previewFixture === null ? null : (
              <Button size="small" type="tertiary" onClick={exitPreview}>
                退出预览
              </Button>
            )}
          </div>
        }
        footer={renderFooter()}
      >
        <div className={styles.wizardShell}>
          <div className={styles.stepsBar}>
            <Steps
              type="basic"
              size="small"
              current={isDone ? VISIBLE_STEPPER_ITEMS.length : currentIndex}
              onChange={handleStepperClick}
              aria-label="初始配置步骤"
            >
              {VISIBLE_STEPPER_ITEMS.map((item, idx) => (
                <Steps.Step
                  key={item.id}
                  title={item.shortTitle}
                  status={
                    isDone
                      ? 'finish'
                      : idx === 1 && step === 'node' && stopEmphasized
                        ? 'warning'
                        : undefined
                  }
                />
              ))}
            </Steps>
          </div>

          {renderStepContent()}
        </div>
      </Modal>

      <NodeFormDialog
        visible={addNodeOpen}
        zIndex={1040}
        mode="create"
        node={null}
        onClose={() => setAddNodeOpen(false)}
        onSaved={(saved) => {
          setAddNodeOpen(false);
          selectNodeId(saved.id);
          refreshNodesAndInstances();
          showToastNotice({
            type: 'success',
            description: `已成功登记节点「${saved.name}」，正在自动识别节点插件能力…`,
          });
        }}
        onUncertain={(message) => {
          setAddNodeOpen(false);
          refreshNodesAndInstances();
          showToastNotice({
            type: 'warning',
            description: `${message}。已刷新节点列表，请核对是否登记成功。`,
          });
        }}
      />
    </>
  );
}
