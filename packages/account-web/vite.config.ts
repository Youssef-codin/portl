import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// In development the pages are served by Vite and call identity through this proxy. Identity accepts a
// POST only from its own public origin, which the proxy therefore claims.
const identity = process.env.IDENTITY_URL ?? 'http://localhost:3001';
const publicOrigin = new URL(process.env.BETTER_AUTH_URL ?? 'http://localhost:3000/auth').origin;
const proxy = { target: identity, headers: { origin: publicOrigin } };

export default defineConfig({
    base: '/account/',
    plugins: [react()],
    build: { outDir: 'dist', emptyOutDir: true },
    server: { port: 5173, proxy: { '/auth': proxy, '/account/api': proxy } },
});
