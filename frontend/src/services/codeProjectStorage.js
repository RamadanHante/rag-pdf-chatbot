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

export const loadCodeProjects = () => codeProjectStorage.loadProjects();
export const saveCodeProject = (project) => codeProjectStorage.saveProject(project);
export const deleteCodeProject = (id) => codeProjectStorage.deleteProject(id);
export const loadActiveCodeProjectId = () => codeProjectStorage.loadActiveProjectId();
export const saveActiveCodeProjectId = (id) =>
  codeProjectStorage.saveActiveProjectId(id);
