import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

/** Продакшен: https://toonbox.studio/call/ — без коллизий с другими путями на домене */
export default defineConfig({
  base: "/call/",
  plugins: [react()],
  server: {
    proxy: {
      "/call/api": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
      },
    },
  },
});
