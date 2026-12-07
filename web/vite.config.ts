import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  // Always port 5173: it's the dev origin the API allows (CORS), so never fall back to another port
  server: { port: 5173, strictPort: true },
});