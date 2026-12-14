import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// @ts-expect-error process is a nodejs global
const { TAURI_DEV_HOST: host, BUILDMESH_VITE_CACHE_DIR: cacheDir } = process.env;

// Build modes:
//   default — desktop Tauri webview entry (index.html, base "/")
//   mobile  — remote-access SPA served at /v2 by the embedded HTTP server
//             (mobile/index.html, base "/v2/", output dist/mobile/)
//
// `npm run build` runs both back-to-back so a single build pass produces
// everything tauri-build needs to embed.
const keepFontsAsFiles = (filePath: string) => (filePath.endsWith(".woff2") ? false : undefined);

const vendorCodeSplitting = {
  groups: [
    {
      name: "vendor-react",
      test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
      priority: 30,
    },
    {
      name: "vendor-xyflow",
      test: /node_modules[\\/]@xyflow[\\/]/,
      priority: 20,
      includeDependenciesRecursively: false,
    },
    {
      name: "vendor-qrcode",
      test: /node_modules[\\/]qrcode[\\/]/,
      priority: 20,
      includeDependenciesRecursively: false,
    },
  ],
};

const normalizeModulePath = (id: string) => id.replace(/\\/g, "/");

const isReactCompilerDirectiveWarning = (log: { code?: string; id?: string }) =>
  log.code === "MODULE_LEVEL_DIRECTIVE"
  && typeof log.id === "string"
  && normalizeModulePath(log.id).endsWith("node_modules/react-compiler-runtime/dist/index.js");

const isNavigationCycleWarning = (log: { code?: string; id?: string; ids?: string[] }) =>
  log.code === "INEFFECTIVE_DYNAMIC_IMPORT"
  && typeof log.id === "string"
  && normalizeModulePath(log.id).endsWith("src/lib/navigation.ts")
  && Array.isArray(log.ids)
  && log.ids.some((id) => normalizeModulePath(id).endsWith("src/stores/agentNode/creationSlice.ts"));

export default defineConfig(async ({ mode }) => {
  const isMobile = mode === "mobile";

  return {
    plugins: [react(), tailwindcss()],
    // Worktrees may junction node_modules. Optimizer output belongs to this
    // checkout; ui-shot additionally supplies a private directory per server.
    cacheDir: cacheDir || ".tmp/vite",
    root: isMobile ? "mobile" : undefined,
    // Mobile served at `/` (matches the QR code URL) — Vite emits asset
    // hrefs as `/assets/...` which the embedded HTTP server now routes
    // to the rust-embed bundle. Desktop continues at `/` inside the
    // Tauri webview.
    base: "/",
    build: {
      assetsInlineLimit: keepFontsAsFiles,
      rolldownOptions: {
        output: {
          codeSplitting: vendorCodeSplitting,
        },
        onLog(level, log, defaultHandler) {
          if (
            level === "warn"
            && typeof log !== "string"
            && (isReactCompilerDirectiveWarning(log) || isNavigationCycleWarning(log))
          ) return;
          defaultHandler(level, log);
        },
      },
      ...(isMobile
        ? {
            outDir: "../dist/mobile",
            emptyOutDir: true,
          }
        : {}),
    },

    clearScreen: false,
    server: {
      port: 1420,
      strictPort: true,
      host: host || false,
      hmr: host
        ? {
            protocol: "ws",
            host,
            port: 1421,
          }
        : undefined,
      watch: {
        // `cargo test` rewrites the ts-rs bindings on every run (even with
        // identical content), and a reload would detach elements from browser
        // tests that run beside it.
        ignored: ["**/src-tauri/**", "**/src/types/generated/**"],
      },
    },
  };
});
