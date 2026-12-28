import { Events, Plugin } from 'xgplayer'
import { ElMessage } from 'element-plus'

const { POSITIONS } = Plugin

const STORAGE_KEY = 'gofilm_ad_skip_config_v1'

export interface AdSkipConfig {
  /** 是否开启智能识别并剔除 m3u8 广告分片 */
  smartM3u8: boolean
  /** 未智能识别到该处广告时，是否启用兜底固定时间段跳过 */
  fallbackEnabled: boolean
  /** 兜底跳过起始时间（秒），默认 5:57 = 357s */
  fallbackStart: number
  /** 兜底跳过结束时间（秒），默认 6:17 = 377s */
  fallbackEnd: number
}

export interface RemovedAdSegment {
  startTime: number
  endTime: number
  duration: number
  segmentCount: number
  reason: string
}

export interface AdFilterReport {
  url: string
  removedCount: number
  removedSeconds: number
  segments: RemovedAdSegment[]
  /** 是否已在兜底时间段附近（±30s）智能清除了广告，避免重复硬跳误伤正片 */
  skippedAroundFallback: boolean
}

export const DEFAULT_AD_SKIP_CONFIG: AdSkipConfig = {
  smartM3u8: true,
  fallbackEnabled: true,
  fallbackStart: 5 * 60 + 57, // 05:57 (357s)
  fallbackEnd: 6 * 60 + 17,   // 06:17 (377s)
}

export function loadAdSkipConfig(): AdSkipConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { ...DEFAULT_AD_SKIP_CONFIG }
    const parsed = JSON.parse(raw)
    return {
      smartM3u8: typeof parsed.smartM3u8 === 'boolean' ? parsed.smartM3u8 : DEFAULT_AD_SKIP_CONFIG.smartM3u8,
      fallbackEnabled: typeof parsed.fallbackEnabled === 'boolean' ? parsed.fallbackEnabled : DEFAULT_AD_SKIP_CONFIG.fallbackEnabled,
      fallbackStart: typeof parsed.fallbackStart === 'number' && parsed.fallbackStart >= 0 ? parsed.fallbackStart : DEFAULT_AD_SKIP_CONFIG.fallbackStart,
      fallbackEnd: typeof parsed.fallbackEnd === 'number' && parsed.fallbackEnd > 0 ? parsed.fallbackEnd : DEFAULT_AD_SKIP_CONFIG.fallbackEnd,
    }
  } catch {
    return { ...DEFAULT_AD_SKIP_CONFIG }
  }
}

export function saveAdSkipConfig(cfg: AdSkipConfig) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg))
  } catch {
    // ignore storage errors
  }
}

export function formatTimeMMSS(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
}

export function parseTimeMMSS(str: string): number | null {
  const trimmed = str.trim()
  if (/^\d+$/.test(trimmed)) {
    return parseInt(trimmed, 10)
  }
  const match = trimmed.match(/^(\d{1,3}):([0-5]?\d)$/)
  if (!match) return null
  return parseInt(match[1], 10) * 60 + parseInt(match[2], 10)
}

interface ParsedSegment {
  rawLines: string[]
  duration: number
  uri: string
  dirKey: string
}

interface DiscontinuityBlock {
  segments: ParsedSegment[]
  startTime: number
  totalDuration: number
  hadDiscontinuityBefore: boolean
  extraTagsBefore: string[]
}

function getDirKey(uri: string, baseUrl: string): string {
  try {
    const resolved = new URL(uri, baseUrl || 'http://localhost/')
    const idx = resolved.pathname.lastIndexOf('/')
    const dir = idx >= 0 ? resolved.pathname.slice(0, idx + 1) : '/'
    return `${resolved.origin}${dir}`
  } catch {
    const clean = uri.split('?')[0]
    const idx = clean.lastIndexOf('/')
    return idx >= 0 ? clean.slice(0, idx + 1) : ''
  }
}

