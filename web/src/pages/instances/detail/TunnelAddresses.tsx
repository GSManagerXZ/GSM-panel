import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Tag, Tooltip } from '@douyinfe/semi-ui';
import { IconCopy, IconGlobe } from '@douyinfe/semi-icons';
import { tunnelsApi } from '../../../api/tunnels';
import { useApiResource } from '../../../hooks/useApiResource';
import { copyWithNotice } from '../../../lib/clipboard';
import { protocolLabel, tunnelEndpoint } from '../../tunnels/model';
import { InfoHint } from './InfoHint';
import styles from './detail.module.css';

interface TunnelAddressesProps {
  instanceId: string;
  /** 详情每次刷新后的时间戳；变化时重新读取隧道地址，读取期间保留旧列表不跳动 */
  refreshKey?: number | string;
}

/**
 * 实例顶部「内网穿透公网地址」：与既有直连连接地址并列追加，不覆盖已保存端口生成的直连地址。
 * 只展示节点核对为在线（state=online）且后端返回 endpoint 的隧道；读取失败或没有在线隧道时不渲染。
 */
export function TunnelAddresses({ instanceId, refreshKey = 0 }: TunnelAddressesProps) {
  const load = useCallback(() => tunnelsApi.listForInstance(instanceId), [instanceId]);
  const resource = useApiResource(load, instanceId);
  const reload = resource.reload;
  const lastRefreshKey = useRef(refreshKey);
  const [copyStatus, setCopyStatus] = useState<Record<string, string>>({});
  const addressRefs = useRef(new Map<string, HTMLElement | null>());

  useEffect(() => {
    if (lastRefreshKey.current !== refreshKey) {
      lastRefreshKey.current = refreshKey;
      reload();
    }
  }, [refreshKey, reload]);

  const tunnels = resource.dataKey === instanceId ? resource.data?.tunnels : undefined;
  const rows = useMemo(
    () =>
      (tunnels ?? [])
        .map((tunnel) => ({ tunnel, endpoint: tunnelEndpoint(tunnel) }))
        .filter((row) => row.endpoint !== ''),
    [tunnels],
  );

  // 读取失败时不沿用上次在线地址；节点离线由详情页整体收起内容区
  if (resource.phase === 'error' || rows.length === 0) {
    return null;
  }

  const copy = async (id: string, endpoint: string) => {
    const message = await copyWithNotice(
      endpoint,
      '内网穿透公网地址',
      addressRefs.current.get(id) ?? null,
    );
    setCopyStatus((previous) => ({ ...previous, [id]: message }));
  };

  return (
    <section className={styles.connections} aria-label="内网穿透公网地址">
      <div className={styles.connectionsHead}>
        <span className={styles.connectionsIcon} aria-hidden="true">
          <IconGlobe />
        </span>
        <h2 className={styles.connectionsTitle}>内网穿透公网地址</h2>
        <span className={styles.connectionsMeta}>{rows.length} 条在线隧道</span>
        <InfoHint
          label="内网穿透公网地址说明"
          content="只展示节点最近一次核对为在线的隧道公网地址（由自备 Frps 提供），与上方实例直连地址分开呈现。在线表示 Frps 已注册该代理，不保证游戏已在监听或防火墙已放行。"
        />
      </div>

      <ul className={styles.connectionList}>
        {rows.map(({ tunnel, endpoint }) => (
          <li className={styles.connectionRow} key={tunnel.id}>
            <div className={styles.connectionMain}>
              <code
                className={`${styles.mono} ${styles.connectionAddress}`}
                ref={(node) => {
                  if (node === null) {
                    addressRefs.current.delete(tunnel.id);
                  } else {
                    addressRefs.current.set(tunnel.id, node);
                  }
                }}
              >
                {endpoint}
              </code>
              <Tag size="small" type="ghost" color="grey">
                {protocolLabel(tunnel.protocol)}
              </Tag>
              <span className={styles.connectionPurpose}>
                内网穿透 · {tunnel.targetName || tunnel.targetId}
              </span>
            </div>
            <Tooltip content="复制内网穿透公网地址" trigger="hover">
              <Button
                theme="borderless"
                icon={<IconCopy />}
                aria-label={`复制内网穿透公网地址 ${endpoint}`}
                onClick={() => void copy(tunnel.id, endpoint)}
              />
            </Tooltip>
            {copyStatus[tunnel.id] === undefined ? null : (
              <p className={styles.connectionStatus} role="status" aria-live="polite">
                {copyStatus[tunnel.id]}
              </p>
            )}
          </li>
        ))}
      </ul>

      <p className={styles.connectionNote}>
        仅显示已核实在线的隧道公网地址；原有直连地址仍按已保存的端口分配单独列出，不因隧道在离线而被替换。
      </p>
    </section>
  );
}
