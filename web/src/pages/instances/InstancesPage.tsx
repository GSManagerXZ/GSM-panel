import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Banner,
  Button,
  Empty,
  Skeleton,
  Table,
  Tag,
  Typography,
} from '@douyinfe/semi-ui';
import { IconAppCenter, IconFolderOpen, IconPlus, IconRefresh } from '@douyinfe/semi-icons';
import { instancesApi, type InstanceSummary } from '../../api/instances';
import { PageHeader } from '../../components/PageHeader';
import { useApiResource } from '../../hooks/useApiResource';
import { CreateInstanceWizard } from './CreateInstanceWizard';
import { NodeBasePathDialog } from './NodeBasePathDialog';
import {
  assignmentText,
  expiryPolicyText,
  instanceExpiryMeta,
  instanceModeMeta,
  instanceStateMeta,
  instanceStateNote,
  shortInstanceId,
} from './model';
import pageStyles from '../page.module.css';
import styles from './instances.module.css';

type NoticeTone = 'success' | 'warning' | 'danger';

interface Notice {
  tone: NoticeTone;
  text: string;
}

/** 客户端分页：列表接口一次返回全部可访问实例，避免大列表一次挂载过多行 */
const LIST_PAGINATION = {
  pageSize: 20,
  showSizeChanger: true,
  pageSizeOpts: [20, 50, 100],
  showTotal: true,
};

interface InstancesPageProps {
  role: string;
  onOpenInstance: (instanceId: string) => void;
  /** 从详情页返回时由外壳传入的提示（如删除成功）；显示后回调清空 */
  externalNotice?: Notice | null;
  onExternalNoticeHandled?: () => void;
}

/**
 * 实例列表。两种角色都从顶栏进入；超级管理可创建，普通用户只看到有效分配。
 * 列表不订阅资源流，状态是最近一次读取的运行事实；未知不等于已停止。
 */
