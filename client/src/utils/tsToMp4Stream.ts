import { TsDemuxer, TrackType, VideoTrack, AudioTrack, MetadataTrack } from 'xgplayer-transmuxer'
import { MP4 } from 'xgplayer-transmuxer/es/mp4/mp4.js'

const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000,
  24000, 22050, 16000, 12000, 11025, 8000, 7350,
]

/**
 * 修正 xgplayer-transmuxer 为兼容浏览器 MSE 而强行篡改的 AAC AudioSpecificConfig。
 * 原库在桌面 Chrome/Safari 下会把 AAC-LC (objectType=2) 强行改写成畸形的 mp4a.40.5 (4字节)，
 * 导致 macOS QuickTime / CoreAudio 声音变粗并出现爆破杂音。
 * 这里按 ADTS 真实 objectType / sampleRateIndex / channelCount 重建标准 2 字节 ISO 14496-3 配置。
 */
function normalizeAudioTrackConfig(audioTrack: AudioTrack) {
  if (!audioTrack || !audioTrack.exist()) return
  const anyTrack = audioTrack as any
  if (audioTrack.codecType && audioTrack.codecType !== 'aac') return

  const objType: number =
    typeof anyTrack.objectType === 'number' && anyTrack.objectType >= 1 && anyTrack.objectType <= 4
      ? anyTrack.objectType
      : 2 // 默认 AAC-LC

  let freqIdx: number =
    typeof anyTrack.sampleRateIndex === 'number' &&
    anyTrack.sampleRateIndex >= 0 &&
    anyTrack.sampleRateIndex < AAC_SAMPLE_RATES.length
      ? anyTrack.sampleRateIndex
      : AAC_SAMPLE_RATES.indexOf(audioTrack.sampleRate || audioTrack.timescale || 48000)

  if (freqIdx < 0) freqIdx = 3 // 48000Hz

  const ch: number =
    typeof audioTrack.channelCount === 'number' && audioTrack.channelCount >= 1 && audioTrack.channelCount <= 7
      ? audioTrack.channelCount
      : 2

  const b0 = ((objType & 0x1f) << 3) | ((freqIdx & 0x0e) >> 1)
  const b1 = ((freqIdx & 0x01) << 7) | ((ch & 0x0f) << 3)

  audioTrack.config = [b0, b1]
  audioTrack.codec = `mp4a.40.${objType}`
  anyTrack.parsedCodec = `mp4a.40.${objType}`
  if (!audioTrack.sampleRate) {
    audioTrack.sampleRate = AAC_SAMPLE_RATES[freqIdx]
  }
  audioTrack.timescale = audioTrack.sampleRate
}

interface SttsEntry {
  count: number
  value: number
}

interface TrackCollector {
  sampleSizes: number[]
  stts: SttsEntry[]
  ctts: SttsEntry[]
  stss: number[]
  chunkOffsets: number[]
  chunkSampleCounts: number[]
  totalDuration: number
  sampleCount: number
  hasNegativeOrNonZeroCts: boolean
}

function createCollector(): TrackCollector {
  return {
    sampleSizes: [],
    stts: [],
    ctts: [],
    stss: [],
    chunkOffsets: [],
    chunkSampleCounts: [],
    totalDuration: 0,
    sampleCount: 0,
    hasNegativeOrNonZeroCts: false,
  }
}

function pushRle(arr: SttsEntry[], value: number) {
  const last = arr[arr.length - 1]
  if (last && last.value === value) {
    last.count++
  } else {
    arr.push({ count: 1, value })
  }
}

function makeBox(type: string, ...payloads: Uint8Array[]): Uint8Array {
  let size = 8
  for (const p of payloads) size += p.byteLength
  const out = new Uint8Array(size)
  const view = new DataView(out.buffer)
  view.setUint32(0, size, false)
  out[4] = type.charCodeAt(0)
  out[5] = type.charCodeAt(1)
  out[6] = type.charCodeAt(2)
  out[7] = type.charCodeAt(3)
  let offset = 8
  for (const p of payloads) {
    out.set(p, offset)
    offset += p.byteLength
  }
  return out
}

