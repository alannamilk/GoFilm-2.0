/**
 * 基于 IndexedDB 的离线下载历史与本地文件句柄持久化管理
 * 支持在 Chrome / Edge 中通过 FileSystemDirectoryHandle / FileSystemFileHandle
 * 直接从网页内一键永久删除本地磁盘上的已下载视频文件，释放硬盘空间。
 */

const DB_NAME = 'gofilm_offline_downloads_v1'
const DB_VERSION = 1
const STORE_HISTORY = 'history'
const STORE_SETTINGS = 'settings'
const KEY_DOWNLOAD_DIR = 'downloadDir'

export interface DownloadRecord {
  id: string
  fileName: string
  title: string
  pageUrl: string
  streamUrl: string
  sizeBytes: number
  createdAt: number
  dirName: string
  canDirectDelete: boolean
  dirHandle?: FileSystemDirectoryHandle | null
  fileHandle?: FileSystemFileHandle | null
}

interface DirSetting {
  key: string
  name: string
  handle: FileSystemDirectoryHandle
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE_HISTORY)) {
        const store = db.createObjectStore(STORE_HISTORY, { keyPath: 'id' })
        store.createIndex('createdAt', 'createdAt', { unique: false })
      }
      if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
        db.createObjectStore(STORE_SETTINGS, { keyPath: 'key' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

export function isDirectoryPickerSupported(): boolean {
  return typeof (window as any).showDirectoryPicker === 'function'
}

export async function ensureHandlePermission(
  handle: FileSystemHandle | null | undefined,
  mode: 'read' | 'readwrite' = 'readwrite'
): Promise<boolean> {
  if (!handle) return false
  const anyHandle = handle as any
  try {
    if (typeof anyHandle.queryPermission === 'function') {
      const q = await anyHandle.queryPermission({ mode })
      if (q === 'granted') return true
    }
    if (typeof anyHandle.requestPermission === 'function') {
      const r = await anyHandle.requestPermission({ mode })
      return r === 'granted'
    }
    return true
  } catch {
    return false
  }
}

export async function getSavedDownloadDir(): Promise<FileSystemDirectoryHandle | null> {
  try {
    const db = await openDb()
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_SETTINGS, 'readonly')
      const req = tx.objectStore(STORE_SETTINGS).get(KEY_DOWNLOAD_DIR)
      req.onsuccess = () => {
        const val = req.result as DirSetting | undefined
        resolve(val?.handle || null)
      }
      req.onerror = () => resolve(null)
    })
  } catch {
    return null
  }
}

export async function saveDownloadDir(handle: FileSystemDirectoryHandle): Promise<void> {
  const db = await openDb()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_SETTINGS, 'readwrite')
    tx.objectStore(STORE_SETTINGS).put({
      key: KEY_DOWNLOAD_DIR,
      name: handle.name,
      handle,
    } as DirSetting)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
}

export async function pickAndSaveDownloadDir(): Promise<FileSystemDirectoryHandle | null> {
  const picker = (window as any).showDirectoryPicker
  if (typeof picker !== 'function') return null
  const handle: FileSystemDirectoryHandle = await picker({
    id: 'gofilm-offline-videos',
    mode: 'readwrite',
    startIn: 'downloads',
  })
  await saveDownloadDir(handle)
  return handle
}

/**
 * 在目录中解析不重名的可用文件名，避免覆盖已有影片
 */
export async function resolveUniqueFileName(
  dirHandle: FileSystemDirectoryHandle,
  desiredName: string
): Promise<string> {
  const dotIdx = desiredName.lastIndexOf('.')
  const base = dotIdx > 0 ? desiredName.slice(0, dotIdx) : desiredName
  const ext = dotIdx > 0 ? desiredName.slice(dotIdx) : ''

  let candidate = desiredName
  for (let n = 2; n <= 99; n++) {
    try {
      await dirHandle.getFileHandle(candidate, { create: false })
      candidate = `${base} (${n})${ext}`
    } catch {
      // 文件不存在，可用
      return candidate
    }
  }
  return `${base}_${Date.now()}${ext}`
}

export async function listDownloadRecords(): Promise<DownloadRecord[]> {
  try {
    const db = await openDb()
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_HISTORY, 'readonly')
      const req = tx.objectStore(STORE_HISTORY).getAll()
      req.onsuccess = () => {
        const arr = (req.result as DownloadRecord[]) || []
        arr.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        resolve(arr)
      }
      req.onerror = () => resolve([])
    })
  } catch {
    return []
  }
}

export async function addDownloadRecord(record: DownloadRecord): Promise<void> {
  const db = await openDb()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_HISTORY, 'readwrite')
    tx.objectStore(STORE_HISTORY).put(record)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
}

export async function removeDownloadRecordOnly(id: string): Promise<void> {
  const db = await openDb()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_HISTORY, 'readwrite')
    tx.objectStore(STORE_HISTORY).delete(id)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
}

/**
 * 真正删除本地磁盘上的已下载视频文件，并移除对应历史记录
 */
export async function deleteDownloadedFileAndRecord(
  record: DownloadRecord
): Promise<{ fileDeleted: boolean; reason?: string }> {
  let fileDeleted = false
  let reason: string | undefined

  // 1. 优先通过目录句柄删除（兼容性最好）
  const dirHandle = record.dirHandle || (await getSavedDownloadDir())
  if (dirHandle && record.canDirectDelete) {
    const granted = await ensureHandlePermission(dirHandle, 'readwrite')
    if (granted) {
      try {
        await dirHandle.removeEntry(record.fileName)
        fileDeleted = true
      } catch (err: any) {
        if (err?.name === 'NotFoundError') {
          // 文件原本已不在硬盘上，视为已清理
          fileDeleted = true
          reason = '本地文件已不存在，已清理记录'
        } else {
          reason = err?.message || '目录删除失败'
        }
      }
    } else {
      reason = '未授予文件夹写入权限'
    }
  }

  // 2. 尝试通过单文件句柄删除（Chrome 111+ 原生支持 fileHandle.remove()）
  if (!fileDeleted && record.fileHandle && typeof (record.fileHandle as any).remove === 'function') {
    const granted = await ensureHandlePermission(record.fileHandle, 'readwrite')
    if (granted) {
      try {
        await (record.fileHandle as any).remove()
        fileDeleted = true
      } catch (err: any) {
        if (err?.name === 'NotFoundError') {
          fileDeleted = true
          reason = '本地文件已不存在，已清理记录'
        } else {
          reason = err?.message || '文件删除失败'
        }
      }
    }
  }

  // 删除历史记录
  await removeDownloadRecordOnly(record.id)
  return { fileDeleted, reason }
}