/** 判断一个分片时长是否精确落在 30fps 整数帧网格上（且排除常见整秒/25fps整帧） */
function isOn30FpsGrid(dur: number): boolean {
  const frac30 = Math.abs(dur * 30 - Math.round(dur * 30))
  return frac30 < 0.012
}

/** 判断一个分片是否带有明显的 1/30s 非 24/25fps 特征小数（如 .033 .067 .233 .333 .667 .767 .867 .967） */
function hasDistinct30FpsFraction(dur: number): boolean {
  if (!isOn30FpsGrid(dur)) return false
  const frac24 = Math.abs(dur * 24 - Math.round(dur * 24))
  const frac23976 = Math.abs(dur * (24000 / 1001) - Math.round(dur * (24000 / 1001)))
  const frac25 = Math.abs(dur * 25 - Math.round(dur * 25))
  return frac24 > 0.04 && frac23976 > 0.04 && frac25 > 0.04
}

/**
 * 智能分析并剔除 HLS Media Playlist (m3u8) 中的插播广告分片
 * 兼容：
 * 1. 标准 #EXT-X-DISCONTINUITY 插播广告（单块短广告）
 * 2. 反去广告混淆流（正片每 5 片插入假 DISCONTINUITY，广告破坏周期形成连续异常短块 + 30fps 帧率/重复指纹突变）
 * 3. 外链目录/域名突变广告块
 * 4. 同片多处重复插播的相同分片时长指纹广告
 */
