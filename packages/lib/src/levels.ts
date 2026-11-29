/**
 * Audio level metering for "who is speaking" indicators: the RMS of each block of samples,
 * smoothed so the level rises quickly and falls back over a few hundred milliseconds.
 */

/** Root mean square of planar samples (all channels), 0 for silence, ~0.707 for a full-scale sine. */
export function rms(planes: ArrayLike<number>[]): number {
  let sum = 0;
  let count = 0;
  for (const plane of planes) {
    for (let i = 0; i < plane.length; i++) sum += plane[i] * plane[i];
    count += plane.length;
  }
  return count ? Math.sqrt(sum / count) : 0;
}

/** Smoothed level: jumps up to louder blocks, decays (half-life `halfLifeMs`) when quieter or silent. */
export class LevelMeter {
  private value = 0;
  private at = 0;

  constructor(
    private readonly halfLifeMs = 150,
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** Record a block's RMS. */
  push(level: number): void {
    const decayed = this.level;
    this.value = Math.max(level, decayed);
    this.at = this.now();
  }

  /** Current level 0..1, decayed for the time since the last block (so it falls to 0 when audio stops). */
  get level(): number {
    if (!this.value) return 0;
    const elapsed = this.now() - this.at;
    const level = this.value * Math.pow(0.5, elapsed / this.halfLifeMs);
    return level < 0.001 ? 0 : Math.min(1, level);
  }

  reset(): void {
    this.value = 0;
  }
}
