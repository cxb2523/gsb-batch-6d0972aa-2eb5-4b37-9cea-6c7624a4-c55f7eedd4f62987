/**
 * @fileoverview Tests for the lifecycle of volume transitions.
 *
 * These tests exercise the requirement that a channel's volume transition
 * strictly follows its current playback item:
 * - only one transition may be active per channel at a time;
 * - ending/stopping/clearing a track cancels its transition and restores ducked channels;
 * - looping replays must not stack another transition;
 * - destroying a channel cancels its transition and leaves no residual timer.
 */

import {
  cancelVolumeTransition,
  clearVolumeDucking,
  getChannelVolume,
  setGlobalVolume,
  setVolumeDucking,
  transitionVolume
} from '../src/volume';
import { audioChannels } from '../src/info';
import {
  destroyChannel,
  queueAudio,
  stopAllAudioInChannel,
  stopCurrentAudioInChannel
} from '../src/core';
import { ExtendedAudioQueueChannel, VolumeConfig } from '../src/types';
import {
  createMockAudio,
  expectVolumeToBeCloseTo,
  toHTMLAudioElement,
  toMockAudioElement
} from './setup';

// --- Controllable requestAnimationFrame -------------------------------------
// The transition scheduler prefers requestAnimationFrame when it is defined.
// Replacing it with an idle scheduler lets each test decide exactly when a
// transition tick happens, without depending on wall-clock timing.

let pendingFrames: Map<number, FrameRequestCallback>;
let cancelledFrameIds: number[];
let nextFrameId: number;

const originalRequestAnimationFrame: typeof requestAnimationFrame | undefined =
  global.requestAnimationFrame;
const originalCancelAnimationFrame: typeof cancelAnimationFrame | undefined =
  global.cancelAnimationFrame;

const installFrameScheduler = (): void => {
  pendingFrames = new Map<number, FrameRequestCallback>();
  cancelledFrameIds = [];
  nextFrameId = 1;

  (global as unknown as Record<string, unknown>).requestAnimationFrame = jest.fn(
    (callback: FrameRequestCallback): number => {
      const id: number = nextFrameId++;
      pendingFrames.set(id, callback);
      return id;
    }
  );

  (global as unknown as Record<string, unknown>).cancelAnimationFrame = jest.fn(
    (id: number): void => {
      cancelledFrameIds.push(id);
      pendingFrames.delete(id);
    }
  );
};

const restoreFrameScheduler = (): void => {
  if (originalRequestAnimationFrame) {
    (global as unknown as Record<string, unknown>).requestAnimationFrame =
      originalRequestAnimationFrame;
  } else {
    delete (global as unknown as Record<string, unknown>).requestAnimationFrame;
  }
  if (originalCancelAnimationFrame) {
    (global as unknown as Record<string, unknown>).cancelAnimationFrame =
      originalCancelAnimationFrame;
  } else {
    delete (global as unknown as Record<string, unknown>).cancelAnimationFrame;
  }
};

const flushMicrotasks = async (times: number = 24): Promise<void> => {
  for (let i = 0; i < times; i++) {
    await Promise.resolve();
  }
};

// The global setTimeout is patched by the test setup: delays <= 5ms run
// synchronously and other (non-16ms) delays use the original timer. Waiting
// longer than a very short transition duration therefore needs a real delay.
const waitRealTime = async (milliseconds: number = 25): Promise<void> => {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, milliseconds);
  });
};

/**
 * Runs every frame currently registered in the fake scheduler and flushes
 * the microtasks produced by the async transition ticks.
 */
const runPendingFrames = async (): Promise<void> => {
  let guard = 0;
  while (pendingFrames.size > 0 && guard < 100) {
    guard++;

    const callbacks: FrameRequestCallback[] = Array.from(pendingFrames.values());
    pendingFrames.clear();
    const timestamp: number = performance.now();
    callbacks.forEach((callback: FrameRequestCallback) => callback(timestamp));

    await flushMicrotasks();
  }
};

/**
 * Lets a very short (<= 10ms) transition finish by waiting past its duration
 * and then delivering all scheduled frames.
 */
const completeShortTransition = async (): Promise<void> => {
  await waitRealTime(25);
  await runPendingFrames();
};

const createChannel = (
  audioElements: HTMLAudioElement[],
  volume: number = 1.0
): ExtendedAudioQueueChannel => ({
  audioCompleteCallbacks: new Set(),
  audioErrorCallbacks: new Set(),
  audioPauseCallbacks: new Set(),
  audioResumeCallbacks: new Set(),
  audioStartCallbacks: new Set(),
  isPaused: false,
  progressCallbacks: new Map(),
  queue: audioElements,
  queueChangeCallbacks: new Set(),
  volume
});

const duckingConfig = (overrides: Partial<VolumeConfig> = {}): VolumeConfig => ({
  duckingVolume: 0.2,
  priorityChannel: 1,
  priorityVolume: 1.0,
  ...overrides
});