function buildSttsBox(entries: SttsEntry[]): Uint8Array {
  const payload = new Uint8Array(8 + entries.length * 8)
  const view = new DataView(payload.buffer)
  view.setUint32(4, entries.length, false)
  let off = 8
  for (const e of entries) {
    view.setUint32(off, e.count, false)
    view.setUint32(off + 4, Math.max(0, Math.round(e.value)), false)
    off += 8
  }
  return makeBox('stts', payload)
}

function buildCttsBox(entries: SttsEntry[]): Uint8Array {
  // 使用 version=1（支持有符号 int32 composition offset，兼容所有 B 帧编码）
  const payload = new Uint8Array(8 + entries.length * 8)
  const view = new DataView(payload.buffer)
  view.setUint8(0, 1) // version 1: signed offsets
  view.setUint32(4, entries.length, false)
  let off = 8
  for (const e of entries) {
    view.setUint32(off, e.count, false)
    view.setInt32(off + 4, Math.round(e.value), false)
    off += 8
  }
  return makeBox('ctts', payload)
}

function buildStscBox(chunkSampleCounts: number[]): Uint8Array {
  // 压缩相邻相同 sample-per-chunk 的条目
  const entries: Array<{ firstChunk: number; samplesPerChunk: number }> = []
  for (let i = 0; i < chunkSampleCounts.length; i++) {
    const cnt = chunkSampleCounts[i]
    const last = entries[entries.length - 1]
    if (!last || last.samplesPerChunk !== cnt) {
      entries.push({ firstChunk: i + 1, samplesPerChunk: cnt })
    }
  }
  const payload = new Uint8Array(8 + entries.length * 12)
  const view = new DataView(payload.buffer)
  view.setUint32(4, entries.length, false)
  let off = 8
  for (const e of entries) {
    view.setUint32(off, e.firstChunk, false)
    view.setUint32(off + 4, e.samplesPerChunk, false)
    view.setUint32(off + 8, 1, false) // sample_description_index = 1
    off += 12
  }
  return makeBox('stsc', payload)
}

function buildStszBox(sizes: number[]): Uint8Array {
  const payload = new Uint8Array(12 + sizes.length * 4)
  const view = new DataView(payload.buffer)
  view.setUint32(8, sizes.length, false)
  let off = 12
  for (let i = 0; i < sizes.length; i++) {
    view.setUint32(off, sizes[i], false)
    off += 4
  }
  return makeBox('stsz', payload)
}

function buildCo64Box(offsets: number[]): Uint8Array {
  // 始终使用 64 位 co64，避免 >2GB/4GB 电影偏移溢出，且所有主流播放器均原生支持
  const payload = new Uint8Array(8 + offsets.length * 8)
  const view = new DataView(payload.buffer)
  view.setUint32(4, offsets.length, false)
  let off = 8
  for (let i = 0; i < offsets.length; i++) {
    const val = offsets[i]
    const hi = Math.floor(val / 4294967296)
    const lo = val >>> 0
    view.setUint32(off, hi, false)
    view.setUint32(off + 4, lo, false)
    off += 8
  }
  return makeBox('co64', payload)
}

function buildStssBox(keyframes: number[]): Uint8Array {
  const payload = new Uint8Array(8 + keyframes.length * 4)
  const view = new DataView(payload.buffer)
  view.setUint32(4, keyframes.length, false)
  let off = 8
  for (let i = 0; i < keyframes.length; i++) {
    view.setUint32(off, keyframes[i], false)
    off += 4
  }
  return makeBox('stss', payload)
}

function buildMvhdBox(timescale: number, duration: number, nextTrackId: number): Uint8Array {
  // version 1 (64-bit duration) 支持超长时长
  const payload = new Uint8Array(112)
  const view = new DataView(payload.buffer)
  payload[0] = 1 // version = 1
  // creation_time (8), modification_time (8) = 0
  view.setUint32(20, timescale, false)
  const durHi = Math.floor(duration / 4294967296)
  const durLo = duration >>> 0
  view.setUint32(24, durHi, false)
  view.setUint32(28, durLo, false)
  // rate = 0x00010000 (1.0)
  view.setUint32(32, 0x00010000, false)
  // volume = 0x0100 (1.0)
  view.setUint16(36, 0x0100, false)
  // unity matrix (36 bytes) at offset 48
  view.setUint32(48, 0x00010000, false)
  view.setUint32(64, 0x00010000, false)
  view.setUint32(80, 0x40000000, false)
  // next_track_ID at offset 108
  view.setUint32(108, nextTrackId, false)
  return makeBox('mvhd', payload)
}