export function filterM3u8Ads(
  rawText: string,
  playlistUrl: string,
  cfg: AdSkipConfig
): { playlist: string; report: AdFilterReport } {
  const emptyReport: AdFilterReport = {
    url: playlistUrl,
    removedCount: 0,
    removedSeconds: 0,
    segments: [],
    skippedAroundFallback: false,
  }

  if (!rawText || !rawText.includes('#EXTINF:')) {
    return { playlist: rawText, report: emptyReport }
  }

  const lines = rawText.replace(/\r\n/g, '\n').split('\n')
  const headerLines: string[] = []
  const footerLines: string[] = []
  const blocks: DiscontinuityBlock[] = []

  let inBody = false
  let currentBlock: DiscontinuityBlock = {
    segments: [],
    startTime: 0,
    totalDuration: 0,
    hadDiscontinuityBefore: false,
    extraTagsBefore: [],
  }
  let pendingSegLines: string[] = []
  let pendingDuration: number | null = null
  let timeline = 0

  const flushBlock = (nextHasDisc: boolean) => {
    if (currentBlock.segments.length > 0) {
      blocks.push(currentBlock)
      currentBlock = {
        segments: [],
        startTime: timeline,
        totalDuration: 0,
        hadDiscontinuityBefore: nextHasDisc,
        extraTagsBefore: [],
      }
    } else if (nextHasDisc) {
      currentBlock.hadDiscontinuityBefore = true
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue

    if (line === '#EXT-X-ENDLIST') {
      footerLines.push(line)
      continue
    }

    if (!inBody) {
      if (line.startsWith('#EXT-X-DISCONTINUITY') || line.startsWith('#EXTINF:') || line.startsWith('#EXT-X-KEY')) {
        inBody = true
      } else {
        headerLines.push(line)
        continue
      }
    }

    if (line.startsWith('#EXT-X-DISCONTINUITY')) {
      // 如果前面有待挂标签保留到当前块前
      flushBlock(true)
      continue
    }

    if (line.startsWith('#EXTINF:')) {
      const durStr = line.slice('#EXTINF:'.length).split(',')[0].trim()
      const dur = parseFloat(durStr)
      pendingDuration = Number.isFinite(dur) ? dur : 0
      pendingSegLines.push(line)
      continue
    }

    if (line.startsWith('#')) {
      pendingSegLines.push(line)
      continue
    }

    // URI 行
    const dur = pendingDuration ?? 0
    pendingSegLines.push(line)
    if (currentBlock.segments.length === 0) {
      currentBlock.startTime = timeline
    }
    currentBlock.segments.push({
      rawLines: pendingSegLines,
      duration: dur,
      uri: line,
      dirKey: getDirKey(line, playlistUrl),
    })
    currentBlock.totalDuration += dur
    timeline += dur
    pendingSegLines = []
    pendingDuration = null
  }
  flushBlock(false)

  if (blocks.length <= 1) {
    return { playlist: rawText, report: emptyReport }
  }

  // 全片统计信息
  const allSegs = blocks.flatMap((b) => b.segments)
  const totalSegCount = allSegs.length
  if (totalSegCount < 15) {
    return { playlist: rawText, report: emptyReport }
  }

  // 主目录统计
  const dirCount = new Map<string, number>()
  for (const s of allSegs) {
    dirCount.set(s.dirKey, (dirCount.get(s.dirKey) || 0) + 1)
  }
  let mainDirKey = ''
  let mainDirHits = 0
  for (const [k, v] of dirCount.entries()) {
    if (v > mainDirHits) {
      mainDirKey = k
      mainDirHits = v
    }
  }
  const hasDominantDir = mainDirHits / totalSegCount >= 0.75

  // 30fps 网格占比（用于判断正片本身是否为 30fps）
  let nonIntSegs = 0
  let grid30Hits = 0
  for (const s of allSegs) {
    if (Math.abs(s.duration - Math.round(s.duration)) > 0.02) {
      nonIntSegs++
      if (isOn30FpsGrid(s.duration)) grid30Hits++
    }
  }
  const main30fpsRatio = nonIntSegs > 10 ? grid30Hits / nonIntSegs : 1

  // 判断是否为“每 5 片插假 DISCONTINUITY”的周期混淆流
  const mult5Blocks = blocks.filter((b) => b.segments.length >= 5 && b.segments.length % 5 === 0).length
  const isObfuscated5 = blocks.length > 20 && mult5Blocks / blocks.length >= 0.7

  const adBlockReasons = new Map<number, string>()

  // 策略 1：目录/域名突变短块（全站通用）
  if (hasDominantDir) {
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]
      if (b.segments.length >= 1 && b.segments.length <= 15 && b.totalDuration >= 2 && b.totalDuration <= 75) {
        const foreignCount = b.segments.filter((s) => s.dirKey !== mainDirKey).length
        if (foreignCount === b.segments.length) {
          adBlockReasons.set(i, '外链广告分片')
        }
      }
    }
  }

  // 策略 2：标准非混淆流 DISCONTINUITY 夹心短块
  if (!isObfuscated5 && blocks.length >= 3 && blocks.length <= 35) {
    const largeBlocks = blocks.filter((b) => b.segments.length >= 20 || b.totalDuration >= 90).length
    if (largeBlocks >= 2) {
      for (let i = 1; i < blocks.length - 1; i++) {
        const b = blocks[i]
        if (b.segments.length >= 1 && b.segments.length <= 12 && b.totalDuration >= 3 && b.totalDuration <= 65) {
          if (!adBlockReasons.has(i)) {
            adBlockReasons.set(i, '断点插播广告')
          }
        }
      }
    }
  }

  // 策略 3：反混淆周期流（每 5 片插假断点）异常短块合并检测
  if (isObfuscated5) {
    interface CandidateGroup {
      indices: number[]
      segs: ParsedSegment[]
      startTime: number
      totalDuration: number
      fingerprint: string
    }
    const groups: CandidateGroup[] = []
    let i = 0
    // 跳过最后一个尾块（片尾自然不足 5 片）
    while (i < blocks.length - 1) {
      if (blocks[i].segments.length < 5) {
        const indices: number[] = []
        const segs: ParsedSegment[] = []
        const startTime = blocks[i].startTime
        let totalDuration = 0
        while (i < blocks.length - 1 && blocks[i].segments.length < 5) {
          indices.push(i)
          segs.push(...blocks[i].segments)
          totalDuration += blocks[i].totalDuration
          i++
        }
        const fingerprint = segs.map((s) => s.duration.toFixed(3)).join(',')
        groups.push({ indices, segs, startTime, totalDuration, fingerprint })
      } else {
        i++
      }
    }

    // 统计重复指纹（同片多处插入同款广告）
    const fpCount = new Map<string, number>()
    for (const g of groups) {
      if (g.segs.length >= 3) {
        fpCount.set(g.fingerprint, (fpCount.get(g.fingerprint) || 0) + 1)
      }
    }

    for (const g of groups) {
      if (g.segs.length < 2 || g.segs.length > 12 || g.totalDuration < 5 || g.totalDuration > 55) {
        continue
      }
      const isRepeatedFp = (fpCount.get(g.fingerprint) || 0) >= 2
      const grid30Count = g.segs.filter((s) => isOn30FpsGrid(s.duration)).length
      const distinct30Count = g.segs.filter((s) => hasDistinct30FpsFraction(s.duration)).length
      const is30FpsAnomaly =
        main30fpsRatio < 0.45 &&
        grid30Count / g.segs.length >= 0.8 &&
        distinct30Count >= 2

      // 连续多个异常短块拼成 4~6 片（10~30s），且后面恢复 5 倍数正片块
      const nextIdx = g.indices[g.indices.length - 1] + 1
      const nextIsNormal5 =
        nextIdx < blocks.length &&
        blocks[nextIdx].segments.length >= 5 &&
        blocks[nextIdx].segments.length % 5 === 0
      const isSplitAdPair =
        g.indices.length >= 2 &&
        g.segs.length >= 3 &&
        g.segs.length <= 6 &&
        g.totalDuration >= 10 &&
        g.totalDuration <= 30 &&
        nextIsNormal5

      if (isRepeatedFp || is30FpsAnomaly || isSplitAdPair) {
        const reason = isRepeatedFp
          ? '重复广告指纹'
          : is30FpsAnomaly
            ? '帧率特征广告'
            : '混淆断点广告'
        for (const idx of g.indices) {
          if (!adBlockReasons.has(idx)) {
            adBlockReasons.set(idx, reason)
          }
        }
      }
    }
  }

  // 策略 4：非混淆流下的跨块重复短块指纹检测（要求各分片时长差异明显，排除固定 GOP 正片）
  if (!isObfuscated5) {
    const fpBlocks = new Map<string, number[]>()
    for (let i = 1; i < blocks.length - 1; i++) {
      const b = blocks[i]
      if (b.segments.length >= 3 && b.segments.length <= 10 && b.totalDuration >= 8 && b.totalDuration <= 45) {
        const durs = b.segments.map((s) => s.duration)
        const uniqueDurs = new Set(durs.map((d) => d.toFixed(2)))
        const mean = durs.reduce((a, c) => a + c, 0) / durs.length
        const variance = durs.reduce((a, c) => a + (c - mean) ** 2, 0) / durs.length
        // 广告分片时长差异大（至少 3 种不同时长且标准差 > 0.35s），排除 4.171s 固定 GOP 正片
        if (uniqueDurs.size < 3 || Math.sqrt(variance) < 0.35) {
          continue
        }
        const fp = durs.map((d) => d.toFixed(3)).join(',')
        const arr = fpBlocks.get(fp) || []
        arr.push(i)
        fpBlocks.set(fp, arr)
      }
    }
    for (const idxs of fpBlocks.values()) {
      if (idxs.length >= 2) {
        const span = blocks[idxs[idxs.length - 1]].startTime - blocks[idxs[0]].startTime
        if (span > 120) {
          for (const idx of idxs) {
            if (!adBlockReasons.has(idx)) {
              adBlockReasons.set(idx, '重复插播广告')
            }
          }
        }
      }
    }
  }

  if (adBlockReasons.size === 0) {
    return { playlist: rawText, report: emptyReport }
  }

  // 将相邻的被剔除广告块合并为逻辑广告段用于展示统计
  const removedSegments: RemovedAdSegment[] = []
  const sortedRemovedIdxs = Array.from(adBlockReasons.keys()).sort((a, b) => a - b)
  for (const idx of sortedRemovedIdxs) {
    const b = blocks[idx]
    const reason = adBlockReasons.get(idx) || '插播广告'
    const last = removedSegments[removedSegments.length - 1]
    if (last && Math.abs(last.endTime - b.startTime) < 0.2) {
      last.endTime += b.totalDuration
      last.duration += b.totalDuration
      last.segmentCount += b.segments.length
    } else {
      removedSegments.push({
        startTime: b.startTime,
        endTime: b.startTime + b.totalDuration,
        duration: b.totalDuration,
        segmentCount: b.segments.length,
        reason,
      })
    }
  }

  // 重建干净的 m3u8 播放列表
  const outLines: string[] = [...headerLines]
  let needDiscontinuity = false
  let hasOutputAnyBlock = false

  for (let i = 0; i < blocks.length; i++) {
    if (adBlockReasons.has(i)) {
      if (hasOutputAnyBlock) {
        needDiscontinuity = true
      }
      continue
    }
    const b = blocks[i]
    if (hasOutputAnyBlock && (needDiscontinuity || b.hadDiscontinuityBefore)) {
      outLines.push('#EXT-X-DISCONTINUITY')
    } else if (!hasOutputAnyBlock && b.hadDiscontinuityBefore) {
      outLines.push('#EXT-X-DISCONTINUITY')
    }
    needDiscontinuity = false
    for (const seg of b.segments) {
      outLines.push(...seg.rawLines)
    }
    hasOutputAnyBlock = true
  }
  outLines.push(...footerLines)

  const removedSeconds = removedSegments.reduce((sum, s) => sum + s.duration, 0)
  // 检查是否有被清除的广告落在兜底区间附近（±35秒容差）
  const skippedAroundFallback = removedSegments.some(
    (s) =>
      s.endTime >= cfg.fallbackStart - 35 &&
      s.startTime <= cfg.fallbackEnd + 35
  )

  return {
    playlist: outLines.join('\n') + '\n',
    report: {
      url: playlistUrl,
      removedCount: removedSegments.length,
      removedSeconds,
      segments: removedSegments,
      skippedAroundFallback,
    },
  }
}

