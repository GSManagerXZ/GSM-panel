import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Input, Select } from '@douyinfe/semi-ui';
import { IconArrowLeft, IconSearch } from '@douyinfe/semi-icons';
import { InlineNotice } from '../../../../components/InlineNotice';
import {
  joinClassNames,
  useMinecraftTheme,
} from '../../../../components/minecraftTheme/MinecraftThemeContext';
import { useApiResource } from '../../../../hooks/useApiResource';
import { formatBytes } from '../../../../lib/format';
import type { ModApi, ModVersionQuery } from './api';
import {
  COMMON_MINECRAFT_VERSIONS, defaultModVersion, modVersionProblem, targetFolder,
  type Dependency, type Maintenance, type ModFile, type Project, type Release, type Selection,
} from './model';
import styles from './mods.module.css';

interface MarketProps {
  data: Maintenance;
  api: ModApi;
  blocked: string;
  busy: boolean;
  /** 随发行标识一起提交目标 Minecraft 版本；省略时后端取默认版本 */
  install: (selection: Selection & ModVersionQuery) => void;
}

function dependencyText(list?: Dependency[]) {
  return list?.map(item => item.versionId ? `${item.projectId}（${item.versionId}）` : item.projectId).join('、');
}

function Releases({ api, project, data, busy, blocked, install, minecraftVersion }: MarketProps & {
  project: Project; minecraftVersion: string;
}) {
  const load = useCallback(() => api.versions(project, { minecraftVersion }), [api, project, minecraftVersion]);
  const result = useApiResource(load);
  const [release, setRelease] = useState<Release>();
  const [file, setFile] = useState<ModFile>();
  const releaseRef = useRef<HTMLDivElement>(null);
  useEffect(() => { releaseRef.current?.focus(); }, [release, file]);
  const versions = result.data?.versions ?? [];
  if (result.phase === 'loading') return <div role="status">正在核对发行版本和依赖…</div>;
  if (result.error) return <InlineNotice type="danger" description={`读取发行失败：${result.error}。请返回项目列表重试。`} />;
  if (!release) return (
    <>
      {versions.length === 0 && <p role="status">未找到适用于当前服务端和 Minecraft {minecraftVersion} 的发行版本。</p>}
      {versions.map(item => (
        <div key={item.versionId} className={styles.row}>
          <div className={styles.grow}><strong>{item.name}</strong><div>{item.versionId}</div></div>
          <Button aria-label={`查看 ${item.name} 的文件`} onClick={() => setRelease(item)}>查看文件</Button>
        </div>
      ))}
    </>
  );
  return (
    <>
      <div ref={releaseRef} tabIndex={-1} className={styles.line}>
        <strong className={styles.grow}>{release.name}（{release.versionId}）</strong>
        <Button disabled={busy} theme="borderless" onClick={() => { setRelease(undefined); setFile(undefined); }}>更换版本</Button>
      </div>
      {!release.files?.length && <p role="status">该版本没有可选的服务端文件。</p>}
      {(file ? [file] : release.files ?? []).map(item => (
        <div key={item.fileId} className={styles.row}>
          <div className={styles.grow}>
            <strong>{item.name}</strong> · {formatBytes(item.size)}
            <div className={styles.note}>文件编号：{item.fileId}</div>
            {!!item.required?.length && <div>必需依赖：{dependencyText(item.required)}</div>}
            {!!item.conflicts?.length && <div>声明冲突：{dependencyText(item.conflicts)}</div>}
            {!!item.blockers?.length && <InlineNotice type="warning" title="不能安装此文件" description={item.blockers.join('；')} />}
          </div>
          <Button disabled={busy || !!item.blockers?.length || !item.fileId || !release.versionId}
            aria-label={file ? '更换文件' : `选择文件 ${item.name}`}
            onClick={() => setFile(file ? undefined : item)}>{file ? '更换文件' : '选择文件'}</Button>
        </div>
      ))}
      {file && (
        <>
          <InlineNotice type="warning" title={`确认安装到 ${data.folder || targetFolder(data.core) || '服务端目录'}/？`}
            description="第三方 JAR 将在下次启动时执行。请确认信任来源；仅安装所选文件，依赖与开服需手动处理。" />
          <div className={styles.line}>
            <div className={styles.grow}>
              <div>节点 {data.nodeName} <code>{data.nodeId}</code></div>
              <div>实例 {data.instanceName} <code>{data.instanceId}</code></div>
              <div>{project.source} / {project.projectId}</div>
              <div>Minecraft {minecraftVersion}</div>
            </div>
            <Button theme="solid" disabled={busy || !!blocked || !!file.blockers?.length}
              onClick={() => install({ source: project.source, projectId: project.projectId, versionId: release.versionId, fileId: file.fileId, minecraftVersion })}>
              确认安装
            </Button>
          </div>
        </>
      )}
    </>
  );
}

