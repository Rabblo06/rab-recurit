import react from '@vitejs/plugin-react-swc';
import { defineConfig, loadEnv, type PluginOption, type UserConfig } from 'vite';

import { bundleGraphPlugin, PERF_OUT_DIR } from './perf/bundle-graph-plugin';
import { chunkSizeLimitPlugin } from './perf/chunk-size-limit-plugin';
import { assertProductionApiUrl } from './production-api-url';

/**
 * Wave 3 lane H — local workspace-host testing at http://<label>.localhost:5173 (browsers resolve *.localhost to
 * loopback). `.localhost` subdomains are allowed explicitly (Vite's DNS-rebinding host check), plus any extra hosts listed
 * in VITE_ALLOWED_HOSTS (comma-separated, e.g. `.workspaces.example.test`). Never `true` (that disables the check).
 *
 * VITE_API_PROXY_TARGET (optional, dev only): proxies `/rest` to the API so a workspace host calls the API SAME-ORIGIN
 * (set VITE_API_URL=/rest/v1). The Host header is preserved (changeOrigin: false), which is how the API learns the
 * workspace host in this topology, and the session cookie is then host-only on that workspace host. Without it the app
 * calls VITE_API_URL cross-origin, and on `*.localhost` a SameSite=Lax session cookie for `localhost:3000` is cross-site.
 */
export default defineConfig(async ({ command, mode }): Promise<UserConfig> => {
  const env = loadEnv(mode, __dirname, 'VITE_');
  // W1 (web speed, measure): ANALYZE=true adds the bundle visualizer and the chunk-graph report (perf/BASELINE.md). Off by
  // default, so an ordinary build neither loads the plugin nor writes the report. The output goes to dist/perf/rab-front,
  // NEVER the deployed outDir.
  const analyze = command === 'build' && process.env.ANALYZE === 'true';
  const analyzePlugins: PluginOption[] = [];
  if (analyze) {
    const { visualizer } = await import('rollup-plugin-visualizer');
    analyzePlugins.push(
      visualizer({ filename: `${PERF_OUT_DIR}/stats.html`, template: 'treemap', gzipSize: true, brotliSize: true, open: false }) as PluginOption,
      bundleGraphPlugin(),
    );
  }
  // BUG-001: production builds call /rest/v1 on their own address. Rollback (owner-approved): uncomment a
  // VITE_API_URL=https://<api-host>/rest/v1 line AND set CREWFLOW_CROSS_SITE_API_ROLLBACK_UNSAFE=<reason> (production-api-url.ts).
  const rollbackWarning = assertProductionApiUrl(command, mode, env.VITE_API_URL ?? process.env.VITE_API_URL, process.env.CREWFLOW_CROSS_SITE_API_ROLLBACK_UNSAFE);
  if (rollbackWarning) console.warn(rollbackWarning);
  const extraHosts = (env.VITE_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);
  const proxyTarget = env.VITE_API_PROXY_TARGET?.trim();
  // Read from the environment as well as .env files: docker-compose.yml sets it on the container.
  const pollWatch = (env.VITE_WATCH_POLLING ?? process.env.VITE_WATCH_POLLING) === 'true';
  return {
    root: __dirname,
    cacheDir: '../../node_modules/.vite/rab-front',
    // W3 (web speed): every production build fails when a chunk is over its limit (perf/chunk-size-limit-plugin.ts), so
    // ci-front's `nx run rab-front:build`, the live e2e's production build and the deploy build all refuse a bundle that
    // grew past it. Never disabled by an environment flag.
    plugins: [react(), chunkSizeLimitPlugin(), ...analyzePlugins],
    build: {
      outDir: '../../dist/packages/rab-front',
      emptyOutDir: true,
      // W5 (Phase C, owner decision Q18): Lightning CSS MINIFIES the CSS (Vite 8's default, stated so it cannot drift);
      // the CSS TRANSFORMER stays PostCSS (`css.transformer` below). JavaScript: Vite 8's Oxc minifier.
      cssMinify: 'lightningcss',
      // Vite 8's default target ('baseline-widely-available': Chrome/Edge 111, Firefox 114, Safari 16.4) would drop
      // browsers the app supports today. Keep Vite 6's default ('modules') until the owner decides otherwise.
      target: ['es2020', 'edge88', 'firefox78', 'chrome87', 'safari14'],
    },
    css: {
      transformer: 'postcss',
    },
    server: {
      port: 5173,
      allowedHosts: ['.localhost', ...extraHosts],
      ...(proxyTarget
        ? {
            proxy: {
              '/rest': { target: proxyTarget, changeOrigin: false, ws: true },
            },
          }
        : {}),
      // Docker Desktop on Windows doesn't reliably propagate inotify events across the Windows->Linux bind mount (this repo
      // lives at C:\Rab-recruit, not inside WSL2's own filesystem), so the dev container (docker-compose.yml `front`) sets
      // VITE_WATCH_POLLING=true. Polling is OFF everywhere else: measured 2026-11-11, it kept ~29 % of a CPU core busy
      // while idle and slowed every first module transform in the container. VITE_WATCH_INTERVAL tunes it (default 300 ms).
      ...(pollWatch
        ? { watch: { usePolling: true, interval: Number(env.VITE_WATCH_INTERVAL ?? process.env.VITE_WATCH_INTERVAL ?? 300) || 300 } }
        : {}),
      // Transform the shell and the main pages at start-up instead of on the first click (the dev server serves every
      // module separately; in the container a page's first transform took 1-4 s).
      warmup: {
        clientFiles: [
          './src/main.tsx',
          './src/App.tsx',
          './src/shell/Layout.tsx',
          './src/features/dashboard/Dashboard.tsx',
          './src/features/users/Users.tsx',
          './src/features/scheduling/Shifts.tsx',
          './src/features/scheduling/Calendar.tsx',
          './src/features/payroll/Payroll.tsx',
          './src/features/offers/Offers.tsx',
          './src/features/venues/Venues.tsx',
          './src/features/settings/layout/SettingsLayout.tsx',
          './src/features/settings/profile/ProfilePage.tsx',
        ],
      },
    },
    // Pre-bundle React and the heavy libraries reached through lazy() routes, like Twenty: otherwise Vite could discover
    // one mid-session and re-optimise + reload the page. (No mid-session re-optimise was seen in the 2026-11-11
    // measurement; this keeps it that way when imports change.)
    optimizeDeps: {
      include: [
        'react',
        'react-dom',
        'react-dom/client',
        'react/jsx-runtime',
        'react/jsx-dev-runtime',
        'react-router-dom',
        '@tanstack/react-query',
        'axios',
        'framer-motion',
        'recharts',
        'react-phone-number-input',
        '@tabler/icons-react',
      ],
    },
  };
});
