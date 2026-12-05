/**
 * Instagram Reels recorder: your camera on top, the StemDeck window below,
 * composited onto a 1080x1920 canvas and muxed with the master mix.
 *
 * The window capture is granted without a picker by the main process
 * (setDisplayMediaRequestHandler), which always hands back StemDeck's own window.
 *
 * A take owns every stream and recorder it creates. Stopping — whether the
 * user presses STOP or the OS ends the screen share — tears the whole take
 * down, so the next take always starts from fresh tracks and an empty chunk
 * buffer. The mic is mixed into the reel tap only, never the speakers.
 */
import { engine } from '../audio/engine'

export const REEL_WIDTH = 1080
export const REEL_HEIGHT = 1920
/** Camera occupies the top half; the deck gets the rest. */
const CAMERA_HEIGHT = 960
const FPS = 30
const BACKGROUND = '#0b0d12'

const VIDEO_MIME_CANDIDATES = [
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm'
]

/** The slice of the audio engine a take needs. Injectable for headless tests. */
export interface ReelAudioRoute {
  readonly reelAudioStream: MediaStream
  attachMic(stream: MediaStream): void
  detachMic(): void
  setMicLevel(value: number): void
}

function pickMimeType(): string | undefined {
  // Guard the static helper: it is absent in some test/lite environments, and
  // MediaRecorder itself falls back to its default codec when we pass nothing.
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return undefined
  }
  return VIDEO_MIME_CANDIDATES.find((type) => MediaRecorder.isTypeSupported(type))
}

function stopStream(stream: MediaStream | null): void {
  stream?.getTracks().forEach((track) => track.stop())
}

/** Fill the box, cropping the overflow — used for the camera. */
function drawCover(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  dx: number,
  dy: number,
  dw: number,
  dh: number
): void {
  const { videoWidth: vw, videoHeight: vh } = video
  if (!vw || !vh) return
  const scale = Math.max(dw / vw, dh / vh)
  const sw = dw / scale
  const sh = dh / scale
  ctx.drawImage(video, (vw - sw) / 2, (vh - sh) / 2, sw, sh, dx, dy, dw, dh)
}

/** Fit inside the box, letterboxed — used for the deck, which must stay whole. */
function drawContain(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  dx: number,
  dy: number,
  dw: number,
  dh: number
): void {
  const { videoWidth: vw, videoHeight: vh } = video
  if (!vw || !vh) return
  const scale = Math.min(dw / vw, dh / vh)
  const w = vw * scale
  const h = vh * scale
  ctx.drawImage(video, dx + (dw - w) / 2, dy + (dh - h) / 2, w, h)
}

async function playInto(stream: MediaStream): Promise<HTMLVideoElement> {
  const video = document.createElement('video')
  video.srcObject = stream
  video.muted = true
  video.playsInline = true
  try {
    await video.play()
  } catch {
    // Autoplay rejection doesn't stop frames from reaching drawImage on most
    // platforms; the take must not fail just because playback was refused.
  }
  return video
}

export class ReelRecorder {
  private canvas = document.createElement('canvas')
  private ctx: CanvasRenderingContext2D
  private audio: ReelAudioRoute
  private cameraStream: MediaStream | null = null
  private screenStream: MediaStream | null = null
  private micStream: MediaStream | null = null
  /** Canvas capture for this take — a new one is made every start(). */
  private captureStream: MediaStream | null = null
  private cameraVideo: HTMLVideoElement | null = null
  private screenVideo: HTMLVideoElement | null = null
  private recorder: MediaRecorder | null = null
  private chunks: Blob[] = []
  private raf = 0
  /** One promise per take, so repeated stop() calls share a single result. */
  private stopPromise: Promise<Blob> | null = null
  /** True once the take is finished (or being finished); draw() and mic toggles stand down. */
  private closed = true
  /** True between start() entry and exit, so two starts can't interleave. */
  private starting = false
  private screenEndedHandled = false
  /** Set only when the screen share ended from outside; survives releaseTake. */
  private externalEnd = false
  private screenTrack: MediaStreamTrack | null = null
  startedAt = 0

  /** Fired when the user ends the screen share from outside the app. */
  onScreenEnded: (() => void) | null = null

