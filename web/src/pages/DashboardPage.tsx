import { Button, Card, Empty, Skeleton, Tag } from '@douyinfe/semi-ui';
import { IconRefresh } from '@douyinfe/semi-icons';
import { useSession } from '../auth/SessionProvider';
import { InlineNotice } from '../components/InlineNotice';
import { NodeResourceOverview } from '../components/nodeResources/NodeResourceOverview';
import { PageHeader } from '../components/PageHeader';
import type { PanelRoute } from '../routes';
import { useNodeMode } from '../state/nodeMode/NodeModeProvider';
import styles from './page.module.css';

interface DashboardPageProps {
  onNavigate?: (route: PanelRoute) => void;
}

/**
 * 概览：单节点（含临时预览）只承载节点资源监控，复用共享上下文里已核实的唯一目标；
 * 多节点与普通用户不呈现宿主指标、不发监控请求。旧框架演示与原始响应已全部移除。
 */
export function DashboardPage({ onNavigate }: DashboardPageProps) {
  const { state } = useSession();
  const role = state.user?.role ?? '';
  const {
    view,
    viewPhase,
    viewError,
    nodesPhase,
    preview,
    target,
    targetBlockers,
    refresh,
  } = useNodeMode();

  const isAdmin = role === 'admin';
  const single = isAdmin && (preview.active || view?.mode === 'single');
  const targetNode = target.node;
  const firstLoading =
    isAdmin &&
    single &&
    ((viewPhase === 'loading' && view === undefined) ||
      (nodesPhase === 'loading' && targetNode === undefined));

  if (!isAdmin) {
    return (
      <div className={styles.page}>
        <PageHeader
          title="概览"
          badge={
            <Tag size="small" type="ghost" color="grey">
              普通用户
            </Tag>
          }
          description="概览不展示宿主资源或节点指标。"
        />
        <div className={styles.emptyBlock}>
          <Empty
            title="宿主指标仅对超级管理可见"
            description="请从实例列表打开已分配的实例；实例详情只显示该实例的运行状态与资源。"
          >
            {onNavigate === undefined ? null : (
              <Button type="primary" theme="solid" onClick={() => onNavigate('instances')}>
                前往实例列表
              </Button>
            )}
          </Empty>
        </div>
      </div>
    );
  }

  if (view === undefined && !preview.active) {
    return (
      <div className={styles.page}>
        <PageHeader
          title="概览"
          badge={
            <Tag size="small" type="ghost" color="grey">
              节点上下文
            </Tag>
          }
          description="正在读取正式节点模式与目标；读取完成前不会请求节点资源。"
        />
        {viewPhase === 'error' ? (
          <div className={styles.stack}>
            <InlineNotice
              type="danger"
              title="读取节点模式失败"
              description={`${viewError ?? '未返回原因'}。本页不会猜测单节点或多节点，也不会请求宿主指标。`}
            />
            <div className={styles.actions}>
              <Button icon={<IconRefresh />} onClick={refresh}>
                重试读取节点模式
              </Button>
            </div>
          </div>
        ) : (
          <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
            <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
          </div>
        )}
      </div>
    );
  }

  if (!single) {
    return (
      <div className={styles.page}>
        <PageHeader
          title="概览"
          badge={
            <Tag size="small" type="ghost" color="grey">
              多节点
            </Tag>
          }
          description="宿主资源监控只在单节点概览或节点详情中显示；多节点概览不会请求节点资源。"
        />
        {viewError === undefined ? null : (
          <InlineNotice
            type="warning"
            title="节点模式最近一次读取失败"
            description={`${viewError}。当前按多节点处理；本页不会请求宿主指标。`}
          />
        )}
        <div className={styles.emptyBlock}>
          <Empty
            title="概览未展示宿主监控"
            description="请在节点管理中选择一个节点，进入详情查看实时值与近 24 小时趋势。"
          >
            {onNavigate === undefined ? null : (
              <Button type="primary" theme="solid" onClick={() => onNavigate('nodes')}>
                前往节点管理
              </Button>
            )}
          </Empty>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.page}>
      <PageHeader
        title="概览"
        badge={
          <Tag size="small" type="light" color={preview.active ? 'blue' : 'grey'}>
            {preview.active ? '临时预览 · 单节点' : '单节点'}
          </Tag>
        }
        description="节点资源实时读数与近 24 小时趋势。数据由面板向节点读取，缺失分钟不补零；旧样本会标明采样时间。"
      />

      {viewError === undefined ? null : (
        <InlineNotice
          type="warning"
          title="读取节点模式失败"
          description={`${viewError}。已提交的任务回执仍按原编号保留；依赖隐式目标的新提交会暂停。`}
        />
      )}

      {firstLoading ? (
        <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={8} />} loading />
        </div>
      ) : targetNode === undefined ? (
        <div className={styles.stack}>
          <InlineNotice
            type={target.revoked ? 'danger' : 'warning'}
            title={target.revoked ? '单节点目标已不可用' : '单节点目标尚不可用'}
            description={
              targetBlockers.length > 0
                ? targetBlockers.join(' ')
                : '节点模式或节点名册尚未读取完成；本页不会自动改用其他节点。'
            }
          />
          <div className={styles.actions}>
            <Button icon={<IconRefresh />} loading={viewPhase === 'loading'} onClick={refresh}>
              刷新节点上下文
            </Button>
            {onNavigate === undefined ? null : (
              <Button onClick={() => onNavigate('nodes')}>前往节点管理</Button>
            )}
          </div>
        </div>
      ) : (
        <Card className={styles.card} title="节点资源">
          <NodeResourceOverview
            key={targetNode.id}
            nodeId={targetNode.id}
            nodeName={targetNode.name}
            showNodeName
          />
        </Card>
      )}
    </div>
  );
}
