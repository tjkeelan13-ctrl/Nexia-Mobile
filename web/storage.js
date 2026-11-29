const DATABASE = 'nexia-mobile';
const STORES = ['packages', 'saves', 'settings'];
const MAX_SAVE_BYTES = 16 * 1024 * 1024;

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      for (const name of STORES) request.result.createObjectStore(name);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Close other Nexia Mobile windows and try again.'));
  });
}

function run(db, stores, mode, operation) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(stores, mode);
    const request = operation(transaction);
    transaction.oncomplete = () => resolve(request?.result);
    transaction.onabort = () => reject(transaction.error ?? new Error('Storage transaction aborted'));
  });
}

export async function openStorage() {
  const db = await openDatabase();
  db.onversionchange = () => db.close();
  const get = (name, key) => run(db, [name], 'readonly', (tx) => tx.objectStore(name).get(key));
  const put = (name, key, value) => run(db, [name], 'readwrite', (tx) => tx.objectStore(name).put(value, key));
  let useByteStorage = false;

  function putActivePackage(record) {
    const id = record.metadata.id;
    return run(db, ['packages', 'settings'], 'readwrite', (tx) => {
      const packages = tx.objectStore('packages');
      const settings = tx.objectStore('settings');
      const previous = settings.get('active-package');
      previous.onsuccess = () => {
        const write = packages.put(record, id);
        write.onsuccess = () => {
          if (previous.result && previous.result !== id) packages.delete(previous.result);
          settings.put(id, 'active-package');
        };
      };
    });
  }

  return {
    async importPackage(metadata, file) {
      if (!useByteStorage) {
        try {
          await putActivePackage({ metadata, file });
          return;
        } catch (error) {
          if (!['UnknownError', 'DataCloneError'].includes(error.name)) throw error;
          useByteStorage = true;
        }
      }
      const bytes = await file.arrayBuffer();
      await putActivePackage({ metadata, bytes });
    },
    async activePackage() {
      const record = await run(db, ['packages', 'settings'], 'readonly', (tx) => {
        const active = tx.objectStore('settings').get('active-package');
        const result = {};
        active.onsuccess = () => {
          if (!active.result) return;
          const entry = tx.objectStore('packages').get(active.result);
          entry.onsuccess = () => { result.result = entry.result; };
        };
        return result;
      });
      if (!record) return undefined;
      useByteStorage ||= !record.file;
      return { metadata: record.metadata, file: record.file ?? new Blob([record.bytes]) };
    },
    async clearActivePackage() {
      await run(db, ['packages', 'settings'], 'readwrite', (tx) => {
        const settings = tx.objectStore('settings');
        const active = settings.get('active-package');
        active.onsuccess = () => {
          if (active.result) tx.objectStore('packages').delete(active.result);
          settings.delete('active-package');
        };
      });
    },
    saveSlot(packageId) {
      if (!/^[a-f0-9]{64}$/.test(packageId)) throw new TypeError('Invalid package identifier');
      return {
        load: async () => (await get('saves', packageId)) ?? null,
        commit: async (bytes) => {
          if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_SAVE_BYTES) {
            throw new TypeError('Invalid save data');
          }
          await put('saves', packageId, bytes);
        },
      };
    },
    loadDiagnostics: async () => (await get('settings', 'diagnostics')) ?? [],
    storeDiagnostics: (events) => put('settings', 'diagnostics', events),
  };
}
