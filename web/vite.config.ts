import { defineConfig } from "vite";

const gatewayTarget = process.env.VITE_GATEWAY_URL || "http://127.0.0.1:17903";

export default defineConfig({
  server: {
    host: "0.0.0.0",
    port: 5173,
    allowedHosts: true,
    proxy: {
      "/api": {
        target: gatewayTarget,
        changeOrigin: true,
      },
      "/cdn": {
        target: gatewayTarget,
        changeOrigin: true,
      },
      "/ws": {
        target: gatewayTarget,
        ws: true,
        changeOrigin: true,
      },
    },
  },
  preview: {
    host: "0.0.0.0",
    port: 4173,
    allowedHosts: true,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
  },
});