/**
 * 为 xgplayer-hls 提供原生 fetchOptions.transformResponse 钩子
 * 在 m3u8 解析前无感净化广告分片，完整保留原始 Response 的 url/status/headers
 */
export function createAdFilterTransformResponse(onReport?: (report: AdFilterReport) => void) {
  return (response: Response, url?: string) => {
    const reqUrl = url || response?.url || ''
    const contentType = response?.headers?.get('content-type') || ''
    const isM3u8 = /\.m3u8(\?|$)/i.test(reqUrl) || /mpegurl/i.test(contentType)
    if (!isM3u8 || !response || !response.ok) {
      return response
    }
    const origText = response.text.bind(response)
    return new Proxy(response, {
      get(target, prop) {
        if (prop === 'text') {
          return async () => {
            const raw = await origText()
            if (!raw.includes('#EXTINF:')) {
              return raw
            }
            const cfg = loadAdSkipConfig()
            if (!cfg.smartM3u8) {
              onReport?.({
                url: reqUrl,
                removedCount: 0,
                removedSeconds: 0,
                segments: [],
                skippedAroundFallback: false,
              })
              return raw
            }
            const { playlist, report } = filterM3u8Ads(raw, reqUrl, cfg)
            onReport?.(report)
            return playlist
          }
        }
        const val = Reflect.get(target, prop, target)
        return typeof val === 'function' ? val.bind(target) : val
      },
    })
  }
}

