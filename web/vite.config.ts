import vue from '@vitejs/plugin-vue';
import { defineConfig, type Plugin } from 'vite';

/**
 * Vant 的图标字体已经内嵌在样式里，但还留了一个阿里 CDN 的备用地址。
 * 去掉它：手机不用再去外网下载，也不会被安全策略拦截报错。
 */
function stripExternalFonts(): Plugin {
  return {
    name: 'strip-external-fonts',
    generateBundle(_opts, bundle) {
      for (const file of Object.values(bundle)) {
        if (file.type === 'asset' && file.fileName.endsWith('.css') && typeof file.source === 'string') {
          file.source = file.source.replace(/,\s*url\((?:https?:)?\/\/at\.alicdn\.com\/[^)]*\)\s*format\("woff"\)/g, '');
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [vue(), stripExternalFonts()],
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    chunkSizeWarningLimit: 800,
  },
  server: {
    // 本地开发时，把 /api 转给本机的后端
    proxy: { '/api': 'http://127.0.0.1:3000' },
  },
});
