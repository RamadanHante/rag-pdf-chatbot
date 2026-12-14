import { closeSync, openSync, readSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const projectRoot = path.dirname(fileURLToPath(import.meta.url));
const imagesRoot = path.join(projectRoot, "public", "images");
const virtualImagesId = "virtual:documind-background-images";
const resolvedImagesId = `\0${virtualImagesId}`;
const imageExtension = /\.(avif|gif|jpe?g|png|svg|webp)$/i;

function hasImageSignature(filePath) {
  const buffer = Buffer.alloc(512);
  let descriptor;
  let length;
  try {
    descriptor = openSync(filePath, "r");
    length = readSync(descriptor, buffer, 0, buffer.length, 0);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }

  const header = buffer.subarray(0, length);
  if (
    header.subarray(0, 8).equals(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    ) ||
    (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) ||
    (header.toString("ascii", 0, 4) === "RIFF" &&
      header.toString("ascii", 8, 12) === "WEBP") ||
    header.toString("ascii", 0, 6) === "GIF87a" ||
    header.toString("ascii", 0, 6) === "GIF89a"
  ) {
    return true;
  }

  return /^\s*(?:<\?xml[^>]*>\s*)?<svg(?:\s|>)/i.test(
    header.toString("utf8")
  );
}

export function discoverBackgroundImages(directory, mode) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }

  return entries
    .filter((entry) => {
      if (!entry.isFile()) return false;
      const filePath = path.join(directory, entry.name);
      return imageExtension.test(entry.name) || hasImageSignature(filePath);
    })
    .map((entry) => entry.name)
    .sort((left, right) =>
      left.localeCompare(right, undefined, { numeric: true, sensitivity: "base" })
    )
    .map((name) => ({
      name,
      url: `/images/${mode}/${encodeURIComponent(name)}`,
    }));
}

function backgroundImagesPlugin() {
  return {
    name: "documind-background-images",
    configureServer(server) {
      server.watcher.add(path.join(projectRoot, "public"));
      server.watcher.on("all", (event, file) => {
        if (event !== "add" && event !== "unlink") return;
        const absoluteFile = path.resolve(file);
        const modeDirectories = ["DarkMode", "LightMode"].map((mode) =>
          path.join(imagesRoot, mode)
        );
        if (
          !modeDirectories.some((directory) =>
            absoluteFile.startsWith(`${directory}${path.sep}`)
          )
        ) {
          return;
        }

        const module = server.moduleGraph.getModuleById(resolvedImagesId);
        if (!module) return;
        server.moduleGraph.invalidateModule(module);
        server.ws.send({ type: "full-reload" });
      });
    },
    resolveId(id) {
      if (id === virtualImagesId) return resolvedImagesId;
    },
    load(id) {
      if (id !== resolvedImagesId) return;

      const dark = discoverBackgroundImages(
        path.join(imagesRoot, "DarkMode"),
        "DarkMode"
      );
      const light = discoverBackgroundImages(
        path.join(imagesRoot, "LightMode"),
        "LightMode"
      );

      return [
        `export const darkBackgroundImages = ${JSON.stringify(dark)};`,
        `export const lightBackgroundImages = ${JSON.stringify(light)};`,
      ].join("\n");
    },
  };
}

export default defineConfig({
  plugins: [react(), backgroundImagesPlugin()],
  server: {
    port: 5173,
    // The browser only talks to Vite; /api is forwarded to FastAPI.
    // The Anthropic key lives only in the backend.
    proxy: { "/api": "http://127.0.0.1:8000" },
  },
});