/**
 * 融入 xgplayer 底部控制栏的「去广告」插件：
 * - 实时展示本片智能净化结果（段数与省去秒数）
 * - 自动在未识别到广告时触发兜底时段跳过（默认 05:57 ~ 06:17）
 * - 点击底部控制栏盾牌图标可展开设置面板（开关 + 自定义起止时间）
 */
export class AdSkipPlugin extends Plugin {
  static get pluginName() {
    return 'adSkip'
  }

  static get defaultConfig() {
    return {
      position: POSITIONS.CONTROLS_RIGHT,
      index: 6,
    }
  }

  private cfg: AdSkipConfig = loadAdSkipConfig()
  private lastReport: AdFilterReport | null = null
  private panelOpen = false
  private fallbackTriggeredForSrc = ''
  private lastSeekAt = 0
  private boundOutsideClick: ((e: MouseEvent) => void) | null = null

  constructor(args: any) {
    super(args)
  }

  /** 由外部 transformResponse 回调注入当前影片的 m3u8 过滤报告 */
  public updateReport(report: AdFilterReport) {
    this.lastReport = report
    this.fallbackTriggeredForSrc = ''
    this.syncUI()
    if (report.removedCount > 0) {
      const secs = Math.round(report.removedSeconds)
      ElMessage.success({
        message: `已智能过滤本片 ${report.removedCount} 段插播广告（共省 ${secs} 秒）`,
        duration: 2800,
      })
    }
  }