beforeEach(async () => {
  jest.clearAllMocks();
  audioChannels.length = 0;
  clearVolumeDucking();
  await setGlobalVolume(1.0);
  installFrameScheduler();
});

afterEach(() => {
  restoreFrameScheduler();
});

describe('Volume transition lifecycle', () => {
  describe('normal track switching', () => {
    it('should restore ducked channel volumes when the priority track ends', async () => {
      setVolumeDucking(
        duckingConfig({
          duckTransitionDuration: 0,
          priorityChannel: 1,
          restoreTransitionDuration: 0
        })
      );

      await queueAudio('background.mp3', 0, { loop: true });
      const backgroundAudio = toMockAudioElement(audioChannels[0].queue[0]);

      await queueAudio('announcement-1.mp3', 1);
      await queueAudio('announcement-2.mp3', 1);

      // Priority audio started: the background channel must be ducked.
      expectVolumeToBeCloseTo(backgroundAudio.volume, 0.2);
      expect(audioChannels[0].volume).toBe(1.0);

      // First priority track ends while another track is still queued.
      const firstAudio = toMockAudioElement(audioChannels[1].queue[0]);
      firstAudio.dispatchEvent(new Event('ended'));
      await flushMicrotasks();

      expect(audioChannels[1].queue).toHaveLength(1);
      expect(audioChannels[1].queue[0].src).toBe('announcement-2.mp3');
      // Priority channel still has audio, so the background stays ducked.
      expectVolumeToBeCloseTo(backgroundAudio.volume, 0.2);

      // Last priority track ends: the ducked background channel is restored.
      const lastAudio = toMockAudioElement(audioChannels[1].queue[0]);
      lastAudio.dispatchEvent(new Event('ended'));
      await flushMicrotasks();

      expect(audioChannels[1].queue).toHaveLength(0);
      expectVolumeToBeCloseTo(backgroundAudio.volume, 1.0, 0.05);
      expect(audioChannels[0].volume).toBe(1.0);
    });

    it('should keep only one transition when tracks are switched rapidly', async () => {
      // Two successive volume transitions on the same channel behave like the
      // duck/restore transitions that follow rapid track switches.
      await queueAudio('track-1.mp3', 0);
      const audio = toMockAudioElement(audioChannels[0].queue[0]);
      audio.volume = 1.0;
      audioChannels[0].volume = 1.0;

      const firstTransition = transitionVolume(0, 0.5, 10);
      await flushMicrotasks();
      const firstTimerId: number = Array.from(pendingFrames.keys())[0];

      const secondTransition = transitionVolume(0, 0.2, 10);
      await flushMicrotasks();

      // The first transition's timer was cancelled and only the second one remains.
      expect(cancelledFrameIds).toContain(firstTimerId);
      expect(pendingFrames.size).toBe(1);

      await completeShortTransition();
      await Promise.all([firstTransition, secondTransition]);

      // Only the last transition is applied.
      expect(audioChannels[0].volume).toBeCloseTo(0.2, 5);
      expect(audio.volume).toBeCloseTo(0.2, 5);
      expect(pendingFrames.size).toBe(0);
    });

    it('should cancel a stale track transition when switching to the next track', async () => {
      const firstAudio = createMockAudio('first-track.mp3');
      const secondAudio = createMockAudio('second-track.mp3');
      firstAudio.volume = 1.0;
      secondAudio.volume = 1.0;

      audioChannels[0] = createChannel(
        [toHTMLAudioElement(firstAudio), toHTMLAudioElement(secondAudio)],
        1.0
      );

      const staleTransition = transitionVolume(0, 0.2, 10);
      await flushMicrotasks();
      expect(pendingFrames.size).toBe(1);

      // Switching tracks stops the current item and starts the next one.
      await stopCurrentAudioInChannel(0);
      await flushMicrotasks();

      expect(cancelledFrameIds.length).toBeGreaterThan(0);
      expect(pendingFrames.size).toBe(0);
      await staleTransition;

      // The stale transition must not have modified the new current track.
      expect(audioChannels[0].queue).toHaveLength(1);
      expect(audioChannels[0].queue[0]).toBe(secondAudio);
      expectVolumeToBeCloseTo(secondAudio.volume, 1.0, 0.05);
    });

    it('should ignore a late ended event from a track that already left the queue', async () => {
      await queueAudio('first.mp3', 0);
      await queueAudio('second.mp3', 0);

      const removedAudio = toMockAudioElement(audioChannels[0].queue[0]);
      expect(audioChannels[0].queue).toHaveLength(2);

      await stopCurrentAudioInChannel(0);
      await flushMicrotasks();

      expect(audioChannels[0].queue).toHaveLength(1);
      expect(audioChannels[0].queue[0].src).toBe('second.mp3');

      // A late "ended" event for the dequeued track must not shift the queue again.
      removedAudio.dispatchEvent(new Event('ended'));
      await flushMicrotasks();

      expect(audioChannels[0].queue).toHaveLength(1);
      expect(audioChannels[0].queue[0].src).toBe('second.mp3');
    });
  });

  describe('stopping channels', () => {
    it('should restore ducked channels when stopAllAudioInChannel clears priority', async () => {
      setVolumeDucking(
        duckingConfig({
          duckTransitionDuration: 0,
          priorityChannel: 1,
          restoreTransitionDuration: 0
        })
      );

      await queueAudio('background.mp3', 0, { loop: true });
      const backgroundAudio = toMockAudioElement(audioChannels[0].queue[0]);

      await queueAudio('announcement.mp3', 1);
      expectVolumeToBeCloseTo(backgroundAudio.volume, 0.2);

      await stopAllAudioInChannel(1);

      expect(audioChannels[1].queue).toHaveLength(0);
      expectVolumeToBeCloseTo(backgroundAudio.volume, 1.0, 0.05);
    });

    it('should restore ducked channels when stopCurrentAudioInChannel stops priority', async () => {
      setVolumeDucking(
        duckingConfig({
          duckTransitionDuration: 0,
          priorityChannel: 1,
          restoreTransitionDuration: 0
        })
      );

      await queueAudio('background.mp3', 0, { loop: true });
      const backgroundAudio = toMockAudioElement(audioChannels[0].queue[0]);

      await queueAudio('announcement.mp3', 1);
      expectVolumeToBeCloseTo(backgroundAudio.volume, 0.2);

      await stopCurrentAudioInChannel(1);

      expect(audioChannels[1].queue).toHaveLength(0);
      expectVolumeToBeCloseTo(backgroundAudio.volume, 1.0, 0.05);
    });

    it('should cancel the transition and timer when the channel is stopped', async () => {
      const audio = createMockAudio('stopped.mp3');
      audio.volume = 1.0;
      audioChannels[1] = createChannel([toHTMLAudioElement(audio)], 1.0);

      const transition = transitionVolume(1, 0.4, 10);
      await flushMicrotasks();
      expect(pendingFrames.size).toBe(1);
      const timerId: number = Array.from(pendingFrames.keys())[0];

      await stopAllAudioInChannel(1);

      expect(cancelledFrameIds).toContain(timerId);
      expect(pendingFrames.size).toBe(0);
      await transition;
      // Cancellation freezes the volume where it was: it never reaches the 0.4 target.
      expect(audio.volume).toBeGreaterThan(0.9);
    });
  });

  describe('looping replay', () => {
    it('should not stack another transition when a looping track replays', async () => {
      setVolumeDucking(
        duckingConfig({
          duckTransitionDuration: 10,
          priorityChannel: 0,
          restoreTransitionDuration: 10
        })
      );

      await queueAudio('background.mp3', 1);
      const backgroundAudio = toMockAudioElement(audioChannels[1].queue[0]);

      // Starting the priority loop track begins a duck transition; finish it.
      const queuePromise = queueAudio('loop.mp3', 0, { loop: true });
      await completeShortTransition();
      await queuePromise;
      await flushMicrotasks();

      expect(pendingFrames.size).toBe(0);
      expectVolumeToBeCloseTo(backgroundAudio.volume, 0.2);

      const loopAudio = toMockAudioElement(audioChannels[0].queue[0]);
      loopAudio.dispatchEvent(new Event('ended'));
      await flushMicrotasks();

      // The loop stays queued and replays, but no new transition was scheduled.
      expect(audioChannels[0].queue).toHaveLength(1);
      expect(audioChannels[0].queue[0].src).toBe('loop.mp3');
      expect(pendingFrames.size).toBe(0);
      expectVolumeToBeCloseTo(backgroundAudio.volume, 0.2);
    });
  });

  describe('destroying channels', () => {
    it('should cancel transition and leave no timer when a channel is destroyed', async () => {
      const audio = createMockAudio('destroyed.mp3');
      audio.volume = 1.0;
      audioChannels[0] = createChannel([toHTMLAudioElement(audio)], 1.0);

      const transition = transitionVolume(0, 0.3, 10);
      await flushMicrotasks();
      expect(pendingFrames.size).toBe(1);
      const timerId: number = Array.from(pendingFrames.keys())[0];

      await destroyChannel(0);

      expect(cancelledFrameIds).toContain(timerId);
      expect(pendingFrames.size).toBe(0);
      await transition;

      // Transition calls on a destroyed channel must resolve without throwing.
      await expect(transitionVolume(0, 0.5, 10)).resolves.toBeUndefined();
      expect(() => cancelVolumeTransition(0)).not.toThrow();
      expect(getChannelVolume(0)).toBe(1.0);
      expect(pendingFrames.size).toBe(0);
    });
  });
});
