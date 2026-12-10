import { fileURLToPath, URL } from 'node:url'
import { readFileSync } from 'node:fs'
import vue from '@vitejs/plugin-vue'
import { loadEnv, type ProxyOptions } from 'vite'
import { defineConfig } from 'vitest/config'

const gcacVersion = readFileSync(fileURLToPath(new URL('../version', import.meta.url)), 'utf8').trim()

function normalizeDocsVersion(value: string) {
  const version = value.replace(/^v/, '')
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error('VITE_DOCS_VERSION 必须是语义化版本号，例如 1.0.0')
  }
  return `v${version}`
}

function resolveProductEdition(value: string | undefined): 'public' | 'enterprise' {
  if (!value) return 'public'
  if (value === 'public' || value === 'enterprise') return value
  throw new Error('VITE_PRODUCT_EDITION 只允许 public 或 enterprise')
}

// Windows PowerShell 的 HttpWebRequest 对代理转发的 Connection: close 响应不稳定；
// 删除上游连接头，由 Vite 根据客户端连接状态生成标准响应头。
function configureAgentDownloadProxy(proxy: Parameters<NonNullable<ProxyOptions['configure']>>[0]) {
  proxy.on('proxyRes', (proxyResponse) => {
    delete proxyResponse.headers.connection
    delete proxyResponse.headers['keep-alive']
  })
}

export default defineConfig(({ mode }) => {
  const environment = loadEnv(mode, process.cwd(), '')
  const productEdition = resolveProductEdition(process.env.VITE_PRODUCT_EDITION ?? environment.VITE_PRODUCT_EDITION)
  const docsVersionInput = process.env.VITE_DOCS_VERSION?.trim() || environment.VITE_DOCS_VERSION?.trim() || '1.0.0'
  const docsDevPort = Number(process.env.VITE_DOCS_DEV_PORT?.trim() || environment.VITE_DOCS_DEV_PORT?.trim() || '5173')
  if (!Number.isInteger(docsDevPort) || docsDevPort < 1 || docsDevPort > 65535) {
    throw new Error('VITE_DOCS_DEV_PORT 必须是 1-65535 之间的端口')
  }
  const productName = productEdition === 'enterprise' ? 'GCAC' : 'TLSFlow'
  const docsVersion = normalizeDocsVersion(docsVersionInput)
  const backendTarget = 'http://127.0.0.1:3003'

  return {
    plugins: [
      vue(),
      {
        name: 'product-brand-html',
        transformIndexHtml: (html) => html.replaceAll('__PRODUCT_BRAND__', productName),
      }
    ],
    define: {
      __GCAC_VERSION__: JSON.stringify(gcacVersion),
      __DOCS_VERSION__: JSON.stringify(docsVersion),
      __PRODUCT_EDITION__: JSON.stringify(productEdition),
    },
    server: {
      host: '0.0.0.0',
      port: 5172,
      allowedHosts: ['gcac.jacksonz.cn'],
      proxy: {
        // 调试服务中的文档直接由 VitePress 提供，修改 Markdown 后自动更新。
        '/docs': {
          target: 'http://127.0.0.1:' + docsDevPort,
          changeOrigin: true,
          ws: true,
        },
        '/api': {
          target: backendTarget,
          changeOrigin: true,
          ws: true
        },
        '/agent-install': {
          target: backendTarget,
          changeOrigin: true,
          configure: configureAgentDownloadProxy,
        },
        '/agent-releases': {
          target: backendTarget,
          changeOrigin: true,
          configure: configureAgentDownloadProxy,
        },
        '/tls-inspector': {
          // 统一经过 Backend，Inspector 不可用时由 Backend 回放持久化快照。
          target: backendTarget,
          changeOrigin: true
        }
      }
    },
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url))
      }
    },
    test: {
      environment: 'jsdom',
      globals: true,
      setupFiles: ['./tests/setup.ts']
    }
  }
})