function Results(props: MarketProps & { source: string; query: string; minecraftVersion: string }) {
  const { api, source, query, minecraftVersion, busy } = props;
  const load = useCallback(() => api.search(source, query, { minecraftVersion }), [api, source, query, minecraftVersion]);
  const result = useApiResource(load);
  const [project, setProject] = useState<Project>();
  const projectRef = useRef<HTMLDivElement>(null);
  useEffect(() => { projectRef.current?.focus(); }, [project]);
  const projects = (result.data?.projects ?? []).filter(item => item.source === source && item.projectId);
  if (result.phase === 'loading') return <div role="status">正在搜索官方市场…</div>;
  if (result.error) return <InlineNotice type="danger" description={`搜索失败：${result.error}。请重新搜索。`} />;
  if (project) return (
    <>
      <div ref={projectRef} tabIndex={-1} className={styles.line}>
        <Button theme="borderless" icon={<IconArrowLeft aria-hidden="true" />} disabled={busy} onClick={() => setProject(undefined)}>返回项目</Button>
        <strong className={styles.grow}>{project.title}（{project.projectId}）</strong>
      </div>
      <Releases {...props} project={project} />
    </>
  );
  return (
    <>
      {!projects.length && <div role="status">未找到适用于当前服务端和 Minecraft {minecraftVersion} 的项目，请更换关键词或版本。</div>}
      {projects.map(item => (
        <div key={item.projectId} className={styles.row}>
          <div className={styles.grow}>
            <strong>{item.title}</strong> · {item.projectId}
            <div className={styles.note}>{item.description}</div>
          </div>
          <Button aria-label={`查看 ${item.title} 的发行版本`} onClick={() => setProject(item)}>查看版本</Button>
        </div>
      ))}
    </>
  );
}

export function ModMarket(props: MarketProps) {
  const { data, busy } = props;
  const mc = useMinecraftTheme();
  const sources = (data.sources ?? []).filter(source => source === 'modrinth' || source === 'curseforge');
  const [source, setSource] = useState(() => sources.includes('modrinth') ? 'modrinth' : sources[0]);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState(0);
  // 预检带回的默认版本自动回填；用户的手动选择只在当时的默认版本下生效，预检刷新出新的默认版本后重新回填。
  const fallback = defaultModVersion(data);
  const [override, setOverride] = useState<{ fallback: string; value: string }>();
  const version = override?.fallback === fallback ? override.value : fallback;
  const problem = modVersionProblem(version);
  const folder = data.folder || targetFolder(data.core);
  const options = useMemo(() => {
    const common = COMMON_MINECRAFT_VERSIONS.map(item => ({ value: item, label: item }));
    return version && !common.some(item => item.value === version) ? [{ value: version, label: version }, ...common] : common;
  }, [version]);
  if (!source) return <InlineNotice type="warning" description="没有可用的官方市场，请检查面板配置后重新核对。" />;
  return (
    <section className={joinClassNames(styles.stack, mc.active && styles.mc)} aria-label="官方市场">
      <div className={styles.line}>
        <strong>官方市场</strong>
        {sources.map(item => <Button key={item} disabled={busy} aria-pressed={source === item}
          theme={source === item ? 'light' : 'borderless'} type={source === item ? 'primary' : 'tertiary'}
          onClick={() => { setSource(item); setSearch(0); }}>{item === 'modrinth' ? 'Modrinth' : 'CurseForge'}</Button>)}
        {!sources.includes('curseforge') && <span className={styles.note}>未配置 CurseForge 官方授权</span>}
      </div>
      <div className={styles.line}>
        <div className={styles.grow}>
          <span className={styles.note}>目标 Minecraft 版本{folder && ` · 安装到 ${folder}/`}</span>
          <Select aria-label="目标 Minecraft 版本" style={{ width: '100%' }} filter allowCreate showClear
            dropdownClassName={mc.active ? mc.dropdownClass : undefined}
            value={version || undefined} optionList={options} disabled={busy}
            placeholder={data.build ? '选择或输入其他 Minecraft 版本' : '选择或输入目标 Minecraft 版本'}
            emptyContent="没有匹配的常用版本；继续输入完整版本号即可"
            onChange={next => setOverride({ fallback, value: String(next ?? '').trim() })} />
        </div>
      </div>
      {problem && <InlineNotice type="warning" description={problem} />}
      <form className={styles.line} onSubmit={event => {
        event.preventDefault();
        if (!busy && !problem && query.trim()) setSearch(prev => prev + 1);
      }}>
        <div className={styles.grow}>
          <Input value={query} disabled={busy || !!problem} aria-label="市场搜索关键词" name="query" autoComplete="off"
            placeholder={folder === 'plugins' ? '搜索服务端插件…' : '搜索服务端模组…'}
            onChange={value => { setQuery(value); setSearch(0); }} />
        </div>
        <Button htmlType="submit" icon={<IconSearch aria-hidden="true" />} disabled={busy || !!problem || !query.trim()}>搜索</Button>
      </form>
      {search > 0 && !problem && <Results key={`${search}|${version}`} {...props} source={source} query={query.trim()} minecraftVersion={version} />}
    </section>
  );
}
