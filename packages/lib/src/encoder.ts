/**
 * Camera frames -> H.264 Annex-B access units using WebCodecs.
 *
 * Frames come from MediaStreamTrackProcessor where available (Chromium), and
 * otherwise are grabbed from a <video> element with requestVideoFrameCallback
 * (Safari, Firefox). All frames are re-stamped on the shared stream clock
 * so the muxer can align video, audio and KLV.
 */

import { StreamClock } from './clock';
import { FramePacer } from './pacer';

export interface EncoderOptions {
  bitrate?: number;
  fps?: number;
  keyframeIntervalMs?: number;
  /**
   * Skip frames while more than this many milliseconds of video (at the
   * configured bitrate) are waiting to be sent, so latency stays bounded on a
   * slow uplink instead of growing. Default 500.
   */
  maxQueueMs?: number;
  /** Re-encode the last frame when fewer than this many arrive per second (screen captures). */
  minFps?: number;
  /** Largest encoded size; bigger frames are scaled down, keeping the aspect ratio. */
  maxSize?: { width: number; height: number };
  /** Passed to the encoder as VideoEncoderConfig.contentHint where supported. */
  contentHint?: string;
}

/** `width` x `height` scaled down (never up) to fit in `max`, keeping the aspect ratio. */
export function fitSize(width: number, height: number, max?: { width: number; height: number }): { width: number; height: number } {
  if (!max || (width <= max.width && height <= max.height)) return { width, height };
  const scale = Math.min(max.width / width, max.height / height);
  return { width: Math.max(2, Math.round(width * scale)), height: Math.max(2, Math.round(height * scale)) };
}

export interface EncodedFrame {
  data: Uint8Array;
  timestampUs: number;
  keyframe: boolean;
}

/**
 * H.264 profiles in order of preference: High and Main compress roughly 10-15%
 * better than Constrained Baseline at the same quality.
 */
const PROFILES = [
  { name: 'High', id: '6400' },
  { name: 'Main', id: '4D40' },
  { name: 'Constrained Baseline', id: '42E0' },
];

/** Level 3.1 covers up to 1280x720 at 30 fps; larger frames need level 4.0 (hex 1F / 28). */
function codecString(profileId: string, width: number, height: number): string {
  return `avc1.${profileId}${width * height > 1280 * 720 ? '28' : '1F'}`;
}

/** Never let the send queue limit drop below a typical keyframe. */
const MIN_QUEUE_BYTES = 64_000;

export function isEncodingSupported(): boolean {
  return typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined';
}

export class FrameEncoder {
  dropped = 0;
  encoded = 0;
  /** H.264 profile in use, e.g. "High". */
  profile?: string;
  /** Called whenever the encoded frame size is (re)configured. */
  onFrameSize?: (width: number, height: number) => void;

  private encoder?: VideoEncoder;
  private config?: VideoEncoderConfig;
  private lastKeyframeUs = -Infinity;
  private forceKeyframe = true;
  private running = false;
  private busy = false;
  private needsReconfigure = false;
  private baselineOnly = false;
  private lastOutputUs = -Infinity;
  private readonly pacer: FramePacer;
  private stopSource?: () => void;
  private video?: HTMLVideoElement;
  /** The last frame from the source, kept for minFps repeats. */
  private lastFrame?: VideoFrame;
  /** When the source last delivered a frame (ms, performance.now()). */
  private lastSourceFrameAt = 0;
  private repeatTimer?: ReturnType<typeof setInterval>;
  /** Canvas that frames larger than maxSize are drawn into at the encoded size. */
  private scaler?: { canvas: OffscreenCanvas; ctx: OffscreenCanvasRenderingContext2D };

  constructor(
    private track: MediaStreamTrack,
    private readonly options: EncoderOptions,
    private readonly onFrame: (frame: EncodedFrame) => void,
    private readonly onError: (err: Error) => void,
    /** Bytes waiting to be sent; used for backpressure. */
    private readonly queuedBytes: () => number = () => 0,
    /** Shared stream clock that frames are stamped on. */
    private readonly clock: StreamClock = new StreamClock(),
  ) {
    this.pacer = new FramePacer(this.fps);
  }

  /** Current time on the shared stream clock, in microseconds. */
  nowUs(): number {
    return this.clock.nowUs();
  }

  async start(video?: HTMLVideoElement): Promise<void> {
    if (!isEncodingSupported()) throw new Error('WebCodecs VideoEncoder is not supported in this browser');
    this.running = true;
    this.video = video;
    this.stopSource = hasTrackProcessor() ? this.readTrack() : this.readVideoElement(video);
    const minFps = this.options.minFps;
    if (minFps && minFps > 0) {
      const periodMs = 1000 / minFps;
      this.repeatTimer = setInterval(() => {
        if (!this.running || this.busy || !this.lastFrame) return;
        if (performance.now() - this.lastSourceFrameAt < periodMs) return;
        void this.handleFrame(this.lastFrame, true);
      }, Math.max(50, periodMs / 2));
    }
  }

