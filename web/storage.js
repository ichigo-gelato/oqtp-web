let database;
export async function db() {
  if (!database) database = new Promise((resolve, reject) => {
    const request = indexedDB.open('oqtp-preview-v1', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('frames');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return database;
}
export async function commit(writes) {
  if (!writes.length) return;
  const database = await db();
  await new Promise((resolve, reject) => {
    const tx = database.transaction('frames', 'readwrite', { durability: 'strict' });
    const store = tx.objectStore('frames');
    for (const { key, bytes } of writes) store.put(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), key);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error || new Error('STORAGE_FAILED'));
    tx.onabort = () => reject(tx.error || new Error('STORAGE_FAILED'));
  });
}
export async function listSessions() {
  const database = await db();
  return new Promise((resolve, reject) => {
    const sessions = [];
    const request = database.transaction('frames').objectStore('frames').openKeyCursor();
    request.onsuccess = () => {
      const c = request.result;
      if (!c) return resolve(sessions);
      if (c.key.endsWith('/manifest')) sessions.push(c.key.slice(0, -9));
      c.continue();
    };
    request.onerror = () => reject(request.error);
  });
}
export async function sessionManifest(session) {
  const database = await db();
  return new Promise((resolve, reject) => {
    const r = database.transaction('frames').objectStore('frames').get(`${session}/manifest`);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
export async function* sessionFrames(session) {
  // Read bounded batches so a large stored transfer is not duplicated in JS memory.
  const database = await db();
  let lower = `${session}/data/`;
  let exclusive = false;
  while (true) {
    const batch = await new Promise((resolve, reject) => {
      const rows = [];
      const range = IDBKeyRange.bound(lower, `${session}/data/\uffff`, exclusive, false);
      const request = database.transaction('frames').objectStore('frames').openCursor(range);
      request.onsuccess = () => {
        const c = request.result;
        if (!c || rows.length >= 32) return resolve(rows);
        rows.push({ key: c.key, bytes: c.value }); c.continue();
      };
      request.onerror = () => reject(request.error);
    });
    if (!batch.length) break;
    for (const row of batch) yield row.bytes;
    lower = batch.at(-1).key; exclusive = true;
  }
}
export async function deleteSession(session) {
  const database = await db();
  return new Promise((resolve, reject) => {
    const tx = database.transaction('frames', 'readwrite');
    tx.objectStore('frames').delete(IDBKeyRange.bound(`${session}/`, `${session}/\uffff`));
    tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
  });
}
