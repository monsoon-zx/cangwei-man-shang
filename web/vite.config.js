import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';

// 版本号单一来源：仓库根的 VERSION 文件（服务端 /api/version 读的也是它）。
// 原来前端把版本写死在 main.jsx 里（停在 v1.4.0），和后端 v1.12.5 永久脱节，
// 导致「发现新版本就刷新」的判据永远成立 —— 必须让两边同源。
function readVersion() {
  try {
    return fs.readFileSync(new URL('../VERSION', import.meta.url), 'utf8').trim();
  } catch (e) {
    console.warn('[vite] 读不到 ../VERSION，前端版本号降级为 unknown：', e.message);
    return 'v0.0.0-unknown';
  }
}
const APP_VERSION = readVersion();
console.log('[vite] 构建版本 APP_VERSION =', APP_VERSION);

export default defineConfig({
  plugins: [react()],
  define: {
    // 编译期替换成字符串常量，产物里直接内联 'v1.12.6'
    __APP_VERSION__: JSON.stringify(APP_VERSION),
  },
  server: {
    port: 3000,
    proxy: {
      '/api': 'http://localhost:3001',
    },
  },
  build: {
    outDir: 'dist',
    // 每次build生成带hash的文件名，内容变化hash就变化，浏览器自动加载新版本
    rollupOptions: {
      output: {
        entryFileNames: `assets/[name]-[hash].js`,
        chunkFileNames: `assets/[name]-[hash].js`,
        assetFileNames: `assets/[name]-[hash].[ext]`,
      },
    },
  },
});
