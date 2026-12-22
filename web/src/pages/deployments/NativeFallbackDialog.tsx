import { Button, Modal } from '@douyinfe/semi-ui';
import { InlineNotice } from '../../components/InlineNotice';
import type { SteamCatalogBlocker } from '../../api/gameDeployments';
import pageStyles from '../page.module.css';
import styles from './deployments.module.css';

export interface NativeFallbackDialogProps {
  visible: boolean;
  nodeName: string;
  warnings: SteamCatalogBlocker[];
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * Linux 缺少 Docker 游戏环境时的原生回落确认。
 * 只说明运行库责任并触发当前节点的原生复查；取消或关闭不会切换方式、也不会进入下一步。
 */
export function NativeFallbackDialog({
  visible,
  nodeName,
  warnings,
  busy,
  error,
  onCancel,
  onConfirm,
}: NativeFallbackDialogProps) {
  return (
    <Modal
      visible={visible}
      title="确认改用 Linux 原生运行"
      width={600}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
      bodyStyle={{ maxHeight: 'calc(100vh - 260px)', overflowY: 'auto', overscrollBehavior: 'contain' }}
      maskClosable={false}
      closable={!busy}
      closeOnEsc={!busy}
      onCancel={() => {
        if (!busy) {
          onCancel();
        }
      }}
      footer={
        <div className={styles.dialogFooter}>
          <span className={pageStyles.fieldDesc}>取消不会切换运行方式，也不会进入下一步。</span>
          <Button onClick={onCancel} disabled={busy}>
            取消
          </Button>
          <Button type="primary" theme="solid" loading={busy} onClick={onConfirm}>
            确认并复查原生环境
          </Button>
        </div>
      }
    >
      <div className={styles.nativeConfirmBody}>
        <p className={styles.nativeConfirmLead}>
          当前节点「{nodeName}」未找到可用的 Docker 或 Steam Games 镜像。继续将改用该节点的 Linux
          原生运行方式（SteamCMD 与 PTY），不经过 Docker 容器。
        </p>
        <InlineNotice
          type="warning"
          title="原生运行需自行补齐游戏运行库"
          description="不使用 Docker 时，容器内预置的游戏运行库不会自动提供。你需要自行补齐游戏运行库，否则游戏可能启动失败。"
        />
        <p className={styles.nativeConfirmNote}>
          确认后将对当前节点重新检查 SteamCMD 安装与插件配置路径；若缺失、无效或需要探测，需按页面提示处理，环境就绪后才能开始部署。
        </p>
        {warnings.length === 0 ? null : (
          <InlineNotice
            type="info"
            title="节点给出的环境提醒"
            description={
              <div className={styles.blockerList}>
                {warnings.map((warning) => (
                  <p key={`${warning.code}:${warning.message}`}>
                    <span className={pageStyles.mono}>
                      {(warning.code ?? '').trim() === '' ? '未给出代码' : warning.code}
                    </span>
                    {' · '}
                    {(warning.message ?? '').trim() === '' ? '节点没有给出说明' : warning.message}
                  </p>
                ))}
              </div>
            }
          />
        )}
        {error === null ? null : (
          <InlineNotice
            type="danger"
            title="原生环境复查失败"
            description={`${error} 可重试，或取消并留在当前步骤。`}
          />
        )}
      </div>
    </Modal>
  );
}
