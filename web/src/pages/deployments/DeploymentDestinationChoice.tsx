import { Radio, RadioGroup } from '@douyinfe/semi-ui';

export type DeploymentDestination = 'instance' | 'template';

/** 部署前二选一：默认创建实例，模板只写模板目录，不创建实例。 */
export function DeploymentDestinationChoice({
  value,
  onChange,
  disabled,
}: {
  value: DeploymentDestination;
  onChange: (next: DeploymentDestination) => void;
  disabled?: boolean;
}) {
  return (
    <div>
      <span style={{ display: 'block', marginBottom: 6, fontWeight: 500 }}>部署目的地</span>
      <RadioGroup
        type="button"
        value={value}
        disabled={disabled}
        aria-label="选择部署目的地"
        onChange={(event) => onChange(String(event.target.value) === 'template' ? 'template' : 'instance')}
      >
        <Radio value="instance">创建实例（默认）</Radio>
        <Radio value="template">仅创建为模板</Radio>
      </RadioGroup>
      <p style={{ color: 'var(--semi-color-text-2)', fontSize: 13, margin: '6px 0 0' }}>
        {value === 'template'
          ? '下载内容和解析后的运行规格写入该节点新建的模板独占目录，不占用实例名、工作目录或宿主端口；成功回执只返回模板编号。'
          : '部署完成后创建实例并保持停止；不会同时创建实例模板。'}
      </p>
    </div>
  );
}
