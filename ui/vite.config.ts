import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * 构建后补写空 `dist/.gitkeep`
 * 保持 `ui/dist` 目录存在供 `rust-embed` 与 Tauri 定位
 */
function preserveDistGitkeep(): Plugin {
  return {
    name: 'preserve-dist-gitkeep',
    apply: 'build',
    closeBundle() {
      const distDir = path.resolve(__dirname, 'dist');
      mkdirSync(distDir, { recursive: true });
      writeFileSync(path.join(distDir, '.gitkeep'), '', 'utf8');
    },
  };
}

export default defineConfig({
  base: '/ui/',
  plugins: [react(), tailwindcss(), preserveDistGitkeep()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:18765',
      '/health': 'http://127.0.0.1:18765',
      '/gateway': 'http://127.0.0.1:18765',
    },
  },
});
