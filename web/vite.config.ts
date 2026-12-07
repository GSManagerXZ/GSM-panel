import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/**
 * 开发模式把已构建的 Remote（dist/remote）按 /remote/ 前缀提供给宿主。
 * 生产由 Go 后端直接把 web/dist 作为静态目录，路径一致，无需额外服务。
 */
function serveBuiltRemote(): Plugin {
  const remoteRoot = join(process.cwd(), 'dist', 'remote');
  const contentTypes: Record<string, string> = {
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
  };

  return {
    name: 'gsm-panel-serve-built-remote',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/remote', (req, res, next) => {
        const rawPath = (req.url ?? '/').split('?')[0] ?? '/';
        const relativePath = decodeURIComponent(rawPath);
        const filePath = normalize(join(remoteRoot, relativePath));
        const insideRoot = filePath === remoteRoot || filePath.startsWith(remoteRoot + (process.platform === 'win32' ? '\\' : '/'));
        if (!insideRoot || !existsSync(filePath) || !statSync(filePath).isFile()) {
          next();
          return;
        }
        res.setHeader('Content-Type', contentTypes[extname(filePath)] ?? 'application/octet-stream');
        res.setHeader('Cache-Control', 'no-store');
        createReadStream(filePath).pipe(res);
      });
    },
  };
}

function managedDevReady(): Plugin {
  return {
    name: 'gsm-panel-dev-ready',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__gsm_vite_ready', (req, res) => {
        res.statusCode = req.url === `/${process.pid}` ? 200 : 404;
        res.end();
      });
    },
  };
}

export default defineConfig(({ command }) => {
  const backend = command === 'serve' ? process.env.GSM_PANEL_DEV_BACKEND : undefined;
  return {
    base: '/',
    plugins: [react(), backend ? managedDevReady() : serveBuiltRemote()],
    server: {
      port: 5173,
      strictPort: true,
      // 保留浏览器的 Host/Origin，由 Go 后端做原有同源和会话校验。
      proxy: backend ? {
        '/api/': { target: backend, ws: true },
        '/mcp': backend,
        '/remote/': backend,
      } : undefined,
    },
    build: {
      target: 'esnext',
      outDir: 'dist',
      // Remote 先构建到 dist/remote，宿主构建保留该目录
      emptyOutDir: false,
      sourcemap: false,
    },
  };
});