function buildTkhdBox(
  trackId: number,
  durationInMovieTimescale: number,
  width: number,
  height: number,
  isAudio: boolean
): Uint8Array {
  // version 1 (64-bit duration)
  const payload = new Uint8Array(96)
  const view = new DataView(payload.buffer)
  payload[0] = 1 // version = 1
  payload[3] = 0x03 // flags = Track_enabled | Track_in_movie
  view.setUint32(20, trackId, false)
  const durHi = Math.floor(durationInMovieTimescale / 4294967296)
  const durLo = durationInMovieTimescale >>> 0
  view.setUint32(28, durHi, false)
  view.setUint32(32, durLo, false)
  // volume at offset 48 (for audio = 0x0100)
  if (isAudio) {
    view.setUint16(48, 0x0100, false)
  }
  // unity matrix at offset 52
  view.setUint32(52, 0x00010000, false)
  view.setUint32(68, 0x00010000, false)
  view.setUint32(84, 0x40000000, false)
  // width & height as 16.16 fixed point at offset 88 & 92
  view.setUint32(88, (width & 0xffff) << 16, false)
  view.setUint32(92, (height & 0xffff) << 16, false)
  return makeBox('tkhd', payload)
}

function buildMdhdBox(timescale: number, duration: number): Uint8Array {
  // version 1 (64-bit duration)
  const payload = new Uint8Array(36)
  const view = new DataView(payload.buffer)
  payload[0] = 1
  view.setUint32(20, timescale, false)
  const durHi = Math.floor(duration / 4294967296)
  const durLo = duration >>> 0
  view.setUint32(24, durHi, false)
  view.setUint32(28, durLo, false)
  // language = 'und' (0x55c4)
  view.setUint16(32, 0x55c4, false)
  return makeBox('mdhd', payload)
}

function buildFtypBox(): Uint8Array {
  const payload = new Uint8Array([
    // major_brand: isom
    0x69, 0x73, 0x6f, 0x6d,
    // minor_version: 512
    0x00, 0x00, 0x02, 0x00,
    // compatible_brands: isom, iso2, avc1, mp41
    0x69, 0x73, 0x6f, 0x6d,
    0x69, 0x73, 0x6f, 0x32,
    0x61, 0x76, 0x63, 0x31,
    0x6d, 0x70, 0x34, 0x31,
  ])
  return makeBox('ftyp', payload)
}

function buildMdatLargeHeader(mdatTotalSize: number): Uint8Array {
  // 16 字节 64-bit extended size mdat 头：[0,0,0,1] 'mdat' [8-byte largesize]
  const hdr = new Uint8Array(16)
  const view = new DataView(hdr.buffer)
  view.setUint32(0, 1, false)
  hdr[4] = 0x6d // 'm'
  hdr[5] = 0x64 // 'd'
  hdr[6] = 0x61 // 'a'
  hdr[7] = 0x74 // 't'
  const hi = Math.floor(mdatTotalSize / 4294967296)
  const lo = mdatTotalSize >>> 0
  view.setUint32(8, hi, false)
  view.setUint32(12, lo, false)
  return hdr
}

/**
 * 浏览器内流式无损 MPEG-TS -> 标准 MP4（ftyp + mdat(64-bit) + moov(co64)）转封装器
 * - 逐个 TS 分片解复用并立刻输出音视频帧字节，不将整片保存在单块连续 ArrayBuffer 中
 * - 兼容 File System Access API 流式直写磁盘（0 内存压力）与 Blob 分块导出
 * - 生成标准非分片 MP4，完美兼容 macOS QuickTime、iPhone、剪映、VLC、IINA 等全平台播放器
 */
export class StreamingTsToMp4Muxer {
  private videoTrack = new VideoTrack()
  private audioTrack = new AudioTrack()
  private metadataTrack = new MetadataTrack()
  private demuxer: TsDemuxer

  private videoCol = createCollector()
  private audioCol = createCollector()

  private ftypBytes: Uint8Array
  private currentFileOffset = 0
  private mdatPayloadBytes = 0
  private segmentIndex = 0
  private expectedStartSec = 0