  private releaseLastFrame() {
    this.lastFrame?.close();
    this.lastFrame = undefined;
  }

  /**
   * Stop reading the current track and wait until frames already taken from it
   * are encoded. Call before stopping the track: frames of a stopped camera
   * track can be invalidated, which fails the encoder.
   */
  async detach(): Promise<void> {
    this.stopSource?.();
    this.stopSource = undefined;
    for (let i = 0; i < 100 && this.busy; i++) await new Promise((r) => setTimeout(r, 5));
    if (this.encoder?.state === 'configured') await this.encoder.flush().catch(() => {});
  }

  /**
   * Encode frames from another track (e.g. after switching camera) without
   * restarting the stream. The next frame is a keyframe, and the encoder is
   * reconfigured if the new camera's frame size differs.
   */
  setTrack(track: MediaStreamTrack): void {
    this.stopSource?.();
    this.releaseLastFrame();
    this.track = track;
    this.forceKeyframe = true;
    if (this.running) this.stopSource = hasTrackProcessor() ? this.readTrack() : this.readVideoElement(this.video);
  }

  requestKeyframe(): void {
    this.forceKeyframe = true;
  }

  /** IDR interval in milliseconds; applies from the next frame. */
  setKeyframeInterval(ms: number): void {
    this.options.keyframeIntervalMs = ms;
  }

  /** Target bitrate in bits/s; undefined selects one based on resolution. Applies from the next frame. */
  setBitrate(bitrate: number | undefined): void {
    this.options.bitrate = bitrate;
    this.needsReconfigure = true;
  }

  /** Maximum encoded frame rate. Frames arriving faster than this are skipped. */
  setFrameRate(fps: number): void {
    this.options.fps = fps;
    this.pacer.fps = fps;
    this.needsReconfigure = true;
  }

  /** Bitrate the encoder is currently configured with. */
  get bitrate(): number | undefined {
    return this.config?.bitrate;
  }

  /** Codec string in use, e.g. "avc1.64001F". */
  get codec(): string | undefined {
    return this.config?.codec;
  }

  get fps(): number {
    return this.options.fps ?? 30;
  }

  async stop(): Promise<void> {
    this.running = false;
    clearInterval(this.repeatTimer);
    this.stopSource?.();
    this.releaseLastFrame();
    if (this.encoder && this.encoder.state !== 'closed') {
      try {
        await this.encoder.flush();
      } catch {
        // Flushing a failed encoder rejects; nothing left to emit.
      }
      // A second stop() may have closed it while this one was flushing.
      if ((this.encoder.state as CodecState) !== 'closed') this.encoder.close();
    }
  }

  /** `repeat`: re-encoding the last frame (minFps) rather than a new one from the source. */
  private async handleFrame(source: VideoFrame | HTMLVideoElement, repeat = false) {
    if (!repeat) this.lastSourceFrameAt = performance.now();
    // Skip frames that arrive while a previous one is still (re)configuring the encoder.
    if (this.busy) {
      this.dropped++;
      return;
    }
    const timestamp = this.nowUs();
    // Enforce the target frame rate when the camera delivers frames faster.
    if (!this.pacer.accept(timestamp)) return;
    this.busy = true;
    let frame: VideoFrame | undefined;
    try {
      frame = new VideoFrame(source, { timestamp });
      if (this.options.minFps && !repeat) {
        this.releaseLastFrame();
        this.lastFrame = frame.clone();
      }
      const size = fitSize(frame.displayWidth, frame.displayHeight, this.options.maxSize);
      await this.ensureEncoder(size.width, size.height);
      const encoder = this.encoder!;
      const maxQueued = Math.max(MIN_QUEUE_BYTES, ((this.config?.bitrate ?? 0) / 8) * ((this.options.maxQueueMs ?? 500) / 1000));
      if (encoder.encodeQueueSize > 2 || this.queuedBytes() > maxQueued) {
        this.dropped++;
        return;
      }
      const interval = (this.options.keyframeIntervalMs ?? 1000) * 1000;
      const keyFrame = this.forceKeyframe || timestamp - this.lastKeyframeUs >= interval;
      if (keyFrame) {
        this.forceKeyframe = false;
        this.lastKeyframeUs = timestamp;
      }
      const input = this.scaleToConfig(frame, timestamp);
      try {
        encoder.encode(input, { keyFrame });
      } finally {
        if (input !== frame) input.close();
      }
    } catch (err) {
      this.onError(err as Error);
    } finally {
      frame?.close();
      this.busy = false;
    }
  }

