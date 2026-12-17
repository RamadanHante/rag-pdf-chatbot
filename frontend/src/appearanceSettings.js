export const DARK_COLOR_PALETTE = [
  { name: "Black", color: "#000000" },
  { name: "Gray", color: "#808080" },
  { name: "Dark Pink", color: "#C2185B" },
  { name: "Navy Blue", color: "#000080" },
];

export const LIGHT_COLOR_PALETTE = [
  { name: "White", color: "#FFFFFF" },
  { name: "Blue", color: "#2563EB" },
  { name: "Mosaic Blue", color: "color-mix(in srgb, #2563EB 50%, #60A5FA 50%)" },
  { name: "Green", color: "#16A34A" },
];

const STORAGE_KEY = "appearanceSettings";

export const createDefaultModeAppearance = () => ({
  backgroundImage: null,
  color: { active: false, segment: 0, step: 0 },
});

export const createDefaultAppearanceSettings = () => ({
  dark: createDefaultModeAppearance(),
  light: createDefaultModeAppearance(),
});

const sanitizeModeAppearance = (value, mode) => {
  const defaultValue = createDefaultModeAppearance();
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return defaultValue;
  }

  const prefix = mode === "dark" ? "/images/DarkMode/" : "/images/LightMode/";
  const backgroundImage =
    typeof value.backgroundImage === "string" &&
    value.backgroundImage.startsWith(prefix)
      ? value.backgroundImage
      : null;
  const color = value.color;
  if (
    !color ||
    typeof color !== "object" ||
    typeof color.active !== "boolean" ||
    !Number.isInteger(color.segment) ||
    color.segment < 0 ||
    color.segment >= DARK_COLOR_PALETTE.length ||
    !Number.isInteger(color.step) ||
    color.step < 0 ||
    color.step > 4
  ) {
    return { backgroundImage, color: defaultValue.color };
  }

  return {
    backgroundImage,
    color: color.active
      ? { active: true, segment: color.segment, step: color.step }
      : defaultValue.color,
  };
};

export function readAppearanceSettings() {
  try {
    const stored = globalThis.localStorage.getItem(STORAGE_KEY);
    if (stored === null) return createDefaultAppearanceSettings();

    const parsed = JSON.parse(stored);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return createDefaultAppearanceSettings();
    }

    return sanitizeAppearanceSettings(parsed);
  } catch {
    return createDefaultAppearanceSettings();
  }
}

export function sanitizeAppearanceSettings(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return createDefaultAppearanceSettings();
  }
  return {
    dark: sanitizeModeAppearance(value.dark, "dark"),
    light: sanitizeModeAppearance(value.light, "light"),
  };
}

export function writeAppearanceSettings(settings) {
  try {
    globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    /* ignore unavailable storage */
  }
}

export function getNextBackgroundImage(currentImage, images) {
  if (!images.length) return null;
  const currentIndex = images.findIndex((image) => image.url === currentImage);
  return images[(currentIndex + 1) % images.length].url;
}

export function advanceColorCycle(state, paletteLength, initialProgress = 0) {
  if (!Number.isInteger(paletteLength) || paletteLength < 1) return state;

  if (!state.active) {
    return {
      active: true,
      segment: 0,
      step: Math.min(initialProgress + 1, 4),
    };
  }

  if (state.active && state.step === 4) {
    return {
      active: true,
      segment: (state.segment + 1) % paletteLength,
      step: 1,
    };
  }

  return {
    active: true,
    segment: state.segment,
    step: Math.min(state.step + 1, 4),
  };
}

export function getColorTransition(state, palette) {
  if (!state.active || !palette.length) return null;

  const from = palette[state.segment % palette.length];
  const to = palette[(state.segment + 1) % palette.length];
  const progress = Math.min(state.step * 30, 100);
  const color =
    progress === 100
      ? to.color
      : `color-mix(in srgb, ${from.color} ${100 - progress}%, ${to.color} ${progress}%)`;

  return { from, to, progress, color };
}

export function updateModeAppearance(settings, mode, updates) {
  if (mode !== "dark" && mode !== "light") return settings;
  return {
    ...settings,
    [mode]: { ...settings[mode], ...updates },
  };
}
