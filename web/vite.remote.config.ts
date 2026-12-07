import react from '@vitejs/plugin-react';
import { federation } from '@module-federation/vite';
import { defineConfig } from 'vite';

/**
 * 随包框架验证 Remote。
 * 产物固定为 /remote/remoteEntry.js，base 与部署路径一致，运行时由宿主用
 * document.baseURI 解析为同源地址，不使用 CDN。
 */
export default defineConfig({
  base: '/remote/',
  // 宿主 public/ 只属于宿主（当前是 logo 与 favicon）；Remote 不需要静态资源，
  // 关掉后不会再把它们复制进 dist/remote，产物顶层仍只有 remoteEntry.js 与 assets/。
  publicDir: false,
  plugins: [
    react(),
    federation({
      name: 'gsm_verify_remote',
      filename: 'remoteEntry.js',
      exposes: {
        './Remote': './src/remote/index.ts',
      },
      shared: {
        // react 必须 eager：远程 chunk 求值期就要用到 react/jsx-runtime
        react: { singleton: true, eager: true, requiredVersion: '19.3.1' },
        'react-dom': { singleton: true, eager: true, requiredVersion: '19.3.1' },
        '@douyinfe/semi-ui': { singleton: true, requiredVersion: '2.105.2' },
        '@douyinfe/semi-icons': { singleton: true, requiredVersion: '2.105.2' },
      },
      manifest: false,
      // 宿主用自己维护的 contract.ts 校验 Remote，不需要 @mf-types 声明包；
      // 生成它会往 dist/remote 写入 @mf-types/、@mf-types.zip 与 @mf-types.d.ts。
      dts: false,
    }),
  ],
  server: {
    port: 5174,
    strictPort: true,
    cors: true,
  },
  build: {
    target: 'esnext',
    outDir: 'dist/remote',
    emptyOutDir: true,
    sourcemap: false,
    // 空输入：remoteEntry 与暴露模块都由 federation 插件产出，本身不需要应用入口。
    // 不写 input 会回退到宿主 index.html（整个宿主壳层会被再打包一份进 dist/remote）；
    // 写占位 HTML/TS 入口则会多出构建辅助文件，并在解析器里留下未完成的入口模块。
    rollupOptions: {
      input: [],
    },
  },
});
