
export function resolveApiBaseUrl({
  production = import.meta.env.PROD,
  configuredApiUrl = import.meta.env.VITE_API_URL,
} = {}) {
  const apiOrigin = (configuredApiUrl || "").trim().replace(/\/$/, "");

  if (production && !apiOrigin) {
    console.warn("VITE_API_URL is not configured.");
  }

  return `${apiOrigin}/api`;
}

export const API_BASE_URL = resolveApiBaseUrl();