  private getCurrentSrc(): string {
    return String((this.player as any)?.config?.url || (this.player as any)?.src || '')
  }

  private isAnyEnabled(): boolean {
    return this.cfg.smartM3u8 || this.cfg.fallbackEnabled
  }

  private handleTimeUpdate = () => {
    if (!this.cfg.fallbackEnabled) return
    if (this.cfg.fallbackEnd <= this.cfg.fallbackStart) return
    // 如果智能 m3u8 引擎已经在兜底区间附近清除了广告，不再重复硬跳正片
    if (this.cfg.smartM3u8 && this.lastReport?.skippedAroundFallback) return

    const cur = Number((this.player as any)?.currentTime || 0)
    if (!Number.isFinite(cur) || cur <= 0) return

    const srcKey = `${this.getCurrentSrc()}@${this.cfg.fallbackStart}-${this.cfg.fallbackEnd}`
    if (this.fallbackTriggeredForSrc === srcKey) {
      // 用户若拖回区间之前很远（< start - 10s），重置允许再次触发
      if (cur < this.cfg.fallbackStart - 10) {
        this.fallbackTriggeredForSrc = ''
      }
      return
    }

    if (cur >= this.cfg.fallbackStart && cur < this.cfg.fallbackEnd - 0.5) {
      const now = Date.now()
      if (now - this.lastSeekAt < 1200) return
      this.lastSeekAt = now
      this.fallbackTriggeredForSrc = srcKey

      const duration = Number((this.player as any)?.duration || 0)
      const target = duration > 0 ? Math.min(this.cfg.fallbackEnd, Math.max(0, duration - 1)) : this.cfg.fallbackEnd
      ;(this.player as any).currentTime = target

      ElMessage.info({
        message: `已自动跳过广告时段 ${formatTimeMMSS(this.cfg.fallbackStart)} - ${formatTimeMMSS(this.cfg.fallbackEnd)}`,
        duration: 2200,
      })
    }
  }

