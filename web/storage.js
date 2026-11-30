const DATABASE = 'nexia-mobile';
const STORES = ['packages', 'saves', 'settings'];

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
    const transaction = mode === 'readwrite' && stores.includes('saves')
      ? db.transaction(stores, mode, { durability: 'strict' }) : db.transaction(stores, mode);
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

  function saveSlot(packageId) {
    if (!/^[a-f0-9]{64}$/.test(packageId)) throw new TypeError('Invalid package identifier');
    let pending = Promise.resolve();

    async function inspect(record) {
      const { checkedSnapshot } = await import('./engine/save-data.mjs');
      const [current, previous] = await Promise.all([
        checkedSnapshot(record instanceof Uint8Array ? record : record?.current),
        checkedSnapshot(record?.previous),
      ]);
      return { current: current ?? previous, previous: current ? previous : null,
        recovered: Boolean(!current && previous), damaged: Boolean(record && !current && !previous) };
    }

    async function update(change) {
      const { equalBytes } = await import('./engine/save-data.mjs');
      for (let attempt = 0; attempt < 4; attempt++) {
        const before = await get('saves', packageId);
        const state = await inspect(before);
        const data = change(state);
        if (!data) return;
        const updated = await run(db, ['saves'], 'readwrite', (tx) => {
          const saves = tx.objectStore('saves');
          const confirmed = saves.get(packageId);
          const result = { result: false };
          confirmed.onsuccess = () => {
            const latest = confirmed.result;
            const same = before === undefined ? latest === undefined
              : before instanceof Uint8Array ? equalBytes(before, latest)
              : latest !== undefined && !(latest instanceof Uint8Array) && before?.revision === latest?.revision;
            if (!same) return;
            saves.put({ ...data, revision: crypto.randomUUID() }, packageId);
            result.result = true;
            tx.commit?.();
          };
          return result;
        });
        if (updated) return;
      }
      throw new Error('Save changed in another window');
    }

    function queue(work) {
      const saved = pending.then(work);
      pending = saved.catch(() => {});
      return saved;
    }

    return {
      async inspect() { return inspect(await get('saves', packageId)); },
      async load() {
        const state = await inspect(await get('saves', packageId));
        if (state.damaged) throw new Error('Game save could not be recovered');
        return state.current?.bytes ?? null;
      },
      commit: (bytes) => queue(async () => {
        const { equalBytes, snapshot } = await import('./engine/save-data.mjs');
        const current = await snapshot(bytes);
        await update((state) => {
          if (state.damaged) throw new Error('Game save could not be recovered');
          const same = state.current && equalBytes(state.current.hash, current.hash);
          if (same && !state.recovered) return;
          return { current, previous: same ? null : state.current };
        });
      }),
      flush: () => pending,
      restorePrevious: () => queue(() => update(({ current, previous }) => {
        if (!previous) throw new Error('No earlier save is available');
        return { current: previous, previous: current };
      })),
      restoreBackup: (file) => queue(async () => {
        const { equalBytes, readBackup } = await import('./engine/save-data.mjs');
        const current = await readBackup(file, packageId);
        await update((state) => {
          if (state.current && equalBytes(state.current.hash, current.hash) && !state.recovered) return;
          return { current, previous: state.current };
        });
      }),
    };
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
    saveSlot,
    loadDiagnostics: async () => (await get('settings', 'diagnostics')) ?? [],
    storeDiagnostics: (events) => put('settings', 'diagnostics', events),
  };
}
