import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Banner, Button, Typography } from '@douyinfe/semi-ui';
import { IconRefresh } from '@douyinfe/semi-icons';
import styles from './ErrorBoundary.module.css';

interface SlotErrorBoundaryProps {
  /** 插槽标题，用于错误文案 */
  slotLabel: string;
  /** 重新挂载插槽（由调用方递增 key 并重试加载） */
  onRetry: () => void;
  children: ReactNode;
}

interface SlotErrorBoundaryState {
  error: Error | null;
  componentStack: string;
}

/**
 * 插槽级错误隔离：Remote 渲染期抛错只降级该插槽，宿主壳层与后端状态仍然可用。
 */
export class SlotErrorBoundary extends Component<SlotErrorBoundaryProps, SlotErrorBoundaryState> {
  override state: SlotErrorBoundaryState = { error: null, componentStack: '' };

  static getDerivedStateFromError(error: unknown): Partial<SlotErrorBoundaryState> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    // 开发者工具里保留完整堆栈，页面只展示可读摘要
    console.error(`[${this.props.slotLabel}] Remote 渲染失败`, error, info.componentStack);
    this.setState({ componentStack: info.componentStack ?? '' });
  }

  private handleRetry = (): void => {
    this.setState({ error: null, componentStack: '' });
    this.props.onRetry();
  };

  override render(): ReactNode {
    const { error, componentStack } = this.state;
    if (error === null) {
      return this.props.children;
    }

    return (
      <div className={styles.fallback}>
        <Banner
          type="danger"
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          title={`Remote 在「${this.props.slotLabel}」插槽渲染时抛错`}
          description={`${error.name}：${error.message || '没有错误信息'}`}
        />
        <div className={styles.actions}>
          <Button icon={<IconRefresh />} onClick={this.handleRetry}>
            重新挂载插槽
          </Button>
          <Typography.Text type="secondary" size="small">
            宿主仍在运行，其余页面与后端状态不受影响。
          </Typography.Text>
        </div>
        {componentStack.trim() === '' ? null : (
          <details className={styles.details}>
            <summary>组件栈（诊断用）</summary>
            <pre className={styles.stack}>{componentStack}</pre>
          </details>
        )}
      </div>
    );
  }
}
