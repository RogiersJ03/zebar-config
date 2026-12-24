import { defineConfig } from 'vite';
import solid from 'vite-plugin-solid';

export default defineConfig({
  base: './',
  plugins: [solid()],
  build: {
    license: { fileName: 'third-party-licenses.md' },
    rollupOptions: {
      input: ['glazewm.html', 'calendar.html', 'github.html', 'azure-devops.html', 'health.html', 'media.html'],
    },
  },
});
