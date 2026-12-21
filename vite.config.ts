/**
 * 网页客户端的构建链（Vue 迁移期）。
 *
 * 产物写回 src/web/vue/，仍由现有的静态文件服务读盘、gzip、算 ETag，
 * 所以服务端逻辑与 npm 打包规则都不用改。发布包只带构建结果，使用者不需要自己 build。
 *
 * base 必须与 vue-loader.js 里的相对路径对得上：/play/assets/vue/。
 */
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import manifest from './package.json' with { type: 'json' };

export default defineConfig({
  plugins: [vue({
    features: {
      componentIdGenerator: (path, source, production, hash) => hash(path + (production ? source.replace(/\r\n/g, '\n') : '')),
    },
  }), {
    name: 'parlor-client-boundary',
    moduleParsed({ id }) {
      if (/\/src\/(?:(?:gateway|shared-games|local-server)\/|.*(?:-table|doudizhu-bot)\.ts$)/.test(id.replaceAll('\\', '/'))) {
        this.error('网页意外依赖服务端模块 ' + id);
      }
    },
  }, {
    name: 'parlor-versioned-entry',
    // 分包与 vue-loader.js 要引用同一入口 URL，否则浏览器会执行两次 main.js。
    renderChunk(code, chunk) {
      if (!chunk.imports.includes('main.js')) return null;
      const entryUrl = JSON.stringify('./main.js?v=' + encodeURIComponent(manifest.version));
      return {
        code: code.replace(/(\b(?:from|import)\s*)(["'])\.\/main\.js\2/g, (_, keyword: string) => keyword + entryUrl),
        map: null,
      };
    },
  }],
  base: '/play/assets/vue/',
  build: {
    outDir: 'src/web/vue',
    emptyOutDir: true,
    target: 'es2022',
    // 页面 CSP 是 script-src 'self' / style-src 'self'：产物里不能出现内联脚本、内联样式或 eval。
    cssCodeSplit: false,
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: 'web-src/main.ts',
      output: {
        entryFileNames: 'main.js',
        chunkFileNames: 'chunk-[hash].js',
        assetFileNames: 'vue-[name][extname]',
      },
    },
  },
  define: {
    // 只写 <script setup>，用不到 Options API；关掉能少一截运行时。
    __VUE_OPTIONS_API__: 'false',
    __VUE_PROD_DEVTOOLS__: 'false',
    __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
  },
});
