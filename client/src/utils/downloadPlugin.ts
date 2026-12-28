import { Events, Plugin } from 'xgplayer'
import { ElMessage } from 'element-plus'
import { filterM3u8Ads, loadAdSkipConfig } from './adSkipPlugin'
import { StreamingTsToMp4Muxer } from './tsToMp4Stream'
import {
  addDownloadRecord,
  deleteDownloadedFileAndRecord,
  ensureHandlePermission,
  getSavedDownloadDir,
  isDirectoryPickerSupported,
  listDownloadRecords,
  pickAndSaveDownloadDir,
  resolveUniqueFileName,
  type DownloadRecord,
} from './downloadHistory'

const { POSITIONS } = Plugin

interface SegmentTask {
  index: number
  url: string
  duration: number
  discontinuity: boolean
  keyUrl?: string
  iv?: Uint8Array
  mediaSeq: number
}

function sanitizeFilename(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|\r\n]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned || 'video'
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function formatShortTime(ts: number): string {
  const d = new Date(ts)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${mi}`
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/i, '').padStart(32, '0')
  const out = new Uint8Array(16)
  for (let i = 0; i < 16; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0
  }
  return out
}

function seqToIv(seq: number): Uint8Array {
  const iv = new Uint8Array(16)
  let val = seq
  for (let i = 15; i >= 0 && val > 0; i--) {
    iv[i] = val & 0xff
    val = Math.floor(val / 256)
  }
  return iv
}

function parseKeyAttrs(line: string): Record<string, string> {
  const res: Record<string, string> = {}
  const body = line.slice(line.indexOf(':') + 1)
  const regex = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/g
  let match: RegExpExecArray | null
  while ((match = regex.exec(body)) !== null) {
    res[match[1]] = match[3] !== undefined ? match[3] : match[4]
  }
  return res
}

/**
 * 解析 HLS 媒体播放列表（自动处理 Master Playlist 嵌套）
 */
export async function resolveHlsSegments(
  inputUrl: string,
  stripAds: boolean,
  signal: AbortSignal
): Promise<{
  mediaUrl: string
  segments: SegmentTask[]
  removedAdCount: number
}> {
  let currentUrl = inputUrl
  let text = ''

  for (let depth = 0; depth < 3; depth++) {
    const resp = await fetch(currentUrl, { mode: 'cors', signal })
    if (!resp.ok) {
      throw new Error(`播放列表请求失败 (HTTP ${resp.status})`)
    }
    currentUrl = resp.url || currentUrl
    text = await resp.text()
    if (text.includes('#EXTINF:')) {
      break
    }
    const lines = text.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim())
    let bestUri = ''
    let bestBw = -1
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('#EXT-X-STREAM-INF:')) {
        const bwMatch = lines[i].match(/BANDWIDTH=(\d+)/)
        const bw = bwMatch ? parseInt(bwMatch[1], 10) : 0
        const nextLine = lines.slice(i + 1).find((l) => l && !l.startsWith('#'))
        if (nextLine && bw >= bestBw) {
          bestBw = bw
          bestUri = nextLine
        }
      }
    }
    if (!bestUri) {
      bestUri = lines.find((l) => l && !l.startsWith('#') && /\.m3u8(\?|$)/i.test(l)) || ''
    }
    if (!bestUri) {
      throw new Error('未能解析出有效的分片列表')
    }
    currentUrl = new URL(bestUri, currentUrl).toString()
  }

  if (!text.includes('#EXTINF:')) {
    throw new Error('当前链接不是有效的 HLS 播放列表')
  }

  let removedAdCount = 0
  if (stripAds) {
    const cfg = loadAdSkipConfig()
    const filtered = filterM3u8Ads(text, currentUrl, cfg)
    text = filtered.playlist
    removedAdCount = filtered.report.removedCount
  }

  const lines = text.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim())
  let mediaSeq = 0
  let currentKeyUrl: string | undefined
  let currentIv: Uint8Array | undefined
  let pendingDuration = 0
  let pendingDisc = false
  const segments: SegmentTask[] = []

  for (const line of lines) {
    if (!line) continue
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const n = parseInt(line.split(':')[1], 10)
      if (Number.isFinite(n)) mediaSeq = n
      continue
    }
    if (line.startsWith('#EXT-X-DISCONTINUITY')) {
      pendingDisc = true
      continue
    }
    if (line.startsWith('#EXTINF:')) {
      const d = parseFloat(line.slice('#EXTINF:'.length).split(',')[0].trim())
      pendingDuration = Number.isFinite(d) ? d : 0
      continue
    }
    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseKeyAttrs(line)
      if (attrs.METHOD === 'NONE') {
        currentKeyUrl = undefined
        currentIv = undefined
      } else if (attrs.METHOD === 'AES-128' && attrs.URI) {
        currentKeyUrl = new URL(attrs.URI, currentUrl).toString()
        currentIv = attrs.IV ? hexToBytes(attrs.IV) : undefined
      }
      continue
    }
    if (line.startsWith('#')) continue

    const segUrl = new URL(line, currentUrl).toString()
    const idx = segments.length
    segments.push({
      index: idx,
      url: segUrl,
      duration: pendingDuration,
      discontinuity: pendingDisc,
      keyUrl: currentKeyUrl,
      iv: currentIv,
      mediaSeq: mediaSeq + idx,
    })
    pendingDuration = 0
    pendingDisc = false
  }

  return { mediaUrl: currentUrl, segments, removedAdCount }
}

/**
 * 融入 xgplayer 底部控制栏的「无版权/公共领域视频离线下载 + 历史管理 + 一键直删本地文件」插件
 */
export class VideoDownloadPlugin extends Plugin {
  static get pluginName() {
    return 'videoDownload'
  }

  static get defaultConfig() {
    return {
      position: POSITIONS.CONTROLS_RIGHT,
      index: 4,
      getMeta: () => ({ title: 'video', url: '' }),
    }
  }

  private panelOpen = false
  private activeTab: 'current' | 'history' = 'current'
  private downloading = false
  private stripAds = true
  private abortController: AbortController | null = null
  private boundOutsideClick: ((e: MouseEvent) => void) | null = null

  private savedDirHandle: FileSystemDirectoryHandle | null = null
  private historyRecords: DownloadRecord[] = []

  private doneSegs = 0
  private totalSegs = 0
  private downloadedBytes = 0
  private failedSegs = 0
  private statusText = '就绪 · 下载后自动无损封装为标准 MP4'
  private startTs = 0

  constructor(args: any) {
    super(args)
  }

  private getVideoMeta(): { title: string; url: string } {
    const getter = (this.config as any)?.getMeta
    if (typeof getter === 'function') {
      const m = getter()
      if (m && m.url) return m
    }
    return {
      title: 'video',
      url: String((this.player as any)?.config?.url || (this.player as any)?.src || ''),
    }
  }

  private async refreshHistoryAndDir() {
    const [dir, list] = await Promise.all([
      getSavedDownloadDir(),
      listDownloadRecords(),
    ])
    this.savedDirHandle = dir
    this.historyRecords = list
    this.syncUI()
  }

  private renderHistoryList() {
    const root = this.root as HTMLElement | null
    if (!root) return
    const listEl = root.querySelector('.vdl-history-list') as HTMLElement | null
    const summaryEl = root.querySelector('.vdl-history-summary') as HTMLElement | null
    const clearAllBtn = root.querySelector('.vdl-clear-all-btn') as HTMLButtonElement | null
    if (!listEl) return

    const totalBytes = this.historyRecords.reduce((sum, r) => sum + (r.sizeBytes || 0), 0)
    if (summaryEl) {
      summaryEl.textContent =
        this.historyRecords.length > 0
          ? `共 ${this.historyRecords.length} 个 · ${formatBytes(totalBytes)}`
          : '暂无下载记录'
    }
    if (clearAllBtn) {
      clearAllBtn.style.display = this.historyRecords.length > 0 ? 'inline-block' : 'none'
    }

    if (this.historyRecords.length === 0) {
      listEl.innerHTML = `<div class="vdl-history-empty">还没有离线下载记录</div>`
      return
    }

    listEl.innerHTML = this.historyRecords
      .map((rec) => {
        const safeFile = escapeHtml(rec.fileName)
        const dirTag = rec.dirName ? ` · ${escapeHtml(rec.dirName)}` : ''
        const delLabel = rec.canDirectDelete ? '删文件' : '移记录'
        const delTitle = rec.canDirectDelete
          ? '直接从本地硬盘永久删除该视频文件'
          : '当前浏览器不支持直删本地文件，仅移除历史记录'
        return `
          <div class="vdl-history-item" data-id="${escapeHtml(rec.id)}">
            <div class="vdl-history-info">
              <a class="vdl-history-name" href="${escapeHtml(rec.pageUrl || 'javascript:;')}" title="${safeFile}">${safeFile}</a>
              <div class="vdl-history-sub">${formatBytes(rec.sizeBytes)} · ${formatShortTime(rec.createdAt)}${dirTag}</div>
            </div>
            <button type="button" class="vdl-item-del-btn ${rec.canDirectDelete ? 'is-disk' : ''}" data-del-id="${escapeHtml(rec.id)}" title="${delTitle}">${delLabel}</button>
          </div>
        `
      })
      .join('')
  }

  private syncUI() {
    const root = this.root as HTMLElement | null
    if (!root) return

    if (this.downloading) {
      root.classList.add('xgplayer-dl-running')
    } else {
      root.classList.remove('xgplayer-dl-running')
    }

    const pct = this.totalSegs > 0 ? Math.min(100, Math.floor((this.doneSegs / this.totalSegs) * 100)) : 0

    const badge = root.querySelector('.vdl-badge') as HTMLElement | null
    if (badge) {
      if (this.downloading) {
        badge.textContent = `${pct}%`
        badge.style.display = 'flex'
      } else {
        badge.style.display = 'none'
      }
    }

    // Tab 切换状态
    const tabCurrent = root.querySelector('.vdl-tab-current') as HTMLElement | null
    const tabHistory = root.querySelector('.vdl-tab-history') as HTMLElement | null
    const paneCurrent = root.querySelector('.vdl-pane-current') as HTMLElement | null
    const paneHistory = root.querySelector('.vdl-pane-history') as HTMLElement | null

    if (tabCurrent && tabHistory && paneCurrent && paneHistory) {
      tabCurrent.classList.toggle('is-active', this.activeTab === 'current')
      tabHistory.classList.toggle('is-active', this.activeTab === 'history')
      tabHistory.textContent =
        this.historyRecords.length > 0 ? `下载历史 (${this.historyRecords.length})` : '下载历史'
      paneCurrent.style.display = this.activeTab === 'current' ? 'block' : 'none'
      paneHistory.style.display = this.activeTab === 'history' ? 'block' : 'none'
    }

    // 目录显示
    const dirLabel = root.querySelector('.vdl-dir-name') as HTMLElement | null
    const dirBar = root.querySelector('.vdl-dir-bar') as HTMLElement | null
    if (dirBar) {
      dirBar.style.display = isDirectoryPickerSupported() ? 'flex' : 'none'
    }
    if (dirLabel) {
      dirLabel.textContent = this.savedDirHandle
        ? `保存目录：${this.savedDirHandle.name}`
        : '保存目录：首次下载时选择（支持一键删文件）'
    }

    const statusEl = root.querySelector('.vdl-status') as HTMLElement | null
    if (statusEl) {
      statusEl.textContent = this.statusText
    }

    const barFill = root.querySelector('.vdl-progress-fill') as HTMLElement | null
    if (barFill) {
      barFill.style.width = `${pct}%`
    }

    const metaEl = root.querySelector('.vdl-meta') as HTMLElement | null
    if (metaEl) {
      if (this.downloading && this.totalSegs > 0) {
        const elapsed = Math.max(0.5, (Date.now() - this.startTs) / 1000)
        const speed = this.downloadedBytes / elapsed
        metaEl.textContent = `${this.doneSegs}/${this.totalSegs} 分片 · ${formatBytes(this.downloadedBytes)} · ${formatBytes(speed)}/s`
        metaEl.style.display = 'block'
      } else {
        metaEl.style.display = 'none'
      }
    }

    const startBtn = root.querySelector('.vdl-start-btn') as HTMLButtonElement | null
    const cancelBtn = root.querySelector('.vdl-cancel-btn') as HTMLButtonElement | null
    if (startBtn) {
      startBtn.style.display = this.downloading ? 'none' : 'inline-flex'
    }
    if (cancelBtn) {
      cancelBtn.style.display = this.downloading ? 'inline-flex' : 'none'
    }

    const stripCheckbox = root.querySelector('.vdl-strip-ad-toggle') as HTMLInputElement | null
    if (stripCheckbox) {
      stripCheckbox.checked = this.stripAds
      stripCheckbox.disabled = this.downloading
    }

    this.renderHistoryList()
  }

  private togglePanel(force?: boolean) {
    const root = this.root as HTMLElement | null
    if (!root) return
    const panel = root.querySelector('.vdl-panel') as HTMLElement | null
    if (!panel) return
    this.panelOpen = typeof force === 'boolean' ? force : !this.panelOpen
    panel.style.display = this.panelOpen ? 'block' : 'none'
    if (this.panelOpen) {
      this.refreshHistoryAndDir()
    }
  }

  private async handleChangeDir() {
    if (this.downloading) return
    try {
      const handle = await pickAndSaveDownloadDir()
      if (handle) {
        this.savedDirHandle = handle
        this.syncUI()
        ElMessage.success(`已设置离线保存目录：${handle.name}（以后可一键直接删除该目录内视频）`)
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        ElMessage.warning('选择目录失败，请重试')
      }
    }
  }

  private async handleDeleteSingle(id: string) {
    const rec = this.historyRecords.find((r) => r.id === id)
    if (!rec) return
    const res = await deleteDownloadedFileAndRecord(rec)
    await this.refreshHistoryAndDir()
    if (res.fileDeleted) {
      ElMessage.success(res.reason || `已从本地硬盘彻底删除：${rec.fileName}`)
    } else if (rec.canDirectDelete) {
      ElMessage.warning(`记录已移除，但本地文件删除未完成：${res.reason || '请手动删除'}`)
    } else {
      ElMessage.info(`已移除历史记录（当前浏览器需在访达中手动删除实体文件）`)
    }
  }

  private async handleClearAll() {
    if (this.historyRecords.length === 0) return
    let deletedDiskCount = 0
    let removedOnlyCount = 0
    const snapshot = [...this.historyRecords]
    for (const rec of snapshot) {
      const res = await deleteDownloadedFileAndRecord(rec)
      if (res.fileDeleted) {
        deletedDiskCount++
      } else {
        removedOnlyCount++
      }
    }
    await this.refreshHistoryAndDir()
    if (deletedDiskCount > 0) {
      ElMessage.success(`已从本地硬盘彻底删除 ${deletedDiskCount} 个视频文件`)
    } else if (removedOnlyCount > 0) {
      ElMessage.info(`已清空 ${removedOnlyCount} 条下载记录`)
    }
  }

  private cancelDownload() {
    if (this.abortController) {
      this.abortController.abort()
      this.abortController = null
    }
    this.downloading = false
    this.statusText = '已取消下载并清理未完成文件'
    this.syncUI()
  }

  private async fetchWithRetry(url: string, signal: AbortSignal, retries = 3): Promise<ArrayBuffer> {
    let lastErr: any
    for (let attempt = 0; attempt < retries; attempt++) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
      try {
        const resp = await fetch(url, { mode: 'cors', signal })
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
        return await resp.arrayBuffer()
      } catch (e: any) {
        if (e?.name === 'AbortError') throw e
        lastErr = e
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)))
      }
    }
    throw lastErr || new Error('分片下载失败')
  }

  /**
   * 准备本地写入目标（优先使用持久化专属目录，支持后续网页一键直删）
   */
  private async prepareSaveTarget(desiredFileName: string): Promise<{
    cancelled: boolean
    finalFileName: string
    dirName: string
    dirHandle: FileSystemDirectoryHandle | null
    fileHandle: FileSystemFileHandle | null
    writable: any | null
    canDirectDelete: boolean
  }> {
    // 1. 优先使用专属下载文件夹（支持免弹窗 + 一键直删本地文件）
    if (isDirectoryPickerSupported()) {
      let dir = this.savedDirHandle || (await getSavedDownloadDir())
      if (dir) {
        const ok = await ensureHandlePermission(dir, 'readwrite')
        if (!ok) dir = null
      }
      if (!dir) {
        try {
          dir = await pickAndSaveDownloadDir()
          this.savedDirHandle = dir
        } catch (err: any) {
          if (err?.name === 'AbortError') {
            return {
              cancelled: true,
              finalFileName: desiredFileName,
              dirName: '',
              dirHandle: null,
              fileHandle: null,
              writable: null,
              canDirectDelete: false,
            }
          }
          dir = null
        }
      }
      if (dir) {
        const uniqueName = await resolveUniqueFileName(dir, desiredFileName)
        const fileHandle = await dir.getFileHandle(uniqueName, { create: true })
        const writable = await (fileHandle as any).createWritable()
        return {
          cancelled: false,
          finalFileName: uniqueName,
          dirName: dir.name,
          dirHandle: dir,
          fileHandle,
          writable,
          canDirectDelete: true,
        }
      }
    }

    // 2. 次选单文件保存弹窗
    const picker = (window as any).showSaveFilePicker
    if (typeof picker === 'function') {
      try {
        const fileHandle: FileSystemFileHandle = await picker({
          suggestedName: desiredFileName,
          types: [{ description: '标准 MP4 视频文件', accept: { 'video/mp4': ['.mp4'] } }],
        })
        const writable = await (fileHandle as any).createWritable()
        const supportsRemove = typeof (fileHandle as any).remove === 'function'
        return {
          cancelled: false,
          finalFileName: fileHandle.name || desiredFileName,
          dirName: '自定义位置',
          dirHandle: null,
          fileHandle,
          writable,
          canDirectDelete: supportsRemove,
        }
      } catch (err: any) {
        if (err?.name === 'AbortError') {
          return {
            cancelled: true,
            finalFileName: desiredFileName,
            dirName: '',
            dirHandle: null,
            fileHandle: null,
            writable: null,
            canDirectDelete: false,
          }
        }
      }
    }

    // 3. 降级浏览器默认 Blob 下载（Safari / Firefox）
    return {
      cancelled: false,
      finalFileName: desiredFileName,
      dirName: '浏览器下载目录',
      dirHandle: null,
      fileHandle: null,
      writable: null,
      canDirectDelete: false,
    }
  }

  private async cleanupPartialFile(
    target: { writable: any; dirHandle: FileSystemDirectoryHandle | null; finalFileName: string } | null
  ) {
    if (!target) return
    if (target.writable) {
      try {
        await target.writable.abort()
      } catch {
        // ignore
      }
    }
    if (target.dirHandle && target.finalFileName) {
      try {
        await target.dirHandle.removeEntry(target.finalFileName)
      } catch {
        // ignore
      }
    }
  }

  private async startDownload() {
    if (this.downloading) return
    const { title, url } = this.getVideoMeta()
    if (!url) {
      ElMessage.warning('未检测到当前视频地址')
      return
    }

    const safeName = sanitizeFilename(title)
    const currentPageUrl = `${window.location.pathname}${window.location.search}`

    // 情况 1：MP4 / WebM 直链
    if (/\.(mp4|webm|mov)(\?|$)/i.test(url)) {
      const extMatch = url.match(/\.(mp4|webm|mov)(\?|$)/i)
      const ext = extMatch ? extMatch[1].toLowerCase() : 'mp4'
      const desired = `${safeName}.${ext}`
      const a = document.createElement('a')
      a.href = url
      a.download = desired
      a.target = '_blank'
      a.rel = 'noopener noreferrer'
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)

      await addDownloadRecord({
        id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        fileName: desired,
        title,
        pageUrl: currentPageUrl,
        streamUrl: url,
        sizeBytes: 0,
        createdAt: Date.now(),
        dirName: '浏览器下载目录',
        canDirectDelete: false,
      })
      await this.refreshHistoryAndDir()
      ElMessage.success(`已触发下载：${desired}`)
      return
    }

    // 情况 2：HLS (.m3u8) 并发拉取 + 实时流式无损封装标准 MP4
    this.downloading = true
    this.doneSegs = 0
    this.totalSegs = 0
    this.downloadedBytes = 0
    this.failedSegs = 0
    this.startTs = Date.now()
    this.statusText = '正在准备本地保存目录...'
    this.abortController = new AbortController()
    const signal = this.abortController.signal
    this.syncUI()

    let target: Awaited<ReturnType<VideoDownloadPlugin['prepareSaveTarget']>> | null = null

    try {
      target = await this.prepareSaveTarget(`${safeName}.mp4`)
      if (target.cancelled) {
        this.downloading = false
        this.statusText = '已取消保存'
        this.syncUI()
        return
      }

      this.statusText = '正在解析视频分片列表...'
      this.syncUI()

      const { segments, removedAdCount } = await resolveHlsSegments(url, this.stripAds, signal)
      if (segments.length === 0) {
        throw new Error('播放列表中没有可下载的视频分片')
      }

      this.totalSegs = segments.length
      this.statusText =
        removedAdCount > 0
          ? `已剔除 ${removedAdCount} 段广告，正在下载并封装 MP4 (${segments.length} 分片)...`
          : `正在下载并无损封装 MP4 (${segments.length} 分片)...`
      this.syncUI()

      const muxer = new StreamingTsToMp4Muxer()
      if (target.writable) {
        await target.writable.write(muxer.getInitialHeader())
      }

      const cryptoKeyCache = new Map<string, CryptoKey>()
      const getCryptoKey = async (keyUrl: string): Promise<CryptoKey> => {
        const cached = cryptoKeyCache.get(keyUrl)
        if (cached) return cached
        const keyBuf = await this.fetchWithRetry(keyUrl, signal, 3)
        const key = await crypto.subtle.importKey('raw', keyBuf, { name: 'AES-CBC' }, false, ['decrypt'])
        cryptoKeyCache.set(keyUrl, key)
        return key
      }

      const CONCURRENCY = 6
      const pendingBuffers = new Map<number, Uint8Array>()
      const blobChunks: Uint8Array[] = []
      let nextWriteIdx = 0
      let nextFetchIdx = 0
      let lastUiSync = 0
      let writtenMp4Bytes = 0

      const flushOrdered = async () => {
        while (pendingBuffers.has(nextWriteIdx)) {
          const tsBytes = pendingBuffers.get(nextWriteIdx)!
          const seg = segments[nextWriteIdx]
          pendingBuffers.delete(nextWriteIdx)
          nextWriteIdx++
          if (tsBytes.byteLength > 0) {
            const mp4Chunks = muxer.pushTsSegment(tsBytes, seg.duration, seg.discontinuity)
            for (const c of mp4Chunks) {
              writtenMp4Bytes += c.byteLength
              if (target?.writable) {
                await target.writable.write(c)
              } else {
                blobChunks.push(c)
              }
            }
          }
        }
      }

      let writeChain: Promise<void> = Promise.resolve()

      const worker = async () => {
        while (true) {
          if (signal.aborted) return
          const idx = nextFetchIdx++
          if (idx >= segments.length) return
          const seg = segments[idx]

          while (target?.writable && idx - nextWriteIdx > 24 && !signal.aborted) {
            await new Promise((r) => setTimeout(r, 80))
          }

          let bytes: Uint8Array
          try {
            let buf = await this.fetchWithRetry(seg.url, signal, 3)
            if (seg.keyUrl) {
              const key = await getCryptoKey(seg.keyUrl)
              const iv = seg.iv || seqToIv(seg.mediaSeq)
              buf = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, buf)
            }
            bytes = new Uint8Array(buf)
          } catch (e: any) {
            if (e?.name === 'AbortError') return
            this.failedSegs++
            bytes = new Uint8Array(0)
          }

          this.doneSegs++
          this.downloadedBytes += bytes.byteLength
          pendingBuffers.set(idx, bytes)

          writeChain = writeChain.then(() => flushOrdered())

          const now = Date.now()
          if (now - lastUiSync > 180 || this.doneSegs === this.totalSegs) {
            lastUiSync = now
            this.syncUI()
          }
        }
      }

      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, segments.length) }, () => worker()))
      await writeChain

      if (signal.aborted) {
        await this.cleanupPartialFile(target)
        return
      }

      if (!muxer.hasValidTracks()) {
        throw new Error('未能从视频流中解析出有效的音视频轨道')
      }

      this.statusText = '正在写入 MP4 索引并收尾...'
      this.syncUI()
      const { ftyp, mdatHeader, moov } = muxer.finalize()
      const finalSizeBytes = ftyp.byteLength + mdatHeader.byteLength + writtenMp4Bytes + moov.byteLength

      if (target.writable) {
        await target.writable.write(moov)
        await target.writable.write({
          type: 'write',
          position: muxer.getMdatHeaderOffset(),
          data: mdatHeader,
        })
        await target.writable.close()
        target.writable = null
      } else {
        const blob = new Blob([ftyp, mdatHeader, ...blobChunks, moov], { type: 'video/mp4' })
        const blobUrl = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = blobUrl
        a.download = target.finalFileName
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000)
      }

      // 写入下载历史（携带目录/文件句柄，支持后续一键直接删除磁盘文件）
      await addDownloadRecord({
        id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        fileName: target.finalFileName,
        title,
        pageUrl: currentPageUrl,
        streamUrl: url,
        sizeBytes: finalSizeBytes,
        createdAt: Date.now(),
        dirName: target.dirName,
        canDirectDelete: target.canDirectDelete,
        dirHandle: target.dirHandle,
        fileHandle: target.fileHandle,
      })

      const failTip = this.failedSegs > 0 ? `（跳过 ${this.failedSegs} 个异常分片）` : ''
      this.statusText = `已保存至 ${target.dirName} · ${formatBytes(finalSizeBytes)}${failTip}`
      await this.refreshHistoryAndDir()
      ElMessage.success({
        message: `标准 MP4 已保存：${target.finalFileName} (${formatBytes(finalSizeBytes)})${failTip}`,
        duration: 3500,
      })
    } catch (err: any) {
      await this.cleanupPartialFile(target)
      if (err?.name !== 'AbortError') {
        const msg = err?.message || '下载失败，请检查网络连接或该源是否支持跨域下载'
        this.statusText = `失败：${msg}`
        ElMessage.error(msg)
      }
    } finally {
      this.downloading = false
      this.abortController = null
      this.syncUI()
    }
  }

  afterCreate() {
    const root = this.root as HTMLElement | null
    if (!root) return

    const trigger = root.querySelector('.vdl-trigger') as HTMLElement | null
    trigger?.addEventListener('click', (e) => {
      e.stopPropagation()
      e.preventDefault()
      this.togglePanel()
    })

    const panel = root.querySelector('.vdl-panel') as HTMLElement | null
    panel?.addEventListener('click', (e) => {
      e.stopPropagation()
      const target = e.target as HTMLElement | null
      const delId = target?.getAttribute('data-del-id')
      if (delId) {
        e.preventDefault()
        this.handleDeleteSingle(delId)
      }
    })

    const tabCurrent = root.querySelector('.vdl-tab-current') as HTMLElement | null
    tabCurrent?.addEventListener('click', (e) => {
      e.stopPropagation()
      this.activeTab = 'current'
      this.syncUI()
    })

    const tabHistory = root.querySelector('.vdl-tab-history') as HTMLElement | null
    tabHistory?.addEventListener('click', (e) => {
      e.stopPropagation()
      this.activeTab = 'history'
      this.refreshHistoryAndDir()
    })

    const changeDirBtn = root.querySelector('.vdl-change-dir-btn') as HTMLButtonElement | null
    changeDirBtn?.addEventListener('click', (e) => {
      e.stopPropagation()
      this.handleChangeDir()
    })

    const clearAllBtn = root.querySelector('.vdl-clear-all-btn') as HTMLButtonElement | null
    clearAllBtn?.addEventListener('click', (e) => {
      e.stopPropagation()
      this.handleClearAll()
    })

    const stripToggle = root.querySelector('.vdl-strip-ad-toggle') as HTMLInputElement | null
    stripToggle?.addEventListener('change', () => {
      this.stripAds = stripToggle.checked
    })

    const startBtn = root.querySelector('.vdl-start-btn') as HTMLButtonElement | null
    startBtn?.addEventListener('click', (e) => {
      e.stopPropagation()
      this.startDownload()
    })

    const cancelBtn = root.querySelector('.vdl-cancel-btn') as HTMLButtonElement | null
    cancelBtn?.addEventListener('click', (e) => {
      e.stopPropagation()
      this.cancelDownload()
    })

    this.boundOutsideClick = (e: MouseEvent) => {
      if (!this.panelOpen) return
      if (!root.contains(e.target as Node)) {
        this.togglePanel(false)
      }
    }
    document.addEventListener('click', this.boundOutsideClick)

    this.on(Events.URL_CHANGE, () => {
      if (!this.downloading) {
        this.doneSegs = 0
        this.totalSegs = 0
        this.downloadedBytes = 0
        this.statusText = '就绪 · 下载后自动无损封装为标准 MP4'
        this.syncUI()
      }
    })
  }

  afterPlayerInit() {
    this.refreshHistoryAndDir()
  }

  destroy() {
    if (this.abortController) {
      this.abortController.abort()
      this.abortController = null
    }
    if (this.boundOutsideClick) {
      document.removeEventListener('click', this.boundOutsideClick)
      this.boundOutsideClick = null
    }
  }

  render() {
    return `
      <xg-icon class="xgplayer-video-download">
        <div class="vdl-trigger xgplayer-icon" title="离线下载与历史管理">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path d="M12 3.5V14.5M12 14.5L7.8 10.3M12 14.5L16.2 10.3" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>
            <path d="M4.5 16.5V18.2C4.5 19.2 5.3 20 6.3 20H17.7C18.7 20 19.5 19.2 19.5 18.2V16.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
          <span class="vdl-badge"></span>
        </div>
        <div class="xg-tips">离线下载</div>
        <div class="vdl-panel">
          <div class="vdl-tabs">
            <button type="button" class="vdl-tab vdl-tab-current is-active">下载本集</button>
            <button type="button" class="vdl-tab vdl-tab-history">下载历史</button>
          </div>
          <div class="vdl-pane-current">
            <div class="vdl-notice">仅限用于下载公共领域、无版权或自有授权视频离线观看。</div>
            <div class="vdl-dir-bar">
              <span class="vdl-dir-name">保存目录：首次下载时选择</span>
              <button type="button" class="vdl-change-dir-btn">更换</button>
            </div>
            <div class="vdl-status">就绪 · 下载后自动无损封装为标准 MP4</div>
            <div class="vdl-progress-bar">
              <div class="vdl-progress-fill"></div>
            </div>
            <div class="vdl-meta"></div>
            <label class="vdl-row">
              <span>下载前自动过滤插播广告分片</span>
              <input type="checkbox" class="vdl-strip-ad-toggle" checked />
            </label>
            <div class="vdl-actions">
              <button type="button" class="vdl-start-btn">下载标准 MP4</button>
              <button type="button" class="vdl-cancel-btn">取消下载</button>
            </div>
          </div>
          <div class="vdl-pane-history" style="display:none;">
            <div class="vdl-history-header">
              <span class="vdl-history-summary">暂无下载记录</span>
              <button type="button" class="vdl-clear-all-btn">一键删全部</button>
            </div>
            <div class="vdl-history-list"></div>
          </div>
        </div>
      </xg-icon>
    `
  }
}
