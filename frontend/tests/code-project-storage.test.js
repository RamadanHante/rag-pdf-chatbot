import assert from "node:assert/strict";
import {
  createCodeProjectStorage,
  createProjectRecord,
  createProjectVersion,
  MAX_PROJECT_SOURCE_LENGTH,
} from "../src/services/codeProjectStorage.js";

class FakeRequest {
  onsuccess = null;
  onerror = null;
  onupgradeneeded = null;
  onblocked = null;
  result = undefined;
  error = null;
}

class FakeTransaction {
  constructor(database, storeNames, mode) {
    this.database = database;
    this.storeNames = Array.isArray(storeNames) ? storeNames : [storeNames];
    this.mode = mode;
    this.oncomplete = null;
    this.onerror = null;
    this.onabort = null;
    this.error = null;
  }

  objectStore(name) {
    assert.ok(this.storeNames.includes(name));
    const records = this.database.stores.get(name);
    const keyPath = this.database.keyPaths.get(name);
    const request = (operation) => {
      const result = new FakeRequest();
      setTimeout(() => {
        try {
          result.result = structuredClone(operation());
          result.onsuccess?.();
        } catch (error) {
          result.error = error;
          this.error = error;
          result.onerror?.();
          this.onabort?.();
          return;
        }
        queueMicrotask(() => this.oncomplete?.());
      }, 0);
      return result;
    };

    return {
      getAll: () => request(() => [...records.values()]),
      get: (key) => request(() => records.get(key)),
      put: (record) => request(() => {
        if (this.mode !== "readwrite") throw new Error("Read-only transaction");
        records.set(record[keyPath], record);
        return record[keyPath];
      }),
      delete: (key) => request(() => {
        if (this.mode !== "readwrite") throw new Error("Read-only transaction");
        records.delete(key);
      }),
    };
  }

  abort() {
    this.onabort?.();
  }
}

class FakeDatabase {
  constructor() {
    this.stores = new Map();
    this.keyPaths = new Map();
    this.objectStoreNames = { contains: (name) => this.stores.has(name) };
    this.onversionchange = null;
  }

  createObjectStore(name, options) {
    this.stores.set(name, new Map());
    this.keyPaths.set(name, options.keyPath);
  }

  transaction(storeNames, mode) {
    return new FakeTransaction(this, storeNames, mode);
  }

  close() {}
}

class FakeIndexedDB {
  constructor() {
    this.databases = new Map();
  }

  open(name, version) {
    const request = new FakeRequest();
    setTimeout(() => {
      let database = this.databases.get(name);
      if (!database) {
        database = new FakeDatabase();
        database.version = 0;
        this.databases.set(name, database);
      }
      if (database.version < version) {
        database.version = version;
        request.result = database;
        request.onupgradeneeded?.();
      }
      request.result = database;
      request.onsuccess?.();
    }, 0);
    return request;
  }
}

const indexedDB = new FakeIndexedDB();
const storage = createCodeProjectStorage(() => indexedDB);
const firstProject = createProjectRecord({
  name: "First project",
  language: "HTML",
  code: "<main>First</main>",
});
const secondProject = createProjectRecord({
  name: "Second project",
  language: "Python",
  code: "print('second')",
});

await storage.saveProject(firstProject);
await storage.saveProject(secondProject);
await storage.saveActiveProjectId(secondProject.id);

const afterRefresh = createCodeProjectStorage(() => indexedDB);
const restoredProjects = await afterRefresh.loadProjects();
assert.equal(restoredProjects.length, 2);
assert.ok(restoredProjects.some((project) => project.id === firstProject.id));
assert.equal(await afterRefresh.loadActiveProjectId(), secondProject.id);

const renamedProject = {
  ...firstProject,
  name: "Renamed project",
  code: "<main>Edited source</main>",
  updatedAt: new Date(Date.now() + 1000).toISOString(),
};
await afterRefresh.saveProject(renamedProject);
assert.equal(
  (await createCodeProjectStorage(() => indexedDB).loadProjects())[0].name,
  "Renamed project",
);

await afterRefresh.deleteProject(secondProject.id);
assert.deepEqual(
  (await createCodeProjectStorage(() => indexedDB).loadProjects()).map((project) => project.id),
  [firstProject.id],
);

await assert.rejects(
  storage.saveProject({
    ...firstProject,
    code: "x".repeat(MAX_PROJECT_SOURCE_LENGTH + 1),
  }),
  /storage limits/,
);
await assert.rejects(
  createCodeProjectStorage(() => undefined).loadProjects(),
  /IndexedDB is not available/,
);

const limitedStorage = createCodeProjectStorage(() => new FakeIndexedDB());
for (let index = 0; index < 6; index += 1) {
  const project = createProjectRecord({
    name: `Large project ${index}`,
    language: "text",
    code: "x".repeat(MAX_PROJECT_SOURCE_LENGTH),
  });
  project.versions = Array.from({ length: 20 }, (_, versionIndex) =>
    createProjectVersion(
      "y".repeat(MAX_PROJECT_SOURCE_LENGTH),
      "text",
      `Version ${versionIndex}`,
    ),
  );
  if (index < 4) {
    await limitedStorage.saveProject(project);
  } else {
    await assert.rejects(
      limitedStorage.saveProject(project),
      /storage is full/,
    );
    break;
  }
}
console.log("Code project IndexedDB persistence, versioning, limits, and failure checks passed.");