  constructor(audio: ReelAudioRoute = engine) {
    this.canvas.width = REEL_WIDTH
    this.canvas.height = REEL_HEIGHT
    this.ctx = this.canvas.getContext('2d')!
    this.audio = audio
  }

  /** Live camera feed, for the framing preview. */
  get camera(): MediaStream | null {
    return this.cameraStream
  }

  /** True while frames are being captured; false before start() and after stop(). */
  get isRecording(): boolean {
    return this.recorder !== null && !this.closed
  }

  /** True when the take was ended by the OS screen-share indicator. */
  get endedExternally(): boolean {
    return this.externalEnd
  }

  async start(): Promise<void> {
    if (this.starting || (this.recorder && !this.closed)) {
      throw new Error('Reel recorder is already running')
    }
    // A previous take may still be flushing. Wait for its release before
    // overwriting the fields, or the old streams would leak unreleased.
    if (this.stopPromise) await this.stopPromise
    this.starting = true
    this.resetTake()
    try {
      const cameraStream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
        audio: false
      })
      this.cameraStream = cameraStream
      this.assertLive()
      const screenStream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: FPS },
        audio: false
      })
      this.screenStream = screenStream
      this.assertLive()
      this.cameraVideo = await playInto(cameraStream)
      this.screenVideo = await playInto(screenStream)
      this.assertLive()

      // Stopping the share from the OS-level indicator must end the take too.
      const screenTrack = screenStream.getVideoTracks()[0] ?? null
      this.screenTrack = screenTrack
      screenTrack?.addEventListener('ended', this.handleScreenEnded)
      // The track can already be ended before we got here to listen. Ending
      // the take now means start() must not go on to build a recorder.
      if (screenTrack?.readyState === 'ended') {
        this.handleScreenEnded()
        this.assertLive()
      }

      // A fresh capture stream per take: the previous one is stopped and
      // would hand the recorder a dead video track.
      const canvasStream = this.canvas.captureStream(FPS)
      this.captureStream = canvasStream
      const videoTrack = canvasStream.getVideoTracks()[0]

      const audioTrack = this.reelAudioTrack()
      const mixed = new MediaStream(audioTrack ? [videoTrack, audioTrack] : [videoTrack])
      this.chunks = []
      const recorder = new MediaRecorder(mixed, {
        mimeType: pickMimeType(),
        videoBitsPerSecond: 8_000_000,
        audioBitsPerSecond: 192_000
      })
      this.recorder = recorder
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) this.chunks.push(e.data)
      }
      // Starting the recorder can trip an "ended" listener (mocks and some
      // platforms fire it synchronously); a take that already stopped must
      // not be drawn or timestamped again.
      if (this.closed) throw new Error('The reel was stopped before it started')
      recorder.start(1000)
      this.startedAt = performance.now()
      this.draw()
    } catch (err) {
      // Never leave a half-open take behind if camera or screen acquisition
      // fails, or if stop() raced us while the permissions were pending.
      this.releaseTake()
      throw err
    } finally {
      this.starting = false
    }
  }

  /** Abort start() if stop() finished the take while we awaited a permission. */
  private assertLive(): void {
    if (this.closed) throw new Error('The reel was stopped before it started')
  }

  /**
   * Master mix track for the reel. Kept behind a guard so a take can still
   * record (silently) when the audio engine isn't initialised yet.
   */
  private reelAudioTrack(): MediaStreamTrack | null {
    try {
      return this.audio.reelAudioStream?.getAudioTracks?.()[0] ?? null
    } catch {
      return null
    }
  }

  private handleScreenEnded = (): void => {
    if (this.screenEndedHandled || this.closed) return
    this.screenEndedHandled = true
    this.externalEnd = true
    // Finish the take here, not just notify: an OS-ended share must produce a
    // saveable file even if nobody is listening to onScreenEnded.
    void this.stop().catch(() => {})
    this.onScreenEnded?.()
  }

  private draw = (): void => {
    if (this.closed) return
    this.raf = requestAnimationFrame(this.draw)
    const ctx = this.ctx
    ctx.fillStyle = BACKGROUND
    ctx.fillRect(0, 0, REEL_WIDTH, REEL_HEIGHT)
    if (this.cameraVideo) drawCover(ctx, this.cameraVideo, 0, 0, REEL_WIDTH, CAMERA_HEIGHT)
    if (this.screenVideo) {
      drawContain(ctx, this.screenVideo, 0, CAMERA_HEIGHT, REEL_WIDTH, REEL_HEIGHT - CAMERA_HEIGHT)
    }
    // Seam between the two halves
    ctx.fillStyle = 'rgba(255, 255, 255, 0.08)'
    ctx.fillRect(0, CAMERA_HEIGHT - 1, REEL_WIDTH, 2)
  }

  /** Open the mic and route it into the reel mix (not the speakers). */
  async enableMic(): Promise<void> {
    if (this.closed) throw new Error('The reel is not recording')
    if (!this.micStream) {
      const micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      })
      if (this.closed) {
        // stop() won the race while we were waiting for permission.
        stopStream(micStream)
        throw new Error('The reel stopped before the mic opened')
      }
      this.micStream = micStream
      try {
        this.audio.attachMic(micStream)
      } catch (err) {
        stopStream(micStream)
        this.micStream = null
        throw err
      }
    }
    this.audio.setMicLevel(1)
  }

  muteMic(): void {
    if (this.closed) return
    this.audio.setMicLevel(0)
  }

  /**
   * Finish the take: cancel the draw loop, stop the recorder, then release
   * every track and the mic routing. Idempotent — a second call returns the
   * same blob instead of throwing or producing a second file.
   */
  stop(): Promise<Blob> {
    this.stopPromise ??= this.finishTake()
    return this.stopPromise
  }

  private async finishTake(): Promise<Blob> {
    this.closed = true
    this.cancelDraw()
    const recorder = this.recorder
    const chunks = this.chunks
    let blob: Blob
    if (recorder && recorder.state !== 'inactive') {
      blob = await new Promise<Blob>((resolve) => {
        let settled = false
        const finish = (): void => {
          if (settled) return
          settled = true
          resolve(new Blob(chunks, { type: 'video/webm' }))
        }
        recorder.onstop = finish
        recorder.onerror = finish
        try {
          recorder.stop()
        } catch {
          // Already inactive (e.g. the platform stopped it for us): the chunks
          // collected so far are still good.
          finish()
        }
      })
    } else {
      blob = new Blob(chunks, { type: 'video/webm' })
    }
    this.releaseTake()
    return blob
  }

  private cancelDraw(): void {
    if (this.raf) {
      cancelAnimationFrame(this.raf)
      this.raf = 0
    }
  }

  /** Forget the previous take so start() builds everything from scratch. */
  private resetTake(): void {
    this.stopPromise = null
    this.closed = false
    this.screenEndedHandled = false
    this.externalEnd = false
    this.chunks = []
    this.recorder = null
  }

  /** Stop and drop every resource this take created. Safe to call repeatedly. */
  private releaseTake(): void {
    this.closed = true
    this.cancelDraw()
    if (this.screenTrack) {
      this.screenTrack.removeEventListener('ended', this.handleScreenEnded)
      this.screenTrack = null
    }
    // Zero the gain before detaching: the speakers must never see the mic,
    // even for the instant the connection exists without it.
    this.safeAudio(() => this.audio.setMicLevel(0))
    this.safeAudio(() => this.audio.detachMic())
    for (const stream of [this.cameraStream, this.screenStream, this.micStream]) {
      stopStream(stream)
    }
    // Only the canvas video track belongs to us; its audio track is the
    // engine's long-lived master-mix tap and must stay alive.
    this.captureStream?.getVideoTracks().forEach((track) => track.stop())
    for (const video of [this.cameraVideo, this.screenVideo]) {
      if (!video) continue
      video.srcObject = null
      video.pause?.()
    }
    this.cameraStream = this.screenStream = this.micStream = null
    this.captureStream = null
    this.cameraVideo = this.screenVideo = null
    this.recorder = null
    this.chunks = []
  }

  private safeAudio(action: () => void): void {
    try {
      action()
    } catch {
      // Audio engine not initialised — there is no route to tear down.
    }
  }
}
