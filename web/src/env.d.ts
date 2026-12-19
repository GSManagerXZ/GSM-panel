/// <reference types="vite/client" />
import type { NodePreviewState } from './state/nodeMode/model';
import type { WizardStepId } from './onboarding/model';
import type { OnboardingPreviewScenario } from './onboarding/previewFixtures';

declare global {
  interface ImportMetaEnv {
    /** 覆盖 Remote 入口地址，仅用于开发联调；生产始终用同源相对路径 */
    readonly VITE_REMOTE_ENTRY?: string;
  }

  interface ImportMeta {
    readonly env: ImportMetaEnv;
  }

  interface Window {
    /**
     * 临时预览控制台入口：仅超级管理、仅在已登录的当前标签页存活期间存在。
     * 预览经正常接口刷新并验证节点已登记；不使用名称、地址、在线情况或列表位置推断目标。
     */
    gsmNodePreview?: {
      enter: (nodeId?: string) => Promise<NodePreviewState>;
      exit: () => void;
      status: () => NodePreviewState;
    };

    /**
     * 初始配置向导控制台触发入口：仅超级管理在已登录当前标签页存活期间存在。
     * 用于即时唤起向导、重置首次弹出状态或在内存中预览不同插件/环境场景。
     */
    gsmOnboarding?: {
      open: (step?: WizardStepId | number) => void;
      close: () => void;
      reset: () => void;
      showCard: (visible?: boolean) => void;
      preview: (scenario?: OnboardingPreviewScenario, step?: WizardStepId | number) => void;
      exitPreview: () => void;
      status: () => {
        open: boolean;
        step: WizardStepId;
        isComplete: boolean;
        cardVisible: boolean;
        forceCardVisible: boolean;
        previewScenario: OnboardingPreviewScenario | null;
        nodesCount: number;
        instancesCount: number;
        availableScenarios: OnboardingPreviewScenario[];
      };
    };
  }
}

export {};
