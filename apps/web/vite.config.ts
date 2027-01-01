import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The address the API listens on by default, not `localhost`: that name may
// resolve to ::1 first, where nothing answers.
const API_TARGET = process.env["API_URL"] ?? "http://127.0.0.1:5175";

export default defineConfig({
  plugins: [react()],
  server: {
    // Pinned, and strict: with 5173 taken (another project's Vite), the default
    // fallback walks to 5174 -- the fixture app's port, which web scenarios
    // point at -- and `just launch-example-web` then fails. Failing here names the
    // real conflict instead.
    port: 5173,
    strictPort: true,
    // The SPA and the Hono server are separate processes in development, so
    // /api and /screenshots are proxied instead of served: that keeps the
    // browser on one origin and makes SSE work without any CORS handling.
    proxy: {
      // ws:true is required for the Device page's frame stream; without it the
      // upgrade request is proxied as plain HTTP and the socket never opens.
      "/api": { target: API_TARGET, changeOrigin: true, ws: true },
      "/screenshots": { target: API_TARGET, changeOrigin: true },
      "/videos": { target: API_TARGET, changeOrigin: true },
    },
  },
});
