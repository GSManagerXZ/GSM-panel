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
import { nodeAgentIncluded } from '../../lib/systemUpgradeNode';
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
  const agentIncluded = nodeAgentIncluded(result);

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
          <p className={styles.panelMeta}>只读预览。面板与节点在下方分别确认，互不捆绑。</p>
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
          description="面板已完成只读校验，包内至少声明了一个面板、节点程序或插件候选项。面板升级在「面板自升级」独立确认；包内含 gsm-agent 时，节点升级在「节点 Agent 升级」独立确认。预览本身不会执行升级，节点是否可选由后端逐台判断。"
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
          {agentIncluded ? (
            <Tag size="small" color="blue">
              含 Agent 本体
            </Tag>
          ) : (
            <Tag size="small" color="grey">
              无 Agent 本体
            </Tag>
          )}
        </div>
        {nodeComponents.length > 0 ? (
          <>
            <Banner
              type={agentIncluded ? 'info' : 'warning'}
              fullMode={false}
              bordered
              icon={null}
              closeIcon={null}
              title={agentIncluded ? '可在下方选择节点' : '本次不提供节点升级'}
              description={
                agentIncluded
                  ? '包内包含 gsm-agent。分析成功后可在下方「节点 Agent 升级」选择节点；是否可选由后端按节点身份、在线状态、OS/架构及节点包策略逐台判断，页面不会自动选中。'
                  : '包内没有 gsm-agent，节点升级入口不会开放；只含插件或辅助载荷不会产生 Agent 升级动作。'
              }
            />
            <ComponentList components={nodeComponents} />
            <p className={styles.note}>
              节点组件版本只作对照；实际升级由节点按自己的包策略与执行器执行。本次节点升级只更新 Agent 本体，不更新插件。
            </p>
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
          预览不等于升级授权。摘要一致只代表与清单相符，不代表发行源可信；面板升级只交给本机执行器，节点升级由节点自己的执行器处理。网页不执行包内程序，也不直接替换文件或重启服务；面板与节点分别确认，互不捆绑。
        </span>
      </div>
    </section>
  );
}
