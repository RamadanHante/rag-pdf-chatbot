import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(testDirectory, "..");
const virtualImagesId = "virtual:documind-background-images";
const resolvedImagesId = `\0${virtualImagesId}`;

const backgroundImagesStub = {
  name: "test-background-images",
  resolveId(id) {
    if (id === virtualImagesId) return resolvedImagesId;
  },
  load(id) {
    if (id === resolvedImagesId) {
      return "export const darkBackgroundImages = []; export const lightBackgroundImages = [];";
    }
  },
};

export function createTestServer({ plugins = [] } = {}) {
  return createServer({
    configFile: false,
    root: frontendRoot,
    envDir: testDirectory,
    plugins: [backgroundImagesStub, ...plugins],
    esbuild: { jsx: "automatic" },
    optimizeDeps: { noDiscovery: true, include: [], entries: [] },
    server: { middlewareMode: true },
    appType: "custom",
  });
}
