import { Banner, Descriptions, Tag, Typography } from '@douyinfe/semi-ui';
import { IconInfoCircle } from '@douyinfe/semi-icons';
import type { AuxiliaryComponent, InspectionResult, NodeComponent } from '../../api/systemUpgrade';
import {
  componentKindLabel,
  componentKindTone,
  dependencyText,
  manifestVersionText,
  panelCompatibilityMeta,
  platformLabel,
  schemaText,
  signatureMeta,
  textOr,
  upgradeableMeta,
} from '../../lib/systemUpgrade';
import pageStyles from '../page.module.css';
import styles from './upgrade.module.css';

type ListedComponent = NodeComponent | AuxiliaryComponent;

function ComponentList({ components }: { components: ListedComponent[] }) {
  return (
    <ul className={styles.componentList}>
      {components.map((component) => (
        <li key={`${component.kind}:${component.id}`} className={styles.componentItem}>
          <div className={styles.componentHead}>
            <Tag size="small" color={componentKindTone(component.kind)}>
              {componentKindLabel(component.kind)}
            </Tag>
            <span className={pageStyles.mono}>{textOr(component.id)}</span>
            <span className={styles.componentVersion}>版本 {textOr(component.version)}</span>
          </div>
          <p className={styles.componentDeps}>依赖：{dependencyText(component.dependencies)}</p>
        </li>
      ))}
    </ul>
  );
}

/**
 * 分析成功后的结构化预览。
 * 只显示包内声明与当前面板的对照；节点只作展示并明确标注未验证，页面不提供执行升级的入口。
 */