  constructor() {
    this.demuxer = new TsDemuxer(this.videoTrack, this.audioTrack, this.metadataTrack)
    this.ftypBytes = buildFtypBox()
    // 文件布局：[ftyp (32B)] [mdat 16B large header] [mdat payload...] [moov]
    this.currentFileOffset = this.ftypBytes.byteLength + 16
  }

  /** 获取 MP4 开头占位头（ftyp + 16字节 mdat 占位头），用于流式写入磁盘开头 */
  public getInitialHeader(): Uint8Array {
    const mdatPlaceholder = buildMdatLargeHeader(16)
    const out = new Uint8Array(this.ftypBytes.byteLength + mdatPlaceholder.byteLength)
    out.set(this.ftypBytes, 0)
    out.set(mdatPlaceholder, this.ftypBytes.byteLength)
    return out
  }

  public getMdatHeaderOffset(): number {
    return this.ftypBytes.byteLength
  }

  /**
   * 喂入一个 MPEG-TS 分片，立刻返回待写入 mdat 的音视频帧载荷字节数组
   */
  public pushTsSegment(
    tsBytes: Uint8Array,
    durationSec: number,
    discontinuity = false
  ): Uint8Array[] {
    if (!tsBytes || tsBytes.byteLength === 0) return []

    const isFirst = this.segmentIndex === 0
    const isDisc = isFirst || discontinuity
    const isContiguous = !isDisc

    // 拆分为 demux -> 修正原生 AAC 配置 -> fix，确保 TsFixer 补帧与最终 esds 均使用正确的 mp4a.40.2 配置
    this.demuxer.demux(tsBytes, isDisc, isContiguous)
    normalizeAudioTrackConfig(this.audioTrack)
    this.demuxer.fix(this.expectedStartSec, isDisc, isContiguous)
    normalizeAudioTrackConfig(this.audioTrack)

    this.segmentIndex++
    if (Number.isFinite(durationSec) && durationSec > 0) {
      this.expectedStartSec += durationSec
    }

    const outChunks: Uint8Array[] = []

    // 1. 抽取当前分片的视频帧，写成一个 chunk
    if (this.videoTrack.exist() && this.videoTrack.samples.length > 0) {
      const samples = this.videoTrack.samples
      let chunkSize = 0
      const frameSizes: number[] = new Array(samples.length)
      for (let i = 0; i < samples.length; i++) {
        const s = samples[i]
        let sz = 0
        for (let j = 0; j < s.units.length; j++) {
          sz += 4 + s.units[j].byteLength
        }
        frameSizes[i] = sz
        chunkSize += sz
      }

      if (chunkSize > 0) {
        const buf = new Uint8Array(chunkSize)
        const view = new DataView(buf.buffer)
        let off = 0

        this.videoCol.chunkOffsets.push(this.currentFileOffset)
        this.videoCol.chunkSampleCounts.push(samples.length)

        // 推断默认帧时长（防止末帧 duration 异常为 0）
        const defaultDur =
          samples.length > 1 && samples[0].duration > 0
            ? samples[0].duration
            : Math.round((this.videoTrack.timescale || 90000) / 25)

        for (let i = 0; i < samples.length; i++) {
          const s = samples[i]
          for (let j = 0; j < s.units.length; j++) {
            const u = s.units[j]
            view.setUint32(off, u.byteLength, false)
            off += 4
            buf.set(u, off)
            off += u.byteLength
          }

          this.videoCol.sampleCount++
          this.videoCol.sampleSizes.push(frameSizes[i])

          const dur = s.duration > 0 ? s.duration : defaultDur
          this.videoCol.totalDuration += dur
          pushRle(this.videoCol.stts, dur)

          const cts = Number.isFinite(s.cts) ? Math.round(s.cts) : 0
          if (cts !== 0) this.videoCol.hasNegativeOrNonZeroCts = true
          pushRle(this.videoCol.ctts, cts)

          if (s.keyframe) {
            this.videoCol.stss.push(this.videoCol.sampleCount)
          }
        }

        this.currentFileOffset += chunkSize
        this.mdatPayloadBytes += chunkSize
        outChunks.push(buf)
      }
      this.videoTrack.samples = []
    }

    // 2. 抽取当前分片的音频帧，写成一个 chunk
    if (this.audioTrack.exist() && this.audioTrack.samples.length > 0) {
      const samples = this.audioTrack.samples
      let chunkSize = 0
      for (let i = 0; i < samples.length; i++) {
        chunkSize += samples[i].data.byteLength
      }

      if (chunkSize > 0) {
        const buf = new Uint8Array(chunkSize)
        let off = 0

        this.audioCol.chunkOffsets.push(this.currentFileOffset)
        this.audioCol.chunkSampleCounts.push(samples.length)

        const defaultDur =
          samples.length > 0 && samples[0].duration > 0
            ? samples[0].duration
            : 1024

        for (let i = 0; i < samples.length; i++) {
          const s = samples[i]
          const len = s.data.byteLength
          buf.set(s.data, off)
          off += len

          this.audioCol.sampleCount++
          this.audioCol.sampleSizes.push(len)

          const dur = s.duration > 0 ? s.duration : defaultDur
          this.audioCol.totalDuration += dur
          pushRle(this.audioCol.stts, dur)
        }

        this.currentFileOffset += chunkSize
        this.mdatPayloadBytes += chunkSize
        outChunks.push(buf)
      }
      this.audioTrack.samples = []
    }

    return outChunks
  }