export function InstancesPage({
  role,
  onOpenInstance,
  externalNotice,
  onExternalNoticeHandled,
}: InstancesPageProps) {
  const [view, setView] = useState<'list' | 'create'>('list');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [basePathOpen, setBasePathOpen] = useState(false);
  const headingRef = useRef<HTMLDivElement>(null);
  const wasWizard = useRef(false);

  const load = useCallback(() => instancesApi.list(), []);
  const resource = useApiResource(load, 'instances');
  const instances = resource.data?.instances ?? [];
  const isAdmin = role === 'admin';

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  useEffect(() => {
    if (view === 'list' && wasWizard.current) {
      wasWizard.current = false;
      resource.reload();
      headingRef.current?.focus();
    }
  }, [view, resource.reload]);

  useEffect(() => {
    if (externalNotice === undefined || externalNotice === null) {
      return;
    }
    setNotice(externalNotice);
    onExternalNoticeHandled?.();
  }, [externalNotice, onExternalNoticeHandled]);

  const startCreate = () => {
    wasWizard.current = true;
    setNotice(null);
    setView('create');
  };

  const finishCancel = () => {
    setView('list');
  };

  if (view === 'create') {
    return (
      <CreateInstanceWizard
        onCancel={finishCancel}
        onCreated={(instanceId, name) => {
          setNotice({
            tone: 'success',
            text: `已创建实例「${name}」（ID ${instanceId}），当前为已停止状态；可在详情中配置分配与启动。`,
          });
          setView('list');
        }}
        onNeedsReview={(message) => {
          setNotice({ tone: 'warning', text: message });
          setView('list');
        }}
      />
    );
  }

  const firstLoading = resource.data === undefined && resource.error === undefined;

  const columns = [
    {
      title: '实例',
      dataIndex: 'name',
      width: 260,
      render: (_value: unknown, record: InstanceSummary) => (
        <div className={styles.cellStack}>
          <Typography.Text strong ellipsis={{ showTooltip: true }} style={{ maxWidth: 230 }}>
            {record.name}
          </Typography.Text>
          <span className={`${styles.mono} ${styles.cellMeta}`} title={record.id}>
            {shortInstanceId(record.id)}
          </span>
          {record.external === true ? (
            <Tag size="small" color="grey">
              外部实例
            </Tag>
          ) : null}
        </div>
      ),
    },
    {
      title: '节点',
      dataIndex: 'nodeName',
      width: 190,
      render: (_value: unknown, record: InstanceSummary) => (
        <div className={styles.cellStack}>
          <span>{record.nodeName === undefined || record.nodeName === '' ? '节点名称未返回' : record.nodeName}</span>
          <span className={`${styles.mono} ${styles.cellMeta}`} title={record.nodeId}>
            {record.nodeId}
          </span>
        </div>
      ),
    },
    {
      title: '类型',
      dataIndex: 'mode',
      width: 150,
      render: (_value: unknown, record: InstanceSummary) => {
        const mode = instanceModeMeta(record.mode);
        return (
          <div className={styles.cellStack}>
            <Tag size="small" color={mode.tone}>
              {mode.label}
            </Tag>
            {record.runMode !== undefined &&
            record.runMode !== '' &&
            record.runMode !== record.mode ? (
              <span className={styles.cellMeta}>当前运行 {instanceModeMeta(record.runMode).label}</span>
            ) : null}
          </div>
        );
      },
    },
    {
      title: '状态',
      dataIndex: 'state',
      width: 250,
      render: (_value: unknown, record: InstanceSummary) => {
        const meta = instanceStateMeta(record.state);
        const note = instanceStateNote(record);
        return (
          <div className={styles.cellStack}>
            <span className={styles.statusLine}>
              <Tag size="small" color={meta.tone}>
                {meta.label}
              </Tag>
              {record.deleting === true ? (
                <Tag size="small" color="amber">
                  删除中
                </Tag>
              ) : null}
            </span>
            {note === '' ? null : <span className={styles.cellMeta}>{note}</span>}
          </div>
        );
      },
    },
    {
      title: '到期与分配',
      width: 240,
      render: (_value: unknown, record: InstanceSummary) => {
        const expiry = instanceExpiryMeta(record);
        return (
          <div className={styles.cellStack}>
            <span className={expiry.tone === 'amber' ? styles.warningText : undefined}>
              {expiry.at === undefined ? expiry.label : `到期 ${expiry.label}`}
            </span>
            <span className={styles.cellMeta}>
              {isAdmin
                ? expiryPolicyText(expiry)
                : expiry.at === undefined
                  ? '不限期，不会自动到期'
                  : expiry.expired
                    ? '已到期，不能继续访问'
                    : '到期后不能继续访问'}
            </span>
            {isAdmin ? (
              <span className={styles.cellMeta}>{assignmentText(record.memberIds)}</span>
            ) : null}
          </div>
        );
      },
    },
    {
      title: '操作',
      width: 100,
      render: (_value: unknown, record: InstanceSummary) => (
        <Button
          theme="borderless"
          type="primary"
          size="small"
          aria-label={`打开实例 ${record.name}`}
          onClick={() => onOpenInstance(record.id)}
        >
          打开
        </Button>
      ),
    },
  ];

  return (
    <div className={pageStyles.page}>
      <div ref={headingRef} tabIndex={-1}>
        <PageHeader
          title="实例列表"
          icon={<IconAppCenter />}
          description={
            isAdmin
              ? '实例定义与运行事实来自节点；面板保存分配、期限与调度。超级管理可以创建实例，普通用户只会看到分配给自己的实例。'
              : '这里只显示分配给你且仍在有效期内的实例；到期、撤销或封禁后不能继续访问。'
          }
          actions={
            <>
              <Button
                icon={<IconRefresh />}
                loading={resource.phase === 'loading'}
                onClick={() => {
                  setNotice(null);
                  resource.reload();
                }}
              >
                刷新
              </Button>
              {isAdmin ? (
                <Button icon={<IconFolderOpen />} onClick={() => setBasePathOpen(true)}>
                  节点目录起点
                </Button>
              ) : null}
              {isAdmin ? (
                <Button icon={<IconPlus />} theme="solid" type="primary" onClick={startCreate}>
                  创建实例
                </Button>
              ) : null}
            </>
          }
        />
      </div>

      {notice === null ? null : (
        <div role="status" aria-live="polite">
          <Banner
            type={notice.tone}
            fullMode={false}
            bordered
            icon={null}
            description={notice.text}
            onClose={() => setNotice(null)}
          />
        </div>
      )}

      {resource.error === undefined ? null : (
        <div role="alert">
          <Banner
            type="danger"
            fullMode={false}
            bordered
            icon={null}
            title="读取实例列表失败"
            description={`${resource.error}${
              resource.data === undefined ? '' : '；当前显示上次成功读取的列表，可刷新重试。'
            }`}
          />
        </div>
      )}

      {resource.data === undefined && resource.error !== undefined ? (
        <div className={styles.rowActions}>
          <Button icon={<IconRefresh />} onClick={resource.reload}>
            重试读取实例列表
          </Button>
        </div>
      ) : null}

      <section className={pageStyles.tableCard} aria-label="实例列表">
        <div className={pageStyles.tableCardHead}>
          <span className={pageStyles.metaText}>
            列表不订阅资源流；状态、最后观测与到期为最近一次读取的结果。未知状态不会被当成已停止。
          </span>
          <span className={pageStyles.summaryChip}>
            共 <b>{instances.length}</b> 个实例
          </span>
        </div>

        <div className={pageStyles.tableCardBody}>
          {firstLoading ? (
            <div
              className={pageStyles.skeletonBox}
              style={{ border: 0, borderRadius: 0 }}
              role="status"
              aria-live="polite"
              aria-busy="true"
            >
              <Skeleton active placeholder={<Skeleton.Paragraph rows={6} />} loading />
            </div>
          ) : (
            <Table
              className={pageStyles.table}
              dataSource={instances}
              columns={columns}
              rowKey="id"
              loading={resource.phase === 'loading'}
              pagination={LIST_PAGINATION}
              empty={
                <div className={styles.emptyBox}>
                  <Empty
                    title={isAdmin ? '还没有创建实例' : '还没有分配给你的实例'}
                    description={
                      isAdmin
                        ? '用右上角「创建实例」选择节点与运行方式；前四步只维护草稿，最后一步提交。'
                        : '请联系超级管理分配实例；分配后刷新本页即可看到。'
                    }
                  />
                  {isAdmin ? (
                    <Button icon={<IconPlus />} theme="solid" type="primary" onClick={startCreate}>
                      创建实例
                    </Button>
                  ) : null}
                </div>
              }
            />
          )}
        </div>
      </section>

      {isAdmin && basePathOpen ? (
        <NodeBasePathDialog visible onClose={() => setBasePathOpen(false)} />
      ) : null}
    </div>
  );
}
