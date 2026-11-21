// 配对信息存 IndexedDB（密钥只在这里；不用 localStorage，不进 URL / 日志）。

const DB = 'flagship-mobile'
const STORE = 'kv'

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1)
    req.onupgradeneeded = () => req.result.createObjectStore(STORE)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function tx(mode, fn) {
  const db = await open()
  try {
    return await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode)
      const req = fn(t.objectStore(STORE))
      t.oncomplete = () => resolve(req.result)
      t.onerror = () => reject(t.error)
    })
  } finally {
    db.close()
  }
}

export const getPairing = () => tx('readonly', (s) => s.get('pairing'))
export const savePairing = (p) => tx('readwrite', (s) => s.put(p, 'pairing'))
export const clearPairing = () => tx('readwrite', (s) => s.delete('pairing'))
