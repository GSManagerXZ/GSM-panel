import { useEffect, useRef } from 'react';
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api.js';
import 'monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/ini/ini.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/yaml/yaml.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/shell/shell.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/python/python.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/lua/lua.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/java/java.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/xml/xml.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/html/html.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/css/css.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/markdown/markdown.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/go/go.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/dockerfile/dockerfile.contribution.js';
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';

interface Props {
  initialText: string;
  dark: boolean;
  language: string;
  readOnly: boolean;
  onChange: (text: string) => void;
  onFailure: () => void;
}

export default function MonacoEditor({ initialText, dark, language, readOnly, onChange, onFailure }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const initial = useRef({ text: initialText, language });
  const callback = useRef(onChange);
  callback.current = onChange;
  useEffect(() => {
    if (!host.current) return;
    let instance: monaco.editor.IStandaloneCodeEditor | undefined;
    let model: monaco.editor.ITextModel | undefined;
    try {
      const probe = new EditorWorker();
      probe.terminate();
      (globalThis as typeof globalThis & { MonacoEnvironment?: { getWorker: () => Worker } }).MonacoEnvironment = {
        getWorker: () => {
          const worker = new EditorWorker();
          worker.addEventListener('error', onFailure, { once: true });
          return worker;
        },
      };
      model = monaco.editor.createModel(initial.current.text, initial.current.language);
      instance = monaco.editor.create(host.current, {
        model, automaticLayout: true, minimap: { enabled: false }, wordWrap: 'on', links: false,
        ariaLabel: '文件文本编辑器', scrollBeyondLastLine: false,
      });
      editor.current = instance;
      const listener = instance.onDidChangeModelContent(() => callback.current(model?.getValue(monaco.editor.EndOfLinePreference.TextDefined, true) ?? ''));
      return () => { listener.dispose(); instance?.dispose(); model?.dispose(); editor.current = null; };
    } catch {
      instance?.dispose();
      model?.dispose();
      onFailure();
    }
  }, [onFailure]);
  useEffect(() => { monaco.editor.setTheme(dark ? 'vs-dark' : 'vs'); }, [dark]);
  useEffect(() => { editor.current?.updateOptions({ readOnly }); }, [readOnly]);
  return <div ref={host} style={{ width: '100%', height: '100%', minHeight: 240 }} />;
}
