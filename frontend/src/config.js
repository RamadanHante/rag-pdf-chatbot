export function resolveApiBaseUrl({
  production = import.meta.env.PROD,
  configuredApiUrl = import.meta.env.VITE_API_URL,
} = {}) {
  const apiOrigin = production
    ? ""
    : (configuredApiUrl || "").trim().replace(/\/$/, "");
  return `${apiOrigin}/api`;
}

export const API_BASE_URL = resolveApiBaseUrl();
