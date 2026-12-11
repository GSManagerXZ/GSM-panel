import { useMemo, useRef, useState } from 'react';
import { Button, Tag, Tooltip } from '@douyinfe/semi-ui';
import { IconCopy, IconLink } from '@douyinfe/semi-icons';
import type { InstanceConnection } from '../../../api/instances';
import { copyWithNotice } from '../../../lib/clipboard';
import { connectionAddress, connectionStateNote, protocolsLabel } from '../portModel';
import { InfoHint } from './InfoHint';
import styles from './detail.module.css';

interface ConnectionAddressesProps {
  /** 后端按已保存分配生成的地址；没有分配时不渲染本区 */
  connections: InstanceConnection[] | undefined;
  /** 运行事实；只用于说明是否可能可连接，不参与地址拼接 */
  state: string;
}

/**
 * 实例连接地址：终端上方（无终端时同一位置）一条紧凑清单。
 * 地址只来自面板保存的端口归属；停机或节点离线时照常显示，但不声称当前可连接。
 */
export function ConnectionAddresses({ connections, state }: ConnectionAddressesProps) {
  const [copyStatus, setCopyStatus] = useState('');
  const rowRefs = useRef<Array<HTMLElement | null>>([]);
  const browserHost = typeof window === 'undefined' ? '' : window.location.hostname;

  const rows = useMemo(
    () =>
      (connections ?? []).map((connection, index) => ({
        connection,
        text: connectionAddress(connection, browserHost),
        key: `${connection.port}:${(connection.protocols ?? []).join('+')}:${index}`,
      })),
    [connections, browserHost],
  );

  if (rows.length === 0) {
    return null;
  }

  const note = connectionStateNote(state).text;

  const copy = async (index: number, address: string) => {
    const message = await copyWithNotice(address, '连接地址', rowRefs.current[index] ?? null);
    setCopyStatus(message);
  };

  return (
    <section className={styles.connections} aria-label="实例连接地址">
      <div className={styles.connectionsHead}>
        <span className={styles.connectionsIcon} aria-hidden="true">
          <IconLink />
        </span>
        <h2 className={styles.connectionsTitle}>连接地址</h2>
        <span className={styles.connectionsMeta}>{rows.length} 个端口</span>
        <InfoHint
          label="连接地址说明"
          content="主机优先取节点设置的对外显示地址，其次取节点接入地址的主机；节点地址是回环地址时使用浏览器访问面板的主机名。地址只追加分配端口，不加管理端口或协议前缀，IPv6 使用方括号。"
        />
      </div>

      <ul className={styles.connectionList}>
        {rows.map(({ connection, text, key }, index) => (
          <li className={styles.connectionRow} key={key}>
            <div className={styles.connectionMain}>
              <code
                className={`${styles.mono} ${styles.connectionAddress}`}
                ref={(node) => {
                  rowRefs.current[index] = node;
                }}
              >
                {text.missingHost ? `端口 ${connection.port}` : text.address}
              </code>
              {text.missingHost ? (
                <Tag size="small" type="light" color="amber">
                  缺少主机地址
                </Tag>
              ) : null}
              <Tag size="small" type="ghost" color="grey">
                {protocolsLabel(connection.protocols)}
              </Tag>
              {connection.split === true ? (
                <Tag size="small" type="light" color="amber">
                  协议端口已拆分
                </Tag>
              ) : null}
              {connection.purpose === undefined || connection.purpose === '' ? null : (
                <span className={styles.connectionPurpose}>{connection.purpose}</span>
              )}
            </div>
            <Tooltip content="复制连接地址" trigger="hover">
              <Button
                theme="borderless"
                icon={<IconCopy />}
                disabled={text.missingHost}
                aria-label={
                  text.missingHost
                    ? `端口 ${connection.port} 缺少主机地址，无法复制完整连接地址`
                    : `复制连接地址 ${text.address}`
                }
                onClick={() => void copy(index, text.address)}
              />
            </Tooltip>
          </li>
        ))}
      </ul>

      <p className={styles.connectionNote}>{note}</p>
      <p className={styles.connectionStatus} role="status" aria-live="polite">
        {copyStatus}
      </p>
    </section>
  );
}
