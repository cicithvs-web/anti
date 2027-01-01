import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return;
          // Biarkan seluruh dependensi internal mermaid (termasuk nested katex) tetap berada di chunk lazy mermaid
          if (id.includes('/node_modules/mermaid/') || id.includes('/node_modules/@mermaid-js/')) return;
          if (/\/node_modules\/(react|react-dom|scheduler)\//.test(id)) {
            return 'vendor-react';
          }
          if (/\/node_modules\/lucide-react\//.test(id)) {
            return 'vendor-icons';
          }
          if (/\/node_modules\/katex\//.test(id)) {
            return 'vendor-katex';
          }
          if (/\/node_modules\/(highlight\.js|lowlight)\//.test(id)) {
            return 'vendor-highlight';
          }
          if (/\/node_modules\/(react-markdown|remark-|rehype-|unified|micromark|mdast-|hast-|unist-|vfile|property-information|space-separated-tokens|comma-separated-tokens|decode-named-character-reference|character-entities)/.test(id)) {
            return 'vendor-markdown';
          }
        },
      },
    },
  },
  server: { host: '0.0.0.0', port: 5173, allowedHosts: true },
  preview: { host: '0.0.0.0', port: 4173, allowedHosts: true },
});
