import { fileURLToPath, URL } from 'node:url'
import { defineConfig, loadEnv } from 'vite'
import vue from '@vitejs/plugin-vue'
import { DEFAULT_DEV_PORT, DEFAULT_PORT } from '../server/src/shared/port'

export default defineConfig(({ mode }) => {
  // 与 .env 同一口径：设了 PORT 就用它，否则回落到共享常量。
  // 不这样做的话，改端口只改了后端，开发时前端所有 /api 请求会 502。
  const env = loadEnv(mode, fileURLToPath(new URL('..', import.meta.url)), '')
  const backendPort = Number.parseInt(env.PORT ?? '', 10) || DEFAULT_PORT

  return {
    plugins: [vue()],
    resolve: {
      alias: {
        '@shared': fileURLToPath(new URL('../server/src/shared', import.meta.url)),
      },
    },
    server: {
      port: DEFAULT_DEV_PORT,
      proxy: {
        '/api': `http://127.0.0.1:${backendPort}`,
      },
    },
  }
})
