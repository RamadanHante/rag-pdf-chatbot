import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // The browser only talks to Vite; /api is forwarded to FastAPI.
    // The Anthropic key lives only in the backend.
    proxy: { "/api": "http://127.0.0.1:8000" },
  },
});
