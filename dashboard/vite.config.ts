import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import catoConfig from '../config.json'
import { frontendPort } from './devServerPort'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // The port is written once, in ../config.json, which the `cato` launcher
    // also reads. strictPort stays off: if the port is busy Vite takes the
    // next free one, and the launcher reports the port it actually got.
    port: frontendPort(catoConfig),
    strictPort: false,
    open: true,
  },
})
