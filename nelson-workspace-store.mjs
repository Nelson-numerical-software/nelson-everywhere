// Copyright (c) 2016-present Allan CORNET (Nelson)
// SPDX-License-Identifier: LGPL-3.0-or-later

const DATABASE_NAME = "nelson-webassembly-workspace";
const DATABASE_VERSION = 2;
const FILE_STORE = "files";
const DIRECTORY_STORE = "directories";

function fileRecord(path, data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  // IndexedDB snapshots the value itself. Only copy views of a larger buffer.
  return {
    path,
    data:
      bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? bytes.buffer
        : bytes.slice().buffer,
  };
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error || new Error("IndexedDB request failed"));
  });
}

function transactionFinished(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error || new Error("IndexedDB transaction failed"));
    transaction.onabort = () =>
      reject(transaction.error || new Error("IndexedDB transaction aborted"));
  });
}

async function openDatabase(factory) {
  const request = factory.open(DATABASE_NAME, DATABASE_VERSION);
  request.onupgradeneeded = () => {
    const database = request.result;
    if (!database.objectStoreNames.contains(FILE_STORE)) {
      database.createObjectStore(FILE_STORE, { keyPath: "path" });
    }
    if (!database.objectStoreNames.contains(DIRECTORY_STORE)) {
      database.createObjectStore(DIRECTORY_STORE, { keyPath: "path" });
    }
  };
  return requestResult(request);
}

class DisabledWorkspaceStore {
  available = false;

  async load() {
    return new Map();
  }

  async replace() {}

  async loadWorkspace() {
    return { files: new Map(), directories: new Set() };
  }

  async replaceWorkspace() {}

  async clear() {}
}

export class IndexedDbWorkspaceStore {
  available = true;
  #database;

  constructor(factory) {
    this.#database = openDatabase(factory);
  }

  async load() {
    const database = await this.#database;
    const transaction = database.transaction(FILE_STORE, "readonly");
    const records = await requestResult(
      transaction.objectStore(FILE_STORE).getAll(),
    );
    await transactionFinished(transaction);
    return new Map(
      records.map(({ path, data }) => [
        String(path),
        data instanceof Uint8Array ? data : new Uint8Array(data),
      ]),
    );
  }

  async replace(files) {
    const database = await this.#database;
    const transaction = database.transaction(FILE_STORE, "readwrite");
    const finished = transactionFinished(transaction);
    const store = transaction.objectStore(FILE_STORE);
    store.clear();
    for (const [path, data] of files) {
      store.put(fileRecord(path, data));
    }
    await finished;
  }

  async loadWorkspace() {
    const database = await this.#database;
    const transaction = database.transaction(
      [FILE_STORE, DIRECTORY_STORE],
      "readonly",
    );
    const [fileRecords, directoryRecords] = await Promise.all([
      requestResult(transaction.objectStore(FILE_STORE).getAll()),
      requestResult(transaction.objectStore(DIRECTORY_STORE).getAll()),
    ]);
    await transactionFinished(transaction);
    return {
      files: new Map(
        fileRecords.map(({ path, data }) => [
          String(path),
          data instanceof Uint8Array ? data : new Uint8Array(data),
        ]),
      ),
      directories: new Set(directoryRecords.map(({ path }) => String(path))),
    };
  }

  async replaceWorkspace(files, directories) {
    const database = await this.#database;
    const transaction = database.transaction(
      [FILE_STORE, DIRECTORY_STORE],
      "readwrite",
    );
    const finished = transactionFinished(transaction);
    const fileStore = transaction.objectStore(FILE_STORE);
    const directoryStore = transaction.objectStore(DIRECTORY_STORE);
    fileStore.clear();
    directoryStore.clear();
    for (const [path, data] of files) {
      fileStore.put(fileRecord(path, data));
    }
    for (const path of directories) directoryStore.put({ path });
    await finished;
  }

  async clear() {
    const database = await this.#database;
    const transaction = database.transaction(
      [FILE_STORE, DIRECTORY_STORE],
      "readwrite",
    );
    const finished = transactionFinished(transaction);
    transaction.objectStore(FILE_STORE).clear();
    transaction.objectStore(DIRECTORY_STORE).clear();
    await finished;
  }
}

export function createWorkspaceStore(factory = globalThis.indexedDB) {
  if (!factory || typeof factory.open !== "function") {
    return new DisabledWorkspaceStore();
  }
  return new IndexedDbWorkspaceStore(factory);
}
