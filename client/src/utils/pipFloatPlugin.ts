import { Plugin } from 'xgplayer'
import { ElMessage } from 'element-plus'

const { POSITIONS } = Plugin

/**
 * 融入 xgplayer 底部控制栏的一键悬浮窗（画中画 / PiP）插件
 * 兼容 Chrome / Edge / Arc / Firefox 标准 Picture-in-Picture API 及 Safari WebKit API
 */
export class PipFloatPlugin extends Plugin {
  static get pluginName() {
    return 'pipFloat'
  }

  static get defaultConfig() {
    return {
      position: POSITIONS.CONTROLS_RIGHT,
      index: 5,
    }
  }

  private isPipActive = false
  private boundKeyHandler: ((e: KeyboardEvent) => void) | null = null
  private boundEnterPip: (() => void) | null = null
  private boundLeavePip: (() => void) | null = null
  private boundWebkitChange: (() => void) | null = null
  private boundVideoEl: HTMLVideoElement | null = null

  constructor(args: any) {
    super(args)
  }

  private getVideoEl(): HTMLVideoElement | null {
    const media = (this.player as any)?.media || (this.player as any)?.video
    if (media instanceof HTMLVideoElement) {
      return media
    }
    const found = this.player?.root?.querySelector('video')
    return found instanceof HTMLVideoElement ? found : null
  }

  private checkPipState(video: HTMLVideoElement | null): boolean {
    if (!video) return false
    const anyVideo = video as any
    if (document.pictureInPictureElement === video) return true
    if (anyVideo.webkitPresentationMode === 'picture-in-picture') return true
    return false
  }

  private updateUI(active: boolean) {
    this.isPipActive = active
    const root = this.root as HTMLElement | null
    if (!root) return
    if (active) {
      root.classList.add('xgplayer-pip-active')
      root.setAttribute('title', '退出悬浮窗 (快捷键 P)')
    } else {
      root.classList.remove('xgplayer-pip-active')
      root.setAttribute('title', '悬浮窗播放 (快捷键 P)')
    }
    const tips = root.querySelector('.xg-tips') as HTMLElement | null
    if (tips) {
      tips.textContent = active ? '退出悬浮窗' : '悬浮窗播放'
    }
  }

  private bindVideoEvents() {
    const video = this.getVideoEl()
    if (!video || video === this.boundVideoEl) return

    this.unbindVideoEvents()
    this.boundVideoEl = video

    // 确保允许画中画
    try {
      video.disablePictureInPicture = false
      video.removeAttribute('disablepictureinpicture')
    } catch {
      // ignore
    }

    this.boundEnterPip = () => this.updateUI(true)
    this.boundLeavePip = () => this.updateUI(false)
    this.boundWebkitChange = () => this.updateUI(this.checkPipState(video))

    video.addEventListener('enterpictureinpicture', this.boundEnterPip)
    video.addEventListener('leavepictureinpicture', this.boundLeavePip)
    video.addEventListener('webkitpresentationmodechanged', this.boundWebkitChange as EventListener)
  }

  private unbindVideoEvents() {
    if (!this.boundVideoEl) return
    if (this.boundEnterPip) {
      this.boundVideoEl.removeEventListener('enterpictureinpicture', this.boundEnterPip)
    }
    if (this.boundLeavePip) {
      this.boundVideoEl.removeEventListener('leavepictureinpicture', this.boundLeavePip)
    }
    if (this.boundWebkitChange) {
      this.boundVideoEl.removeEventListener(
        'webkitpresentationmodechanged',
        this.boundWebkitChange as EventListener
      )
    }
    this.boundVideoEl = null
  }

  private async togglePip() {
    const video = this.getVideoEl()
    if (!video) {
      ElMessage.warning('视频尚未加载完成，请稍后再试')
      return
    }

    this.bindVideoEvents()
    const anyVideo = video as any

    try {
      video.disablePictureInPicture = false
      video.removeAttribute('disablepictureinpicture')

      // 已处于悬浮窗则退出
      if (this.checkPipState(video)) {
        if (document.pictureInPictureElement) {
          await document.exitPictureInPicture()
        } else if (typeof anyVideo.webkitSetPresentationMode === 'function') {
          anyVideo.webkitSetPresentationMode('inline')
        }
        this.updateUI(false)
        return
      }

      // 若视频尚未加载元数据，尝试先触发播放并等待元数据就绪
      if (video.readyState === 0) {
        try {
          await (this.player as any).play()
        } catch {
          // 忽略自动播放限制，继续等待元数据
        }
        if (video.readyState === 0) {
          await new Promise<void>((resolve) => {
            const timer = window.setTimeout(resolve, 1500)
            video.addEventListener(
              'loadedmetadata',
              () => {
                window.clearTimeout(timer)
                resolve()
              },
              { once: true }
            )
          })
        }
      }

      // 标准 Picture-in-Picture API（Chrome / Edge / Arc / Firefox）
      if (typeof video.requestPictureInPicture === 'function' && document.pictureInPictureEnabled) {
        await video.requestPictureInPicture()
        this.updateUI(true)
        return
      }

      // Safari 原生画中画 API
      if (
        typeof anyVideo.webkitSupportsPresentationMode === 'function' &&
        anyVideo.webkitSupportsPresentationMode('picture-in-picture')
      ) {
        anyVideo.webkitSetPresentationMode('picture-in-picture')
        this.updateUI(true)
        return
      }

      ElMessage.warning('当前浏览器暂不支持悬浮窗画中画播放')
    } catch (err: any) {
      const msg = err?.message || ''
      if (msg.includes('Metadata')) {
        ElMessage.warning('请先点击播放视频后再开启悬浮窗')
      } else {
        ElMessage.warning('开启悬浮窗失败，请先点击播放视频后再试')
      }
    }
  }

  afterCreate() {
    this.bind('click', (e: Event) => {
      e.stopPropagation()
      e.preventDefault()
      this.togglePip()
    })

    // 支持快捷键 P 一键切换悬浮窗（输入框聚焦时不触发）
    this.boundKeyHandler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return
      }
      if (!e.metaKey && !e.ctrlKey && !e.altKey && (e.key === 'p' || e.key === 'P')) {
        e.preventDefault()
        this.togglePip()
      }
    }
    window.addEventListener('keydown', this.boundKeyHandler)
  }

  afterPlayerInit() {
    this.bindVideoEvents()
    this.updateUI(this.checkPipState(this.getVideoEl()))
  }

  destroy() {
    this.unbindVideoEvents()
    if (this.boundKeyHandler) {
      window.removeEventListener('keydown', this.boundKeyHandler)
      this.boundKeyHandler = null
    }
  }

  render() {
    return `
      <xg-icon class="xgplayer-pip-float" title="悬浮窗播放 (快捷键 P)">
        <div class="xgplayer-icon">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" xmlns="http://www.w3.org/2000/svg">
            <rect x="2.5" y="4" width="19" height="15" rx="2.2" stroke="currentColor" stroke-width="1.8"/>
            <rect x="11.5" y="10.5" width="7.8" height="5.8" rx="1.2" fill="currentColor"/>
          </svg>
        </div>
        <div class="xg-tips">悬浮窗播放</div>
      </xg-icon>
    `
  }
}
