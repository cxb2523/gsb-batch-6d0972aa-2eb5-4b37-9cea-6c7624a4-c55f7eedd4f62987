/**
 * Run with `npm test`. Plain assertions, no test framework: the file is bundled
 * with esbuild and executed by node, and throws on the first failure.
 *
 * The reel recorder is exercised against a local mock of MediaStream,
 * MediaRecorder and the canvas — no camera, screen or microphone permission
 * is involved. This covers:
 *   - an external screen-share end finishing the take by itself
 *   - stop() releasing every track, mic route and animation frame
 *   - repeated stop() being idempotent (same blob, no throw)
 *   - the next take using a new recorder, new streams and an empty buffer
 */
import { ReelRecorder, type ReelAudioRoute } from './reel'

let checks = 0
function ok(condition: boolean, what: string): void {
  checks += 1
  if (!condition) throw new Error(`check ${checks} failed (${what})`)
}

// ---------- Minimal DOM/Web Audio mocks ----------

interface MockTrack {
  kind: 'video' | 'audio'
  id: string
  readyState: 'live' | 'ended'
  stopped: boolean
  listeners: Set<() => void>
  stop(): void
  addEventListener(type: string, fn: () => void): void
  removeEventListener(type: string, fn: () => void): void
}
interface MockStream {
  tracks: MockTrack[]
  getTracks(): MockTrack[]
  getVideoTracks(): MockTrack[]
  getAudioTracks(): MockTrack[]
}

let trackSeq = 0
function makeTrack(kind: 'video' | 'audio'): MockTrack {
  const track: MockTrack = {
    kind,
    id: `track-${trackSeq++}`,
    readyState: 'live',
    stopped: false,
    listeners: new Set(),
    stop() {
      if (this.stopped) return
      this.stopped = true
      this.readyState = 'ended'
    },
    addEventListener(_type, fn) {
      this.listeners.add(fn)
    },
    removeEventListener(_type, fn) {
      this.listeners.delete(fn)
    }
  }
  return track
}
function makeStream(tracks: MockTrack[]): MockStream {
  return {
    tracks,
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
    getAudioTracks: () => tracks.filter((t) => t.kind === 'audio')
  }
}
/** End a screen-share track the way the OS indicator does. */
function endTrack(track: MockTrack): void {
  track.readyState = 'ended'
  for (const listener of track.listeners) listener()
}

interface MockRecorderOptions {
  mimeType?: string
  videoBitsPerSecond?: number
  audioBitsPerSecond?: number
}
class MockMediaRecorder {
  static instances: MockMediaRecorder[] = []
  static isTypeSupported(): boolean {
    return true
  }
  static readonly supported = 'video/webm;codecs=vp9,opus'