  private syncUI() {
    const root = this.root as HTMLElement | null
    if (!root) return

    if (this.isAnyEnabled()) {
      root.classList.add('xgplayer-adskip-active')
    } else {
      root.classList.remove('xgplayer-adskip-active')
    }

    const badge = root.querySelector('.adskip-badge') as HTMLElement | null
    if (badge) {
      const cnt = this.lastReport?.removedCount || 0
      if (cnt > 0 && this.cfg.smartM3u8) {
        badge.textContent = String(cnt)
        badge.style.display = 'flex'
      } else {
        badge.style.display = 'none'
      }
    }

    const statusEl = root.querySelector('.adskip-status') as HTMLElement | null
    if (statusEl) {
      if (!this.isAnyEnabled()) {
        statusEl.textContent = '去广告已关闭'
        statusEl.className = 'adskip-status is-off'
      } else if (this.cfg.smartM3u8 && this.lastReport && this.lastReport.removedCount > 0) {
        const times = this.lastReport.segments
          .map((s) => formatTimeMMSS(s.startTime))
          .join('、')
        statusEl.textContent = `已智能净化 ${this.lastReport.removedCount} 段广告（${Math.round(this.lastReport.removedSeconds)}秒 · 位于 ${times}）`
        statusEl.className = 'adskip-status is-hit'
      } else if (this.cfg.fallbackEnabled) {
        statusEl.textContent = `未发现分片广告 · 兜底跳过 ${formatTimeMMSS(this.cfg.fallbackStart)}-${formatTimeMMSS(this.cfg.fallbackEnd)} 待命`
        statusEl.className = 'adskip-status is-standby'
      } else {
        statusEl.textContent = '智能识别已开启（本片暂未检出分片广告）'
        statusEl.className = 'adskip-status is-standby'
      }
    }

    const smartCheckbox = root.querySelector('.adskip-smart-toggle') as HTMLInputElement | null
    if (smartCheckbox) smartCheckbox.checked = this.cfg.smartM3u8

    const fallbackCheckbox = root.querySelector('.adskip-fallback-toggle') as HTMLInputElement | null
    if (fallbackCheckbox) fallbackCheckbox.checked = this.cfg.fallbackEnabled

    const startInput = root.querySelector('.adskip-start-input') as HTMLInputElement | null
    if (startInput && document.activeElement !== startInput) {
      startInput.value = formatTimeMMSS(this.cfg.fallbackStart)
    }

    const endInput = root.querySelector('.adskip-end-input') as HTMLInputElement | null
    if (endInput && document.activeElement !== endInput) {
      endInput.value = formatTimeMMSS(this.cfg.fallbackEnd)
    }
  }

  private togglePanel(force?: boolean) {
    const root = this.root as HTMLElement | null
    if (!root) return
    const panel = root.querySelector('.adskip-panel') as HTMLElement | null
    if (!panel) return
    this.panelOpen = typeof force === 'boolean' ? force : !this.panelOpen
    panel.style.display = this.panelOpen ? 'block' : 'none'
    if (this.panelOpen) {
      this.syncUI()
    }
  }

