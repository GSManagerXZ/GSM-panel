import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Button,
  Input,
  Modal,
  Select,
  Skeleton,
} from '@douyinfe/semi-ui';
import { InlineNotice } from '../../components/InlineNotice';
import { ToastNotice } from '../../components/ToastNotice';
import { instancesApi } from '../../api/instances';
import { nodesApi } from '../../api/nodes';
import { useApiResource } from '../../hooks/useApiResource';
import { messageOf } from '../../lib/format';
import { useInstanceOptions } from './useInstanceOptions';
import { directoryRootOf, suggestedFilePathOf } from './directoryModel.ts';
import { validateBasePath } from './model';
import styles from './instances.module.css';

interface NodeBasePathDialogProps {
  visible: boolean;
  onClose: () => void;
  /** 单节点工作区直接带入目标节点；省略时仍从下拉选择 */
  initialNodeId?: string;
}

/**
 * 管理员维护节点级「建议目录起点」。这是持久设置，只从实例列表或单节点工作区的独立入口打开，
 * 不放进创建向导：向导的取消/后退不能改动任何节点配置。
 */
export function NodeBasePathDialog({ visible, onClose, initialNodeId }: NodeBasePathDialogProps) {
  const loadNodes = useCallback(() => nodesApi.list(), []);
  const nodesResource = useApiResource(loadNodes, 'instance-base-path-nodes');
  const [nodeId, setNodeId] = useState('');
  const optionsResource = useInstanceOptions(nodeId);
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const appliedRef = useRef('');

  useEffect(() => {
    if (visible) {
      setFailure(null);
      setSuccess(null);
      setSaving(false);
      setNodeId((initialNodeId ?? '').trim());
      setValue('');
      appliedRef.current = '';
    }
  }, [visible, initialNodeId]);

  useEffect(() => {
    const data = optionsResource.data;
    if (data === undefined || data.nodeId === undefined || data.nodeId === '') {
      return;
    }
    if (appliedRef.current === data.nodeId) {
      return;
    }
    appliedRef.current = data.nodeId;
    setValue(data.basePath);
  }, [optionsResource.data]);

  const nodes = nodesResource.data?.nodes ?? [];
  const options = optionsResource.data;
  const directoryRoot = directoryRootOf(options);
  const currentBase = options?.basePath ?? '';
  const suggested = options?.suggestedPath ?? '';
  const fileSuggested = suggestedFilePathOf(options) ?? '';
  // 读到平台前保持 Windows 的保存按钮（禁用）；确认 Linux 后隐藏，避免误报保存
  const linux = options !== undefined && /^linux/i.test((options.os ?? '').trim());
  const windows = !linux;

  const save = async () => {
    if (nodeId === '' || saving || !windows) {
      return;
    }
    const validation = validateBasePath(value);
    if (validation !== undefined) {
      setFailure(validation);
      return;
    }
    setSaving(true);
    setFailure(null);
    setSuccess(null);
    try {
      const saved = await instancesApi.saveBasePath(nodeId, value.trim());
      optionsResource.apply(saved);
      setValue(saved.basePath);
      setSuccess(
        saved.suggestedPath.trim() === ''
          ? '已保存节点建议起点；该节点暂未给出新的建议目录。'
          : `已保存节点建议起点；新的建议目录为 ${saved.suggestedPath}。只影响后续创建，不改变已有实例。`,
      );
    } catch (error: unknown) {
      setFailure(`保存节点建议起点失败：${messageOf(error)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      visible={visible}
      title="节点建议目录起点"
      width={620}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      onCancel={onClose}
      footer={
        <div className={styles.dialogFooter}>
          <span className={styles.dialogFooterNote}>
            只影响后续创建的建议目录，不改变已有实例；取消不保存。
          </span>
          <Button onClick={onClose} disabled={saving}>
            关闭
          </Button>
          {windows ? (
            <Button
              type="primary"
              theme="solid"
              loading={saving}
              disabled={saving || nodeId === '' || options === undefined}
              onClick={() => void save()}
            >
              保存起点
            </Button>
          ) : null}
        </div>
      }
    >
      <p className={styles.dialogNote}>
        Windows 节点可配置建议起点；Linux 节点跟随脚本授权根，不在此编辑。
        创建实例或部署时默认在授权根文件视图内选择 / 子目录，也仍可显式填写合法宿主路径；
        这不是强制工作根或访问白名单。
      </p>

      {nodesResource.error === undefined ? null : (
        <>
          <InlineNotice
            type="danger"
            title="读取节点失败"
            description={`${nodesResource.error}；可重试后继续。`}
          />
          <Button onClick={nodesResource.reload}>重试读取节点</Button>
        </>
      )}
      {nodesResource.data === undefined && nodesResource.error === undefined ? (
        <div className={styles.skeletonBox} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={3} />} loading />
        </div>
      ) : (
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="base-path-node">
            节点
          </label>
          <Select
            id="base-path-node"
            value={nodeId}
            filter
            showClear
            placeholder="选择要配置的节点"
            style={{ width: '100%' }}
            optionList={nodes.map((node) => ({
              value: node.id,
              label: node.name,
            }))}
            onChange={(next) => {
              const id = next === undefined ? '' : String(next);
              appliedRef.current = '';
              setNodeId(id);
              setValue('');
              setFailure(null);
              setSuccess(null);
            }}
          />
          <p className={styles.fieldHelp}>
            节点状态不影响保存这项设置；如果能力读取失败，下面会给出原因。
          </p>
        </div>
      )}

      {nodeId === '' ? null : optionsResource.phase === 'loading' ? (
        <div className={styles.optionsLoading} role="status" aria-live="polite" aria-busy="true">
          <Skeleton active placeholder={<Skeleton.Paragraph rows={2} />} loading />
        </div>
      ) : optionsResource.phase === 'error' ? (
        <>
          <InlineNotice
            type="danger"
            title="读取该节点的实例选项失败"
            description={`${optionsResource.error ?? '节点没有返回原因'}；可以重试。`}
          />
          <Button onClick={optionsResource.reload}>重试读取该节点选项</Button>
        </>
      ) : options === undefined ? null : (
        <>
          <dl className={styles.factList}>
            <div className={styles.factRow}>
              <dt>{windows ? '当前起点' : '授权根（文件视图）'}</dt>
              <dd>
                <span className={styles.mono}>
                  {windows
                    ? currentBase === ''
                      ? '未配置'
                      : currentBase
                    : (directoryRoot?.virtualRoot ?? '未核实')}
                </span>
              </dd>
            </div>
            {windows ? null : (
              <div className={styles.factRow}>
                <dt>宿主授权根</dt>
                <dd>
                  <span className={styles.mono}>
                    {directoryRoot?.hostRoot ??
                      (options.hostBasePath === undefined || options.hostBasePath === ''
                        ? '未核实'
                        : options.hostBasePath)}
                  </span>
                </dd>
              </div>
            )}
            <div className={styles.factRow}>
              <dt>{windows ? '当前建议目录' : '授权根内建议路径'}</dt>
              <dd>
                <span className={styles.mono}>
                  {windows
                    ? suggested === ''
                      ? '未生成'
                      : suggested
                    : fileSuggested === ''
                      ? '未生成'
                      : fileSuggested}
                </span>
              </dd>
            </div>
            <div className={styles.factRow}>
              <dt>平台</dt>
              <dd>{options.os === '' ? '未读取' : options.os}</dd>
            </div>
          </dl>

          {windows ? (
            <div className={styles.field}>
              <label className={styles.fieldLabel} htmlFor="base-path-value">
                新的建议起点
              </label>
              <Input
                id="base-path-value"
                value={value}
                disabled={saving}
                autoComplete="off"
                spellCheck={false}
                placeholder="D:\\GSM"
                onChange={setValue}
              />
              <p className={styles.fieldHelp}>
                必须是绝对路径。保存后只影响之后创建的建议目录；已有实例的工作目录不受影响。
              </p>
            </div>
          ) : (
            <InlineNotice
              type="info"
              title="Linux 节点跟随脚本授权根"
              description="这里不能修改共用起点；节点按脚本授权根生成 / 路径建议。需要授权根外目录时，请在创建实例或每次部署时显式填写合法宿主绝对路径。"
            />
          )}
        </>
      )}

      {failure === null ? null : (
        <InlineNotice type="danger" description={failure} onClose={() => setFailure(null)} />
      )}
      {success === null ? null : (
        <ToastNotice type="success" description={success} onClose={() => setSuccess(null)} />
      )}
    </Modal>
  );
}
