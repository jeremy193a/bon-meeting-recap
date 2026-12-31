// Tự lưu nháp TRONG LÚC ghi âm: mỗi vài giây ghi thêm một đoạn vào IndexedDB, nên trang bị văng
// thì chỉ mất vài giây cuối. Dùng DB riêng (không nâng version BonRecapDB) để bản nháp kiểu cũ
// còn nằm trong máy người dùng vẫn đọc được và tab cũ đang mở không chặn việc mở DB.
(function (root) {
  const DB_NAME = 'BonRecapLive';
  const FLUSH_MS = 3000;
  const MAX_AGE_MS = 24 * 60 * 60 * 1000;
  const LOCK_PREFIX = 'bon-recap-live-';

  let dbPromise = null;

  function openDB() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          req.result.createObjectStore('sessions', { keyPath: 'id' });
          req.result.createObjectStore('chunks', { keyPath: ['sessionId', 'seq'] });
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onclose = () => { dbPromise = null; };
          db.onversionchange = () => { db.close(); dbPromise = null; };
          resolve(db);
        };
        req.onerror = () => reject(req.error);
      });
      dbPromise.catch(() => { dbPromise = null; });
    }
    return dbPromise;
  }

  // Chạy fn trong một transaction, chỉ xong khi transaction đã ghi hẳn.
  async function withTx(mode, fn) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['sessions', 'chunks'], mode);
      const req = fn(tx.objectStore('sessions'), tx.objectStore('chunks'));
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    });
  }

  function chunkRange(id) {
    return IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
  }

  function remove(id) {
    return withTx('readwrite', (sessions, chunks) => {
      sessions.delete(id);
      chunks.delete(chunkRange(id));
    });
  }

  // Khoá do chính trang đang ghi giữ; trang chết thì trình duyệt tự nhả. Nhờ vậy tab khác
  // không mời khôi phục một bản vẫn đang ghi.
  function holdLock(id) {
    if (!root.navigator.locks) return () => {};
    let release = () => {};
    const held = new Promise((resolve) => { release = resolve; });
    root.navigator.locks.request(LOCK_PREFIX + id, () => held).catch(() => {});
    return release;
  }

  async function lockedIds() {
    if (!root.navigator.locks) return new Set();
    try {
      const { held } = await root.navigator.locks.query();
      return new Set(held.filter((l) => l.name.startsWith(LOCK_PREFIX)).map((l) => l.name.slice(LOCK_PREFIX.length)));
    } catch {
      return new Set();
    }
  }

  function start({ mimeType, getInfo, onSaved, onError }) {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const startedAt = Date.now();
    const releaseLock = holdLock(id);
    let pending = [];
    let seq = 0;
    let lastFlush = 0;
    let discarded = false;
    let queue = Promise.resolve();

    function flush() {
      lastFlush = Date.now();
      queue = queue.then(async () => {
        if (discarded || pending.length === 0) return;
        const parts = pending;
        pending = [];
        try {
          // ArrayBuffer thay vì Blob: Safari từng lỗi khi giữ Blob trong IndexedDB.
          const data = await new Blob(parts).arrayBuffer();
          await withTx('readwrite', (sessions, chunks) => {
            chunks.put({ sessionId: id, seq, data });
            sessions.put({ id, mimeType, startedAt, updatedAt: Date.now(), ...getInfo() });
          });
          seq += 1;
          if (onSaved) onSaved();
        } catch (err) {
          pending = parts.concat(pending); // giữ đúng thứ tự, lần sau ghi lại
          if (onError) onError(err);
        }
      });
      return queue;
    }

    return {
      id,
      append(blob) {
        pending.push(blob);
        // Trang bị ẩn (chuyển app, khoá màn hình) dễ bị trình duyệt dẹp: ghi ngay từng đoạn.
        if (root.document.hidden || Date.now() - lastFlush >= FLUSH_MS) flush();
      },
      flush,
      // Trả về true nếu toàn bộ âm thanh đã nằm trong máy.
      async finish() {
        await flush();
        return pending.length === 0 && seq > 0;
      },
      async discard() {
        discarded = true;
        await queue;
        await remove(id).catch(() => {});
        releaseLock();
      },
    };
  }

  // Bản mới nhất có thể khôi phục (bỏ qua bản đang ghi ở tab khác), đồng thời dọn bản quá 24 giờ.
  async function latest() {
    const all = (await withTx('readonly', (sessions) => sessions.getAll())) || [];
    const locked = await lockedIds();
    const free = all.filter((s) => !locked.has(s.id));
    const expired = free.filter((s) => Date.now() - s.updatedAt > MAX_AGE_MS);
    for (const s of expired) await remove(s.id).catch(() => {});
    return free.filter((s) => !expired.includes(s)).sort((a, b) => b.updatedAt - a.updatedAt)[0] || null;
  }

  async function loadBlob(session) {
    const chunks = await withTx('readonly', (_sessions, store) => store.getAll(chunkRange(session.id)));
    return new Blob(chunks.map((c) => c.data), { type: session.mimeType });
  }

  root.LiveDraft = { start, latest, loadBlob, remove };
})(window);