export function InspectionPreview({ result }: { result: InspectionResult }) {
  const signature = signatureMeta(result.signatureStatus ?? '');
  const upgradeable = upgradeableMeta(result.upgradeable === true);
  const sha256 = (result.archiveSha256 ?? '').trim();
  const panel = result.panel ?? undefined;
  const panelCompatibility = panel === undefined ? undefined : panelCompatibilityMeta(panel.compatible === true);
  const mismatches = panel?.mismatches ?? [];
  const nodeComponents = result.nodeComponents ?? [];
  const auxiliaryComponents = result.auxiliaryComponents ?? [];

  const packageFacts = [
    { key: '目标系统', value: platformLabel(result.targetOS ?? '') },
    {
      key: '目标架构',
      value: <span className={pageStyles.mono}>{textOr(result.targetArch)}</span>,
    },
    {
      key: '清单版本',
      value: <span className={pageStyles.mono}>{manifestVersionText(result.manifestVersion)}</span>,
    },
    {
      key: '整包 SHA-256',
      value: (
        <span className={`${pageStyles.mono} ${pageStyles.wrapAny}`} title={sha256 === '' ? undefined : sha256}>
          {sha256 === '' ? '未返回' : sha256}
        </span>
      ),
    },
    {
      key: '签名状态',
      value: (
        <div className={styles.factValue}>
          <Tag size="small" color={signature.tone}>
            {signature.label}
          </Tag>
          <span className={styles.factNote}>{signature.description}</span>
        </div>
      ),
    },
  ];

  const panelFacts = [
    {
      key: '包内面板',
      value: (
        <span>
          版本 <span className={pageStyles.mono}>{textOr(panel?.version)}</span>
          {' · schema '}
          <span className={pageStyles.mono}>{schemaText(panel?.panelSchema ?? Number.NaN)}</span>
        </span>
      ),
    },
    {
      key: '当前面板',
      value: (
        <span>
          版本 <span className={pageStyles.mono}>{textOr(panel?.currentVersion)}</span>
          {' · schema '}
          <span className={pageStyles.mono}>{schemaText(panel?.currentSchema ?? Number.NaN)}</span>
          {' · '}
          {platformLabel(panel?.currentOS ?? '')} / <span className={pageStyles.mono}>{textOr(panel?.currentArch)}</span>
        </span>
      ),
    },
    {
      key: '不一致项',
      value:
        mismatches.length > 0 ? (
          <ul className={styles.mismatchList}>
            {mismatches.map((item, index) => (
              <li key={`${index}:${item}`}>{textOr(item, '接口返回了空的不一致项')}</li>
            ))}
          </ul>
        ) : panel?.compatible === true ? (
          <span className={styles.factNote}>接口未报告不一致项。</span>
        ) : (
          <span className={styles.factNote}>接口没有给出具体不一致项。</span>
        ),
    },
  ];

  return (
    <section className={`${styles.panel} ${styles.resultPanel}`} aria-labelledby="upgrade-result-title">
      <div className={styles.panelHead}>
        <div className={styles.headText}>
          <Typography.Title heading={5} component="h2" id="upgrade-result-title" className={styles.panelTitle}>
            分析结果
          </Typography.Title>
          <p className={styles.panelMeta}>只读预览。确认应用在下方「面板自升级」中进行。</p>
        </div>
        <Tag color={upgradeable.tone}>{upgradeable.label}</Tag>
      </div>

      {result.upgradeable === true ? (
        <Banner
          type="success"
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          title="校验通过，未执行升级"
          description="面板已完成只读校验，包内至少声明了一个面板、节点程序或插件候选项。若该包通过本机发行公钥验证并与当前平台、schema 相符，可在下方「面板自升级」确认应用；预览本身不会执行升级，也不代表节点组件兼容或可信。"
        />
      ) : (
        <Banner
          type="info"
          fullMode={false}
          bordered
          icon={null}
          closeIcon={null}
          title="分析完成，没有可升级项"
          description="本次只做只读校验，未执行任何安装、替换或重启。包结构有效，但清单里没有面板、节点程序或插件候选项；包无效会显示为分析失败，不会生成这份预览。"
        />
      )}

      <Descriptions align="left" data={packageFacts} />

      <section className={styles.subSection} aria-labelledby="upgrade-panel-title">
        <div className={styles.subHead}>
          <Typography.Title heading={6} component="h3" id="upgrade-panel-title" className={styles.subTitle}>
            面板程序
          </Typography.Title>
          {panelCompatibility === undefined ? (
            <Tag size="small" color="grey">
              包内没有
            </Tag>
          ) : (
            <Tag size="small" color={panelCompatibility.tone}>
              {panelCompatibility.label}
            </Tag>
          )}
        </div>
        {panel === undefined ? (
          <p className={styles.emptyLine}>包内没有面板程序。</p>
        ) : (
          <>
            <Descriptions align="left" data={panelFacts} />
            <p className={styles.note}>
              版本号相同不代表构建相同；相容性只按目标平台与 SQLite schema 判断，版本仅作对照。
            </p>
          </>
        )}
      </section>

      <section className={styles.subSection} aria-labelledby="upgrade-node-title">
        <div className={styles.subHead}>
          <Typography.Title heading={6} component="h3" id="upgrade-node-title" className={styles.subTitle}>
            节点程序与插件
          </Typography.Title>
          {nodeComponents.length > 0 ? (
            <Tag size="small" color="amber">
              未验证兼容性
            </Tag>
          ) : (
            <Tag size="small" color="grey">
              包内没有
            </Tag>
          )}
        </div>
        {nodeComponents.length > 0 ? (
          <>
            <Banner
              type="warning"
              fullMode={false}
              bordered
              icon={null}
              closeIcon={null}
              title="节点管理尚未开放，未验证节点兼容性"
              description="这里只列出包内声明的节点程序、插件与依赖。不能据此认为这些组件可升级或兼容当前节点。"
            />
            <ComponentList components={nodeComponents} />
          </>
        ) : (
          <p className={styles.emptyLine}>包内没有节点程序或插件。</p>
        )}
      </section>

      <section className={styles.subSection} aria-labelledby="upgrade-aux-title">
        <div className={styles.subHead}>
          <Typography.Title heading={6} component="h3" id="upgrade-aux-title" className={styles.subTitle}>
            辅助载荷
          </Typography.Title>
          <Tag size="small" color="grey">
            非独立升级目标
          </Tag>
        </div>
        <p className={styles.note}>调试客户端与 Linux 文件执行器属于节点本机辅助载荷，不是可独立升级的目标。</p>
        {auxiliaryComponents.length > 0 ? (
          <ComponentList components={auxiliaryComponents} />
        ) : (
          <p className={styles.emptyLine}>包内没有辅助载荷。</p>
        )}
      </section>

      <div className={styles.boundary}>
        <IconInfoCircle aria-hidden="true" />
        <span>
          预览不等于升级授权。摘要一致只代表与清单相符，不代表发行源可信；确认应用只交给本机执行器，网页不执行包内程序，也不直接替换文件或重启服务。
        </span>
      </div>
    </section>
  );
}