  public hasValidTracks(): boolean {
    return this.videoCol.sampleCount > 0 || this.audioCol.sampleCount > 0
  }

  /** 生成完整的标准 mdat 头（用于回填文件开头）与末尾 moov 索引盒 */
  public finalize(): {
    ftyp: Uint8Array
    mdatHeader: Uint8Array
    moov: Uint8Array
  } {
    const movieTimescale = 1000
    const tracks: Uint8Array[] = []
    let maxMovieDuration = 0
    let nextTrackId = 1

    const buildTrack = (
      track: VideoTrack | AudioTrack,
      col: TrackCollector,
      isAudio: boolean
    ) => {
      const trackId = nextTrackId++
      track.id = trackId
      const ts = track.timescale || (isAudio ? 48000 : 90000)
      const trackDurInMovie = Math.round((col.totalDuration / ts) * movieTimescale)
      if (trackDurInMovie > maxMovieDuration) {
        maxMovieDuration = trackDurInMovie
      }

      const stblChildren: Uint8Array[] = [
        MP4.stsd(track),
        buildSttsBox(col.stts),
        buildStscBox(col.chunkSampleCounts),
        buildStszBox(col.sampleSizes),
        buildCo64Box(col.chunkOffsets),
      ]
      if (!isAudio && col.stss.length > 0) {
        stblChildren.push(buildStssBox(col.stss))
      }
      if (!isAudio && col.hasNegativeOrNonZeroCts && col.ctts.length > 0) {
        stblChildren.push(buildCttsBox(col.ctts))
      }

      const stbl = makeBox('stbl', ...stblChildren)
      const minf = makeBox(
        'minf',
        isAudio ? MP4.SMHD : MP4.VMHD,
        MP4.DINF,
        stbl
      )
      const mdia = makeBox(
        'mdia',
        buildMdhdBox(ts, col.totalDuration),
        MP4.hdlr(track.type),
        minf
      )
      const width = isAudio ? 0 : (track as VideoTrack).width || 0
      const height = isAudio ? 0 : (track as VideoTrack).height || 0
      const tkhd = buildTkhdBox(trackId, trackDurInMovie, width, height, isAudio)
      tracks.push(makeBox('trak', tkhd, mdia))
    }

    if (this.videoTrack.exist() && this.videoCol.sampleCount > 0) {
      buildTrack(this.videoTrack, this.videoCol, false)
    }
    if (this.audioTrack.exist() && this.audioCol.sampleCount > 0) {
      normalizeAudioTrackConfig(this.audioTrack)
      buildTrack(this.audioTrack, this.audioCol, true)
    }

    const mvhd = buildMvhdBox(movieTimescale, maxMovieDuration, nextTrackId)
    const moov = makeBox('moov', mvhd, ...tracks)
    const mdatHeader = buildMdatLargeHeader(16 + this.mdatPayloadBytes)

    return {
      ftyp: this.ftypBytes,
      mdatHeader,
      moov,
    }
  }
}
