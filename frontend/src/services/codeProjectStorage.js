import {
  getAccountUserId,
  getOptionalAccountClient,
  throwIfSupabaseError,
} from "./accountData.js";

const DATABASE_NAME = "documind-code-projects";
const DATABASE_VERSION = 1;
const PROJECT_STORE = "projects";
const METADATA_STORE = "metadata";
const ACTIVE_PROJECT_KEY = "activeProjectId";

export const MAX_CODE_PROJECTS = 50;
export const MAX_PROJECT_NAME_LENGTH = 80;
export const MAX_PROJECT_SOURCE_LENGTH = 50000;
export const MAX_PROJECT_VERSIONS = 20;
export const MAX_CODE_PROJECT_STORAGE_LENGTH = 5000000;

function createId(prefix) {
  const randomUUID = globalThis.crypto?.randomUUID;
  return typeof randomUUID === "function"
    ? randomUUID.call(globalThis.crypto)
    : `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function createProjectVersion(code, language, label = "Saved version") {
  const createdAt = new Date().toISOString();
  return {
    id: createId("version"),
    code,
    language,
    label,
    createdAt,
  };
}

export function createProjectRecord({ name, language, code = "" }) {
  const createdAt = new Date().toISOString();
  return {
    id: createId("project"),
    name,
    language,
    code,
    createdAt,
    updatedAt: createdAt,
    revision: 0,
    versions: code ? [createProjectVersion(code, language, "Generated")] : [],
  };
}

function validateVersion(version) {
  return (
    version &&
    typeof version.id === "string" &&
    typeof version.code === "string" &&
    version.code.length <= MAX_PROJECT_SOURCE_LENGTH &&
    typeof version.language === "string" &&
    typeof version.createdAt === "string" &&
    typeof version.label === "string"
  );
}

function validateProject(project) {
  if (
    !project ||
    typeof project.id !== "string" ||
    !project.id ||
    typeof project.name !== "string" ||
    !project.name.trim() ||
    project.name.length > MAX_PROJECT_NAME_LENGTH ||
    typeof project.language !== "string" ||
    !project.language ||
    typeof project.code !== "string" ||
    project.code.length > MAX_PROJECT_SOURCE_LENGTH ||
    typeof project.createdAt !== "string" ||
    typeof project.updatedAt !== "string" ||
    !Array.isArray(project.versions) ||
    project.versions.length > MAX_PROJECT_VERSIONS ||
    !project.versions.every(validateVersion)
  ) {
    throw new TypeError("The code project is invalid or exceeds its storage limits.");
  }
  return project;
}

function estimateStorage(project) {
  return JSON.stringify(project).length;
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error || new Error("Code project storage request failed."));
  });
}

function transactionResult(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error || new Error("Code project storage transaction failed."));
    transaction.onabort = () =>
      reject(transaction.error || new Error("Code project storage transaction was aborted."));
  });
}

export function createCodeProjectStorage(indexedDBProvider = () => globalThis.indexedDB) {
  let databasePromise = null;

  const openDatabase = () => {
    if (databasePromise) return databasePromise;
    databasePromise = new Promise((resolve, reject) => {
      const indexedDB = indexedDBProvider();
      if (!indexedDB || typeof indexedDB.open !== "function") {
        reject(new Error("IndexedDB is not available in this browser."));
        return;
      }

      let request;
      try {
        request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
      } catch {
        reject(new Error("Could not open code project storage."));
        return;
      }

      let settled = false;
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(PROJECT_STORE)) {
          database.createObjectStore(PROJECT_STORE, { keyPath: "id" });
        }
        if (!database.objectStoreNames.contains(METADATA_STORE)) {
          database.createObjectStore(METADATA_STORE, { keyPath: "key" });
        }
      };
      request.onsuccess = () => {
        if (settled) {
          request.result.close();
          return;
        }
        settled = true;
        const database = request.result;
        database.onversionchange = () => {
          database.close();
          databasePromise = null;
        };
        resolve(database);
      };
      request.onerror = () => {
        if (settled) return;
        settled = true;
        reject(new Error("Could not open code project storage."));
      };
      request.onblocked = () => {
        if (settled) return;
        settled = true;
        reject(new Error("Code project storage is blocked by another browser tab."));
      };
    }).catch((error) => {
      databasePromise = null;
      throw error;
    });
    return databasePromise;
  };

  const runRequest = async (storeName, mode, makeRequest) => {
    const database = await openDatabase();
    const transaction = database.transaction(storeName, mode);
    const completed = transactionResult(transaction);
    let request;
    try {
      request = makeRequest(transaction.objectStore(storeName));
    } catch (error) {
      transaction.abort();
      await completed.catch(() => {});
      throw error;
    }
    const [result] = await Promise.all([requestResult(request), completed]);
    return result;
  };

  return {
    async loadProjects() {
      const records = await runRequest(
        PROJECT_STORE,
        "readonly",
        (store) => store.getAll(),
      );
      return records.sort((left, right) =>
        right.updatedAt.localeCompare(left.updatedAt),
      );
    },
    async saveProject(project) {
      const record = validateProject(project);
      const database = await openDatabase();
      const transaction = database.transaction(PROJECT_STORE, "readwrite");
      const completed = transactionResult(transaction);
      const store = transaction.objectStore(PROJECT_STORE);
      const records = await requestResult(store.getAll());
      const isNew = !records.some((item) => item.id === record.id);
      const updatedRecords = records.filter((item) => item.id !== record.id);
      const totalLength =
        updatedRecords.reduce((total, item) => total + estimateStorage(item), 0) +
        estimateStorage(record);

      if (isNew && records.length >= MAX_CODE_PROJECTS) {
        transaction.abort();
        await completed.catch(() => {});
        throw new Error("The project limit was reached. Delete a project before adding another.");
      }
      if (totalLength > MAX_CODE_PROJECT_STORAGE_LENGTH) {
        transaction.abort();
        await completed.catch(() => {});
        throw new Error("Code project storage is full. Remove old versions or projects.");
      }

      const [savedId] = await Promise.all([
        requestResult(store.put(record)),
        completed,
      ]);
      return savedId;
    },
    deleteProject(id) {
      return runRequest(PROJECT_STORE, "readwrite", (store) => store.delete(id));
    },
    async loadActiveProjectId() {
      const record = await runRequest(
        METADATA_STORE,
        "readonly",
        (store) => store.get(ACTIVE_PROJECT_KEY),
      );
      return typeof record?.value === "string" ? record.value : null;
    },
    saveActiveProjectId(id) {
      return runRequest(METADATA_STORE, "readwrite", (store) =>
        store.put({ key: ACTIVE_PROJECT_KEY, value: id }),
      );
    },
  };
}

const codeProjectStorage = createCodeProjectStorage();

export async function loadCodeProjects(expectedUserId) {
  const client = await getOptionalAccountClient();
  if (!client) {
    if (expectedUserId) throw new Error("The signed-in account is unavailable.");
    return codeProjectStorage.loadProjects();
  }
  const ownerId = await getAccountUserId(client);
  if (expectedUserId && ownerId !== expectedUserId) {
    throw new Error("The signed-in account changed before projects could be loaded.");
  }
  const [{ data: projects, error: projectError }, { data: versions, error: versionError }] =
    await Promise.all([
      client
        .from("account_coder_projects")
        .select("id,payload,created_at,updated_at")
        .eq("owner_id", ownerId)
        .order("updated_at", { ascending: false }),
      client
        .from("account_coder_versions")
        .select("id,project_id,code,language,label,created_at")
        .eq("owner_id", ownerId)
        .order("created_at", { ascending: true }),
    ]);
  throwIfSupabaseError(projectError || versionError, "load code projects");
  const versionsByProject = new Map();
  for (const version of versions || []) {
    const projectVersions = versionsByProject.get(version.project_id) || [];
    projectVersions.push({
      id: version.id,
      code: version.code,
      language: version.language,
      label: version.label,
      createdAt: version.created_at,
    });
    versionsByProject.set(version.project_id, projectVersions);
  }
  return (projects || []).map(({ id, payload }) => ({
    ...payload,
    id,
    versions: versionsByProject.get(id) || [],
  }));
}

export function loadGuestCodeProjects() {
  return codeProjectStorage.loadProjects();
}

export async function saveCodeProject(project, expectedUserId) {
  const record = validateProject(project);
  const client = await getOptionalAccountClient();
  if (!client) {
    if (expectedUserId) throw new Error("The signed-in account is unavailable.");
    return codeProjectStorage.saveProject(record);
  }
  const ownerId = await getAccountUserId(client);
  if (expectedUserId && ownerId !== expectedUserId) {
    throw new Error("The signed-in account changed before the project could be imported.");
  }

  const [
    { data: existingProjects, error: projectsError },
    { data: existingVersions, error: versionsError },
  ] = await Promise.all([
    client
      .from("account_coder_projects")
      .select("id,payload")
      .eq("owner_id", ownerId),
    client
      .from("account_coder_versions")
      .select("id,project_id,code,language,label,created_at")
      .eq("owner_id", ownerId),
  ]);
  throwIfSupabaseError(projectsError || versionsError, "check code project storage");
  const existingProjectIds = new Set((existingProjects || []).map(({ id }) => id));
  const isNewProject = !existingProjectIds.has(record.id);
  if (isNewProject && existingProjectIds.size >= MAX_CODE_PROJECTS) {
    throw new Error("The project limit was reached. Delete a project before adding another.");
  }

  const versionsByProject = new Map();
  for (const version of existingVersions || []) {
    const projectVersions = versionsByProject.get(version.project_id) || [];
    projectVersions.push(version);
    versionsByProject.set(version.project_id, projectVersions);
  }

  const { versions, ...projectPayload } = record;
  const previousVersions = versionsByProject.get(record.id) || [];
  const nextStorageLength = (existingProjects || []).reduce((total, item) => {
    if (item.id === record.id) return total;
    return (
      total +
      JSON.stringify({
        ...item.payload,
        id: item.id,
        versions: versionsByProject.get(item.id) || [],
      }).length
    );
  }, 0) + JSON.stringify(record).length;
  if (nextStorageLength > MAX_CODE_PROJECT_STORAGE_LENGTH) {
    throw new Error("Code project storage is full. Remove old versions or projects.");
  }

  const { error: projectError } = await client.from("account_coder_projects").upsert(
    {
      id: record.id,
      owner_id: ownerId,
      payload: projectPayload,
      created_at: record.createdAt,
      updated_at: record.updatedAt,
    },
    { onConflict: "id,owner_id" },
  );
  throwIfSupabaseError(projectError, "save code project");

  if (versions.length) {
    const { error: versionError } = await client.from("account_coder_versions").upsert(
      versions.map((version) => ({
        id: version.id,
        owner_id: ownerId,
        project_id: record.id,
        code: version.code,
        language: version.language,
        label: version.label,
        created_at: version.createdAt,
      })),
      { onConflict: "id,owner_id,project_id" },
    );
    throwIfSupabaseError(versionError, "save code project versions");
  }

  const currentIds = new Set(versions.map((version) => version.id));
  for (const version of previousVersions || []) {
    if (currentIds.has(version.id)) continue;
    const { error } = await client
      .from("account_coder_versions")
      .delete()
      .eq("project_id", record.id)
      .eq("id", version.id)
      .eq("owner_id", ownerId);
    throwIfSupabaseError(error, "remove an old code project version");
  }
}

export async function deleteCodeProject(id, expectedUserId) {
  const client = await getOptionalAccountClient();
  if (!client) {
    if (expectedUserId) throw new Error("The signed-in account is unavailable.");
    return codeProjectStorage.deleteProject(id);
  }
  const ownerId = await getAccountUserId(client);
  if (expectedUserId && ownerId !== expectedUserId) {
    throw new Error("The signed-in account changed before the project could be deleted.");
  }
  const { error } = await client
    .from("account_coder_projects")
    .delete()
    .eq("id", id)
    .eq("owner_id", ownerId);
  throwIfSupabaseError(error, "delete code project");
}

export async function loadActiveCodeProjectId(expectedUserId) {
  const client = await getOptionalAccountClient();
  if (!client) {
    if (expectedUserId) throw new Error("The signed-in account is unavailable.");
    return codeProjectStorage.loadActiveProjectId();
  }
  const ownerId = await getAccountUserId(client);
  if (expectedUserId && ownerId !== expectedUserId) {
    throw new Error("The signed-in account changed before project selection could be loaded.");
  }
  const { data, error } = await client
    .from("account_preferences")
    .select("preferences")
    .eq("owner_id", ownerId)
    .maybeSingle();
  throwIfSupabaseError(error, "load account preferences");
  const id = data?.preferences?.activeCodeProjectId;
  return typeof id === "string" ? id : null;
}

export async function saveActiveCodeProjectId(id, expectedUserId) {
  const client = await getOptionalAccountClient();
  if (!client) {
    if (expectedUserId) throw new Error("The signed-in account is unavailable.");
    return codeProjectStorage.saveActiveProjectId(id);
  }
  const ownerId = await getAccountUserId(client);
  if (expectedUserId && ownerId !== expectedUserId) {
    throw new Error("The signed-in account changed before project selection could be saved.");
  }
  const { data, error: readError } = await client
    .from("account_preferences")
    .select("preferences")
    .eq("owner_id", ownerId)
    .maybeSingle();
  throwIfSupabaseError(readError, "load account preferences");
  const updates = {
    preferences: { ...(data?.preferences || {}), activeCodeProjectId: id },
    updated_at: new Date().toISOString(),
  };
  if (data) {
    const { error } = await client
      .from("account_preferences")
      .update(updates)
      .eq("owner_id", ownerId);
    throwIfSupabaseError(error, "save code project selection");
  } else {
    const { error } = await client
      .from("account_preferences")
      .insert({ owner_id: ownerId, ...updates });
    throwIfSupabaseError(error, "save code project selection");
  }
}
