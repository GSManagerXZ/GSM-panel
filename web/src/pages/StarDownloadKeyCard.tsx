import { useCallback, useEffect, useState } from 'react';
import { Button, Card, Input, Tag, Typography } from '@douyinfe/semi-ui';
import { IconExternalOpen } from '@douyinfe/semi-icons';
import { starDownloadKeyApi } from '../api/environments';
import { InlineNotice } from '../components/InlineNotice';
import { ToastNotice } from '../components/ToastNotice';
import { messageOf } from '../lib/format';
import styles from './page.module.css';

/**
 * 星辰加速 Key 的获取页：固定使用用户提供的原地址，原样保留查询参数。
 * 该常量不拼接激活码、现有 Key 或其他用户输入；用户点击只在新标签页打开这一地址。
 */
const STAR_DOWNLOAD_KEY_ACQUIRE_URL =
  'https://afdian.com/item/cb614b5abd6811f189d95254001e7c00?utm_source=copylink&utm_medium=link';

type Tone = 'success' | 'warning' | 'danger';

interface Notice {
  tone: Tone;
  text: string;
}

/**
 * 面板级星辰加速源：只写保存/替换/清除，GET 仅返回是否配置。
 * Key 不预填、不回显、不进入浏览器存储；保存不在线校验，也不代表专用通道已验证。
 */
export function StarDownloadKeyCard() {
  const [configured, setConfigured] = useState<boolean | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [actionError, setActionError] = useState<string | undefined>(undefined);

  const loadStatus = useCallback(async () => {
    try {
      const status = await starDownloadKeyApi.status();
      setConfigured(status.configured === true);
      setLoadError(undefined);
    } catch (error: unknown) {
      setLoadError(messageOf(error));
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const save = async () => {
    const key = value.trim();
    if (key === '' || saving) {
      return;
    }
    setSaving(true);
    setActionError(undefined);
    setNotice(null);
    try {
      const status = await starDownloadKeyApi.save(key);
      setConfigured(status.configured === true);
      // 保存成功后立即清空输入：Key 不回填，也不再留在页面状态里
      setValue('');
      setConfirmClear(false);
      setNotice({
        tone: 'success',
        text: '已保存星辰加速 Key（未在线校验）。它只用于目标节点上的星辰 JDK 下载；会话被拒绝或加速不可用时仍走同源公开通道。',
      });
    } catch (error: unknown) {
      // 回执丢失时请求可能已经在后端生效，不承诺旧值未被覆盖；只刷新只读状态且不自动重发
      setActionError(
        `保存失败：${messageOf(error)}。本次请求可能已在后端生效但回执丢失；页面不会自动重发，已刷新配置状态，请以当前状态与刷新结果为准。`,
      );
      void loadStatus();
    } finally {
      setSaving(false);
    }
  };

  const clear = async () => {
    if (clearing) {
      return;
    }
    setClearing(true);
    setActionError(undefined);
    setNotice(null);
    try {
      await starDownloadKeyApi.clear();
      setConfigured(false);
      setConfirmClear(false);
      setValue('');
      setNotice({
        tone: 'success',
        text: '已清除星辰加速 Key。尚未取得凭据的新下载会走同源公开通道；已建立的外部会话不随之撤回。',
      });
    } catch (error: unknown) {
      setActionError(
        `清除失败：${messageOf(error)}。本次请求可能已在后端生效但回执丢失；页面不会自动重发，已刷新配置状态，请以刷新结果为准。`,
      );
      void loadStatus();
    } finally {
      setClearing(false);
    }
  };

  const statusLabel =
    configured === undefined ? (loadError === undefined ? '读取中' : '未读取') : configured ? '已配置' : '未配置';
  const statusTone = configured === true ? 'green' : configured === false ? 'grey' : 'amber';
  const plaintext = typeof window !== 'undefined' && window.location.protocol === 'http:';

  return (
    <Card
      className={styles.card}
      title="星辰加速源"
      headerExtraContent={
        <Tag size="small" type="light" color={statusTone}>
          {statusLabel}
        </Tag>
      }
    >
      {notice === null ? null : (
        <ToastNotice type={notice.tone} theme="light" description={notice.text} onClose={() => setNotice(null)} />
      )}

      <p className={styles.note}>
        面板级单一 Key，只用于目标节点上的星辰全球下载源。保存即替换现有值，不在线校验，也无法回读；
        「已配置」只表示后端持有凭据，不代表专用通道已经验证。节点每次安装时经面板后端把 Key 一次性交给该节点本次任务。
      </p>

      {loadError === undefined ? null : (
        <InlineNotice
          type="danger"
          title="读取星辰加速源状态失败"
          description={`${loadError}；下方仍可保存或清除，但当前配置状态未知，请刷新核对。`}
        />
      )}

      {actionError === undefined ? null : (
        <InlineNotice type="danger" title="操作未完成" description={actionError} />
      )}

      {plaintext ? (
        <InlineNotice
          type="warning"
          title="当前页面使用 HTTP"
          description="Key 会以明文经过网络传输。HTTP 面板可正常使用，但保存凭据时请尽量使用 HTTPS 或本机回环访问。"
        />
      ) : null}

      <div className={styles.filterField}>
        <label className={styles.filterLabel} htmlFor="star-download-key">
          星辰加速 Key（保存后不再显示）
        </label>
        <div className={styles.codeRow}>
          <Input
            id="star-download-key"
            mode="password"
            value={value}
            autoComplete="new-password"
            spellCheck={false}
            disabled={saving || clearing}
            placeholder={configured === true ? '输入新的 Key 以替换现有配置' : '粘贴星辰加速 Key'}
            aria-describedby="star-download-key-help"
            style={{ flex: '1 1 240px', minWidth: 0 }}
            onChange={(next) => setValue(next)}
            onEnterPress={() => void save()}
          />
          <Button
            theme="solid"
            type="primary"
            loading={saving}
            disabled={value.trim() === '' || clearing}
            onClick={() => void save()}
          >
            {configured === true ? '替换 Key' : '保存 Key'}
          </Button>
          {configured === true || (configured === undefined && loadError !== undefined) ? (
            confirmClear ? (
              <>
                <Button theme="solid" type="danger" loading={clearing} onClick={() => void clear()}>
                  确认清除
                </Button>
                <Button disabled={clearing} onClick={() => setConfirmClear(false)}>
                  取消
                </Button>
              </>
            ) : (
              <Button disabled={saving} onClick={() => setConfirmClear(true)}>
                清除 Key
              </Button>
            )
          ) : null}
        </div>
        <p className={styles.note} id="star-download-key-help">
          输入框不预填、不回填，也不会写入浏览器存储；清除只影响之后尚未取得凭据的下载。没有 Key、会话被拒绝或加速不可用时，
          星辰下载会使用同源公开通道，并在操作里报告实际通道；公开下载也失败时如实报失败，不改用其他发行方。
        </p>
        <div className={styles.keyAcquireRow}>
          <Typography.Text
            link={{
              href: STAR_DOWNLOAD_KEY_ACQUIRE_URL,
              target: '_blank',
              rel: 'noopener noreferrer',
            }}
            icon={<IconExternalOpen />}
            size="small"
          >
            获取星辰加速 Key
          </Typography.Text>
          <span className={styles.note}>新标签页打开爱发电；链接固定，不会带入当前 Key 或激活码。</span>
        </div>
      </div>
    </Card>
  );
}