  /**
   * The frame at the configured size. Frames bigger than maxSize are scaled down here rather than
   * left to the encoder: not every WebCodecs implementation scales frames that don't match its
   * configuration. A 1-pixel difference (trimming to even dimensions) is left to the encoder, as before.
   */
  private scaleToConfig(frame: VideoFrame, timestamp: number): VideoFrame {
    const config = this.config!;
    const { width, height } = config;
    if (frame.displayWidth - width <= 1 && frame.displayHeight - height <= 1) return frame;
    if (typeof OffscreenCanvas === 'undefined') return frame;
    if (!this.scaler || this.scaler.canvas.width !== width || this.scaler.canvas.height !== height) {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d');
      if (!ctx) return frame;
      this.scaler = { canvas, ctx };
    }
    this.scaler.ctx.drawImage(frame, 0, 0, width, height);
    return new VideoFrame(this.scaler.canvas, { timestamp });
  }

  /** (Re)configure when the frame size changes, e.g. when the phone rotates. */
  private async ensureEncoder(width: number, height: number) {
    // H.264 needs even dimensions; the encoder scales if they differ from the frame.
    width -= width % 2;
    height -= height % 2;
    if (this.config && this.config.width === width && this.config.height === height && !this.needsReconfigure) return;
    this.needsReconfigure = false;

    const base = {
      width,
      height,
      bitrate: this.options.bitrate ?? defaultBitrate(width, height),
      framerate: this.fps,
      latencyMode: 'realtime' as const,
      avc: { format: 'annexb' as const },
      ...(this.options.contentHint ? { contentHint: this.options.contentHint } : {}),
    };
    let config: VideoEncoderConfig | undefined;
    const profiles = this.baselineOnly ? PROFILES.slice(-1) : PROFILES;
    for (const profile of profiles) {
      const candidate = { ...base, codec: codecString(profile.id, width, height) };
      const { supported } = await VideoEncoder.isConfigSupported(candidate).catch(() => ({ supported: false }));
      if (supported) {
        config = candidate;
        this.profile = profile.name;
        break;
      }
    }
    if (!config) throw new Error(`No supported H.264 encoder configuration for ${width}x${height}`);

    if (!this.encoder || this.encoder.state === 'closed') {
      this.encoder = new VideoEncoder({
        output: (chunk) => {
          // The muxer writes PTS only, which assumes no B-frames. Realtime mode
          // should not produce them; if an encoder reorders frames anyway, fall
          // back to Constrained Baseline, which cannot.
          if (chunk.timestamp < this.lastOutputUs && !this.baselineOnly) {
            this.baselineOnly = true;
            this.needsReconfigure = true;
          }
          this.lastOutputUs = chunk.timestamp;
          const data = new Uint8Array(chunk.byteLength);
          chunk.copyTo(data);
          this.encoded++;
          this.onFrame({ data, timestampUs: chunk.timestamp, keyframe: chunk.type === 'key' });
        },
        error: (e) => this.onError(e instanceof Error ? e : new Error(String(e))),
      });
    }
    this.encoder.configure(config);
    this.config = config;
    this.forceKeyframe = true;
    this.onFrameSize?.(width, height);
  }

  private readTrack(): () => void {
    const Processor = (globalThis as unknown as { MediaStreamTrackProcessor: new (o: { track: MediaStreamTrack }) => { readable: ReadableStream<VideoFrame> } })
      .MediaStreamTrackProcessor;
    const reader = new Processor({ track: this.track }).readable.getReader();
    let active = true;
    (async () => {
      while (this.running && active) {
        const { value, done } = await reader.read();
        if (done) break;
        await this.handleFrame(value);
        value.close();
      }
    })().catch((err) => this.running && active && this.onError(err));
    return () => {
      active = false;
      void reader.cancel().catch(() => {});
    };
  }

  private readVideoElement(video?: HTMLVideoElement): () => void {
    const el = video ?? document.createElement('video');
    if (!video) {
      el.muted = true;
      el.playsInline = true;
      el.srcObject = new MediaStream([this.track]);
      void el.play();
    }
    let handle = 0;
    let active = true;
    const tick = () => {
      if (!this.running || !active) return;
      // handleFrame drops frames beyond the target rate (rAF may fire at 60+ Hz).
      if (el.readyState >= 2) void this.handleFrame(el);
      handle = 'requestVideoFrameCallback' in el ? el.requestVideoFrameCallback(tick) : requestAnimationFrame(tick);
    };
    tick();
    return () => {
      active = false;
      if ('cancelVideoFrameCallback' in el) el.cancelVideoFrameCallback(handle);
      else cancelAnimationFrame(handle);
      if (!video) el.srcObject = null;
    };
  }
}

function hasTrackProcessor(): boolean {
  return typeof (globalThis as { MediaStreamTrackProcessor?: unknown }).MediaStreamTrackProcessor === 'function';
}

/** Roughly 0.1 bits per pixel at 30 fps, clamped to sensible mobile-uplink bounds. */
function defaultBitrate(width: number, height: number): number {
  return Math.min(6_000_000, Math.max(500_000, Math.round(width * height * 30 * 0.1)));
}
