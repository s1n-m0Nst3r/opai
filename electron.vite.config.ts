import { resolve } from 'path'
import { defineConfig } from 'electron-vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  main: {
    build: {
      target: 'node16',
      rollupOptions: {
        input: {
          index: resolve('src/main/index.ts'),
          'cleanup-worker': resolve('src/main/cleanup-worker.ts')
        }
      }
    }
  },
  preload: { build: { target: 'node16' } },
  renderer: {
    build: { target: 'chrome108', cssTarget: 'chrome108' },
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src')
      }
    },
    plugins: [vue()]
  }
})
