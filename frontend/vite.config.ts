import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const { VITE_API_ORIGIN: apiOrigin } = loadEnv(mode, process.cwd(), 'VITE_')
  if (apiOrigin) {
    const parsed = URL.canParse(apiOrigin) ? new URL(apiOrigin) : null
    if (!parsed || parsed.protocol !== 'https:' || parsed.origin !== apiOrigin) {
      throw new Error('VITE_API_ORIGIN must be the exact HTTPS API origin without a trailing slash.')
    }
  }
  return {
    plugins: [react()],
    server: { proxy: { '/api': process.env.ROAR_DEV_API_ORIGIN ?? 'http://127.0.0.1:8000' } },
  }
})
