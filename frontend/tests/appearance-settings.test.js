import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { discoverBackgroundImages } from "../vite.config.js";
import {
  advanceColorCycle,
  createDefaultAppearanceSettings,
  DARK_COLOR_PALETTE,
  getColorTransition,
  getNextBackgroundImage,
  LIGHT_COLOR_PALETTE,
  readAppearanceSettings,
  updateModeAppearance,
  writeAppearanceSettings,
} from "../src/appearanceSettings.js";

const temporaryDirectory = mkdtempSync(
  path.join(os.tmpdir(), "documind-background-images-")
);
const originalLocalStorage = Object.getOwnPropertyDescriptor(
  globalThis,
  "localStorage"
);
const storage = new Map();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  },
});

try {
  assert.deepEqual(readAppearanceSettings(), createDefaultAppearanceSettings());

  const darkDirectory = path.join(temporaryDirectory, "DarkMode");
  const lightDirectory = path.join(temporaryDirectory, "LightMode");
  const emptyDirectory = path.join(temporaryDirectory, "Empty");
  mkdirSync(darkDirectory);
  mkdirSync(lightDirectory);
  mkdirSync(emptyDirectory);

  const pngSignature = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  writeFileSync(path.join(darkDirectory, "image10.png"), pngSignature);
  writeFileSync(path.join(darkDirectory, "image2.png"), pngSignature);
  writeFileSync(path.join(darkDirectory, "image1.1"), pngSignature);
  writeFileSync(path.join(darkDirectory, "notes.txt"), "not an image");
  writeFileSync(path.join(lightDirectory, "only-image.jpg"), Buffer.from([0xff, 0xd8, 0xff]));

  const darkImages = discoverBackgroundImages(darkDirectory, "DarkMode");
  const lightImages = discoverBackgroundImages(lightDirectory, "LightMode");
  assert.deepEqual(
    darkImages.map((image) => image.name),
    ["image1.1", "image2.png", "image10.png"]
  );
  assert.equal(lightImages.length, 1);
  assert.deepEqual(discoverBackgroundImages(emptyDirectory, "DarkMode"), []);
  assert.deepEqual(
    discoverBackgroundImages(path.join(temporaryDirectory, "missing"), "DarkMode"),
    []
  );

  assert.equal(getNextBackgroundImage(null, darkImages), darkImages[0].url);
  assert.equal(
    getNextBackgroundImage(darkImages[0].url, darkImages),
    darkImages[1].url
  );
  assert.equal(
    getNextBackgroundImage(darkImages[2].url, darkImages),
    darkImages[0].url
  );
  assert.equal(getNextBackgroundImage(null, []), null);
  assert.equal(getNextBackgroundImage(null, lightImages), lightImages[0].url);

  let darkColorState = createDefaultAppearanceSettings().dark.color;
  for (let segment = 0; segment < DARK_COLOR_PALETTE.length; segment += 1) {
    const from = DARK_COLOR_PALETTE[segment];
    const to = DARK_COLOR_PALETTE[(segment + 1) % DARK_COLOR_PALETTE.length];
    for (const [step, progress] of [30, 60, 90, 100].entries()) {
      darkColorState = advanceColorCycle(darkColorState, DARK_COLOR_PALETTE.length);
      const transition = getColorTransition(darkColorState, DARK_COLOR_PALETTE);
      assert.equal(transition.from, from);
      assert.equal(transition.to, to);
      assert.equal(transition.progress, progress);
      if (progress === 100) assert.equal(transition.color, to.color);
    }
  }
  assert.deepEqual(
    advanceColorCycle(darkColorState, DARK_COLOR_PALETTE.length),
    { active: true, segment: 0, step: 1 }
  );

  let lightColorState = createDefaultAppearanceSettings().light.color;
  assert.equal(getColorTransition(lightColorState, LIGHT_COLOR_PALETTE), null);
  lightColorState = advanceColorCycle(lightColorState, LIGHT_COLOR_PALETTE.length, 1);
  assert.equal(getColorTransition(lightColorState, LIGHT_COLOR_PALETTE).progress, 60);
  assert.equal(
    getColorTransition(lightColorState, LIGHT_COLOR_PALETTE).color,
    "color-mix(in srgb, #FFFFFF 40%, #2563EB 60%)"
  );
  for (const progress of [90, 100]) {
    lightColorState = advanceColorCycle(lightColorState, LIGHT_COLOR_PALETTE.length);
    assert.equal(
      getColorTransition(lightColorState, LIGHT_COLOR_PALETTE).progress,
      progress
    );
  }
  assert.equal(
    getColorTransition(lightColorState, LIGHT_COLOR_PALETTE).color,
    LIGHT_COLOR_PALETTE[1].color
  );
  for (let segment = 1; segment < LIGHT_COLOR_PALETTE.length; segment += 1) {
    const from = LIGHT_COLOR_PALETTE[segment];
    const to = LIGHT_COLOR_PALETTE[(segment + 1) % LIGHT_COLOR_PALETTE.length];
    for (const [step, progress] of [30, 60, 90, 100].entries()) {
      lightColorState = advanceColorCycle(lightColorState, LIGHT_COLOR_PALETTE.length);
      const transition = getColorTransition(lightColorState, LIGHT_COLOR_PALETTE);
      assert.equal(transition.from, from);
      assert.equal(transition.to, to);
      assert.equal(transition.progress, progress);
      if (progress === 100) assert.equal(transition.color, to.color);
    }
  }
  assert.deepEqual(
    advanceColorCycle(lightColorState, LIGHT_COLOR_PALETTE.length),
    { active: true, segment: 0, step: 1 }
  );

  const customized = updateModeAppearance(
    updateModeAppearance(createDefaultAppearanceSettings(), "dark", {
      backgroundImage: darkImages[0].url,
      color: { active: true, segment: 1, step: 2 },
    }),
    "light",
    {
      backgroundImage: lightImages[0].url,
      color: { active: true, segment: 2, step: 3 },
    }
  );
  assert.notDeepEqual(customized.dark, createDefaultAppearanceSettings().dark);
  assert.notDeepEqual(customized.light, createDefaultAppearanceSettings().light);
  assert.equal(customized.dark.backgroundImage, darkImages[0].url);
  assert.deepEqual(customized.dark.color, { active: true, segment: 1, step: 2 });
  const imageOnlyUpdate = updateModeAppearance(customized, "dark", {
    backgroundImage: darkImages[1].url,
  });
  assert.deepEqual(imageOnlyUpdate.dark.color, customized.dark.color);
  const colorOnlyUpdate = updateModeAppearance(customized, "light", {
    color: { active: true, segment: 3, step: 1 },
  });
  assert.equal(colorOnlyUpdate.light.backgroundImage, customized.light.backgroundImage);

  const darkReset = updateModeAppearance(
    customized,
    "dark",
    createDefaultAppearanceSettings().dark
  );
  assert.deepEqual(darkReset.dark, createDefaultAppearanceSettings().dark);
  assert.deepEqual(darkReset.light, customized.light);

  const lightReset = updateModeAppearance(
    darkReset,
    "light",
    createDefaultAppearanceSettings().light
  );
  assert.deepEqual(lightReset.dark, createDefaultAppearanceSettings().dark);
  assert.deepEqual(lightReset.light, createDefaultAppearanceSettings().light);

  let persisted = updateModeAppearance(createDefaultAppearanceSettings(), "light", {
    backgroundImage: lightImages[0].url,
    color: { active: true, segment: 2, step: 4 },
  });
  persisted = updateModeAppearance(persisted, "dark", {
    backgroundImage: darkImages[0].url,
    color: { active: true, segment: 1, step: 2 },
  });
  writeAppearanceSettings(persisted);
  assert.deepEqual(readAppearanceSettings(), persisted);
  storage.set("appearanceSettings", "{invalid json");
  assert.deepEqual(readAppearanceSettings(), createDefaultAppearanceSettings());

  const server = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
  });
  try {
    const { default: SettingsPage } = await server.ssrLoadModule(
      "/src/pages/SettingsPage.jsx"
    );
    const html = renderToStaticMarkup(
      React.createElement(SettingsPage, {
        topK: 5,
        onTopK() {},
        onNextBackground() {},
        onNextColor() {},
        onResetAppearance() {},
      })
    );
    for (const label of [
      "DarkMode B_G",
      "DarkMode Color",
      "Back_DM",
      "LightMode B_G",
      "LightMode Color",
      "Back_LM",
    ]) {
      assert.match(html, new RegExp(`>${label}<\\/button>`));
    }
    assert.equal((html.match(/<button\b/g) || []).length, 6);
  } finally {
    await server.close();
  }

  console.log("Appearance controls, image discovery, cycles, resets, and persistence checks passed.");
} finally {
  rmSync(temporaryDirectory, { recursive: true, force: true });
  if (originalLocalStorage) {
    Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
  } else {
    delete globalThis.localStorage;
  }
}