  afterCreate() {
    const root = this.root as HTMLElement | null
    if (!root) return

    const iconBtn = root.querySelector('.adskip-trigger') as HTMLElement | null
    iconBtn?.addEventListener('click', (e) => {
      e.stopPropagation()
      e.preventDefault()
      this.togglePanel()
    })

    const panel = root.querySelector('.adskip-panel') as HTMLElement | null
    panel?.addEventListener('click', (e) => {
      e.stopPropagation()
    })

    const smartToggle = root.querySelector('.adskip-smart-toggle') as HTMLInputElement | null
    smartToggle?.addEventListener('change', () => {
      this.cfg.smartM3u8 = smartToggle.checked
      saveAdSkipConfig(this.cfg)
      this.syncUI()
      ElMessage.info({
        message: this.cfg.smartM3u8
          ? '已开启智能识别过滤（切集或刷新后生效）'
          : '已关闭智能识别过滤（切集或刷新后生效）',
        duration: 2000,
      })
    })

    const fallbackToggle = root.querySelector('.adskip-fallback-toggle') as HTMLInputElement | null
    fallbackToggle?.addEventListener('change', () => {
      this.cfg.fallbackEnabled = fallbackToggle.checked
      this.fallbackTriggeredForSrc = ''
      saveAdSkipConfig(this.cfg)
      this.syncUI()
    })

    const applyBtn = root.querySelector('.adskip-apply-btn') as HTMLButtonElement | null
    applyBtn?.addEventListener('click', (e) => {
      e.stopPropagation()
      const startInput = root.querySelector('.adskip-start-input') as HTMLInputElement | null
      const endInput = root.querySelector('.adskip-end-input') as HTMLInputElement | null
      const s = parseTimeMMSS(startInput?.value || '')
      const en = parseTimeMMSS(endInput?.value || '')
      if (s === null || en === null || en <= s) {
        ElMessage.warning('时间格式应为 分:秒（如 05:57），且结束时间需大于开始时间')
        return
      }
      this.cfg.fallbackStart = s
      this.cfg.fallbackEnd = en
      this.fallbackTriggeredForSrc = ''
      saveAdSkipConfig(this.cfg)
      this.syncUI()
      ElMessage.success(`兜底跳过时段已更新为 ${formatTimeMMSS(s)} - ${formatTimeMMSS(en)}`)
    })

    const resetBtn = root.querySelector('.adskip-reset-btn') as HTMLButtonElement | null
    resetBtn?.addEventListener('click', (e) => {
      e.stopPropagation()
      this.cfg = { ...DEFAULT_AD_SKIP_CONFIG }
      this.fallbackTriggeredForSrc = ''
      saveAdSkipConfig(this.cfg)
      this.syncUI()
      ElMessage.success('已恢复默认设置（05:57 - 06:17）')
    })

    this.boundOutsideClick = (e: MouseEvent) => {
      if (!this.panelOpen) return
      if (!root.contains(e.target as Node)) {
        this.togglePanel(false)
      }
    }
    document.addEventListener('click', this.boundOutsideClick)

    this.on(Events.TIME_UPDATE, this.handleTimeUpdate)
    this.on(Events.URL_CHANGE, () => {
      this.lastReport = null
      this.fallbackTriggeredForSrc = ''
      this.syncUI()
    })
  }

  afterPlayerInit() {
    this.syncUI()
  }

  destroy() {
    if (this.boundOutsideClick) {
      document.removeEventListener('click', this.boundOutsideClick)
      this.boundOutsideClick = null
    }
  }

  render() {
    return `
      <xg-icon class="xgplayer-ad-skip">
        <div class="adskip-trigger xgplayer-icon" title="智能去广告 / 跳过广告时段">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path d="M12 2.8L4.5 5.8V11.4C4.5 16.1 7.7 20.1 12 21.4C16.3 20.1 19.5 16.1 19.5 11.4V5.8L12 2.8Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>
            <path d="M9.2 12.1L11.1 14L15 9.9" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
          <span class="adskip-badge"></span>
        </div>
        <div class="xg-tips">智能去广告</div>
        <div class="adskip-panel">
          <div class="adskip-title">智能去广告设置</div>
          <div class="adskip-status">检测中...</div>
          <label class="adskip-row">
            <span>智能识别并剔除 m3u8 广告</span>
            <input type="checkbox" class="adskip-smart-toggle" />
          </label>
          <label class="adskip-row">
            <span>未识别时跳过固定时段</span>
            <input type="checkbox" class="adskip-fallback-toggle" />
          </label>
          <div class="adskip-time-box">
            <input type="text" class="adskip-start-input" placeholder="05:57" />
            <span class="adskip-sep">至</span>
            <input type="text" class="adskip-end-input" placeholder="06:17" />
            <button type="button" class="adskip-apply-btn">应用</button>
          </div>
          <div class="adskip-footer">
            <span class="adskip-hint">智能已净化时不误跳正片</span>
            <button type="button" class="adskip-reset-btn">恢复默认</button>
          </div>
        </div>
      </xg-icon>
    `
  }
}