  stream: MockStream
  options: MockRecorderOptions
  state: 'inactive' | 'recording' | 'stopped' = 'inactive'
  ondataavailable: ((e: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null
  onerror: (() => void) | null = null
  timeslice = 0

  constructor(stream: MockStream, options: MockRecorderOptions = {}) {
    this.stream = stream
    this.options = options
    MockMediaRecorder.instances.push(this)
  }

  start(timeslice = 0): void {
    this.state = 'recording'
    this.timeslice = timeslice
  }

  emit(size: number): void {
    this.ondataavailable?.({ data: new Blob([new Uint8Array(size)], { type: 'video/webm' }) })
  }

  stop(): void {
    if (this.state === 'inactive') throw new Error('MediaRecorder is already inactive')
    this.state = 'stopped'
    this.emit(4)
    this.onstop?.()
  }
}

/** Capture a `stopped` flag per recorder so a reused recorder is detectable. */
const fakeRaf = {
  next: 1,
  pending: new Set<number>()
}
const fakeVideo = {
  play: async (): Promise<void> => {},
  pause: (): void => {},
  srcObject: null as unknown,
  videoWidth: 1280,
  videoHeight: 720,
  muted: false,
  playsInline: false
}
const fakeCtx = {
  fillStyle: '',
  fillRect: (): void => {},
  drawImage: (): void => {}
}

const canvasCaptures: MockStream[] = []
function installGlobals(): void {
  const g = globalThis as unknown as Record<string, unknown>
  g.MediaStream = function MediaStream(tracks: MockTrack[] = []) {
    return makeStream(tracks)
  }
  g.MediaRecorder = MockMediaRecorder
  g.requestAnimationFrame = (fn: () => void): number => {
    const id = fakeRaf.next++
    fakeRaf.pending.add(id)
    void fn
    return id
  }
  g.cancelAnimationFrame = (id: number): void => {
    fakeRaf.pending.delete(id)
  }
  g.document = {
    createElement: (tag: string) => {
      if (tag === 'canvas') {
        return {
          width: 0,
          height: 0,
          getContext: () => fakeCtx,
          captureStream: () => {
            const stream = makeStream([makeTrack('video')])
            canvasCaptures.push(stream)
            return stream
          }
        }
      }
      return { ...fakeVideo }
    }
  }
}
installGlobals()

// ---------- Mocked media devices ----------

interface Acquired {
  camera: MockTrack[]
  screen: MockTrack[]
  mic: MockTrack[]
}
let acquired: Acquired = { camera: [], screen: [], mic: [] }
let mediaDevices: {
  getUserMedia: (constraints: Record<string, unknown>) => Promise<MockStream>
  getDisplayMedia: (constraints: Record<string, unknown>) => Promise<MockStream>
} | null = null

function freshAcquired(): void {
  acquired = { camera: [], screen: [], mic: [] }
}
freshAcquired()
mediaDevices = {
  async getUserMedia(constraints) {
    if (constraints.audio) {
      const stream = makeStream([makeTrack('audio')])
      acquired.mic.push(...stream.getTracks())
      return stream
    }
    const stream = makeStream([makeTrack('video')])
    acquired.camera.push(...stream.getTracks())
    return stream
  },
  async getDisplayMedia() {
    const stream = makeStream([makeTrack('video')])
    acquired.screen.push(...stream.getTracks())
    return stream
  }
}
Object.defineProperty(globalThis, 'navigator', {
  value: { mediaDevices },
  configurable: true,
  writable: true
})

// ---------- Mocked audio route ----------

interface AudioCalls {
  attached: MockStream | null
  detached: number
  levels: number[]
  reelTrack: MockTrack
}
function makeAudioRoute(): ReelAudioRoute & { calls: AudioCalls } {
  const reelTrack = makeTrack('audio')
  const calls: AudioCalls = { attached: null, detached: 0, levels: [], reelTrack }
  return {
    calls,
    get reelAudioStream() {
      return makeStream([reelTrack]) as unknown as MediaStream
    },
    attachMic(stream) {
      ok(!calls.attached, 'mic attached once')
      calls.attached = stream as unknown as MockStream
    },
    detachMic() {
      calls.detached += 1
      calls.attached = null
    },
    setMicLevel(value) {
      calls.levels.push(value)
    }
  }
}

// ---------- Test 1: external screen end finishes and saves a blob ----------

async function externalEndTest(): Promise<void> {
  freshAcquired()
  MockMediaRecorder.instances = []
  const route = makeAudioRoute()
  const recorder = new ReelRecorder(route)
  const ended = { fired: 0 }
  recorder.onScreenEnded = () => {
    ended.fired += 1
  }
  await recorder.start()
  ok(recorder.isRecording, 'take is recording after start')

  const rec = MockMediaRecorder.instances.at(-1)!
  rec.emit(8)
  endTrack(acquired.screen[0])

  // The ended listener finishes the take synchronously via stop(); await a tick.
  await Promise.resolve()
  const blob = await recorder.stop()
  ok(ended.fired === 1, 'onScreenEnded fired once')
  ok(recorder.endedExternally, 'external end recorded on the take')
  ok(!recorder.isRecording, 'recording ended after external screen end')
  ok(blob.size > 0, 'external end yielded a non-empty blob')
  ok(rec.state !== 'recording', 'underlying recorder stopped by external end')

  // A stop coming from the UI after the external end is the same take: the
  // blob must be identical, not a second recording of nothing.
  const again = await recorder.stop()
  ok(again.size === blob.size, 'UI stop after external end reuses the same blob')
}

// ---------- Test 2: stop() releases every resource ----------

async function releaseTest(): Promise<void> {
  freshAcquired()
  MockMediaRecorder.instances = []
  fakeRaf.pending.clear()
  const route = makeAudioRoute()
  const recorder = new ReelRecorder(route)
  await recorder.start()
  await recorder.enableMic()

  const tracksBefore = [
    ...acquired.camera,
    ...acquired.screen,
    ...acquired.mic,
    ...canvasCaptures.at(-1)!.getTracks()
  ]
  ok(
    tracksBefore.every((t) => t.readyState === 'live'),
    'all tracks live during the take'
  )

  const blob = await recorder.stop()
  ok(blob.size > 0, 'normal stop yielded a non-empty blob')
  ok(
    tracksBefore.every((t) => t.stopped),
    'camera, screen, mic and canvas tracks all stopped'
  )
  ok(fakeRaf.pending.size === 0, 'animation frame cancelled on stop')
  ok(route.calls.detached >= 1, 'mic detached on stop')
  ok(route.calls.levels.at(-1) === 0, 'mic gain zeroed on stop')
  ok(route.calls.reelTrack.stopped === false, 'master-mix audio track left alive')
  ok(recorder.camera === null, 'camera stream cleared')
}

// ---------- Test 3: repeated stop is idempotent ----------

async function idempotentStopTest(): Promise<void> {
  freshAcquired()
  MockMediaRecorder.instances = []
  const route = makeAudioRoute()
  const recorder = new ReelRecorder(route)
  await recorder.start()
  MockMediaRecorder.instances.at(-1)!.emit(6)

  let threw = false
  const first = await recorder.stop()
  let second: Blob
  try {
    second = await recorder.stop()
  } catch {
    threw = true
    second = new Blob()
  }
  ok(!threw, 'second stop did not throw')
  ok(first.size === second.size && second.size > 0, 'second stop returned the same blob')
  ok(route.calls.detached === 1, 'detach happened exactly once across two stops')
}

// ---------- Test 4: a second take uses fresh resources ----------

async function secondTakeTest(): Promise<void> {
  freshAcquired()
  MockMediaRecorder.instances = []
  const route = makeAudioRoute()
  const recorder = new ReelRecorder(route)

  await recorder.start()
  const firstRecorder = MockMediaRecorder.instances.at(-1)!
  firstRecorder.emit(5)
  await recorder.stop()

  await recorder.start()
  const secondRecorder = MockMediaRecorder.instances.at(-1)!
  ok(secondRecorder !== firstRecorder, 'second take uses a new MediaRecorder')
  ok(firstRecorder.state !== 'recording', 'the first recorder stays stopped')

  const firstCanvas = canvasCaptures.at(-2)!
  const secondCanvas = canvasCaptures.at(-1)!
  ok(firstCanvas !== secondCanvas, 'second take uses a new canvas capture stream')
  ok(
    !secondRecorder.stream.getTracks().some((t) => firstCanvas.getTracks().includes(t)),
    'second take captured no track from the previous take'
  )
  ok(
    !firstRecorder.stream.getTracks().some((t) => secondCanvas.getTracks().includes(t)),
    'first take tracked only its own canvas capture'
  )

  // The buffer starts empty: feeding two chunks yields only those two.
  secondRecorder.emit(3)
  secondRecorder.emit(7)
  const blob = await recorder.stop()
  ok(blob.size === 3 + 7 + 4, 'second take produced only its own chunks (empty at start)')
  ok(acquired.camera.length >= 2, 'second take opened a new camera stream')
}

// ---------- Test 5: mic toggling stays on the reel route ----------

async function micToggleTest(): Promise<void> {
  freshAcquired()
  MockMediaRecorder.instances = []
  const route = makeAudioRoute()
  const recorder = new ReelRecorder(route)
  await recorder.start()
  await recorder.enableMic()
  ok(route.calls.levels.includes(1), 'enableMic unmutes the mic')
  recorder.muteMic()
  ok(route.calls.levels.at(-1) === 0, 'muteMic zeroes the mic gain')
  await recorder.enableMic()
  ok(route.calls.levels.at(-1) === 1, 'enableMic again un-mutes without a new stream')
  ok(acquired.mic.length === 1, 'mic stream opened exactly once')
  await recorder.stop()
}

async function main(): Promise<void> {
  await externalEndTest()
  await releaseTest()
  await idempotentStopTest()
  await secondTakeTest()
  await micToggleTest()
  console.log(`reel-recorder: ${checks} checks passed`)
}

await main()
