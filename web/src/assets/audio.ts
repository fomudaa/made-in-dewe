import type { AssetProvider } from "./provider";

/**
 * Lightweight Web Audio SFX player wired to the active `AssetProvider`.
 * Gracefully handles browser autoplay restrictions and logs missing audio files once.
 */
export class SoundManager {
  private ctx: AudioContext | null = null;
  private readonly buffers = new Map<string, AudioBuffer>();
  private readonly pending = new Map<string, Promise<AudioBuffer | null>>();
  private readonly missing = new Set<string>();
  private muted = false;
  private volume = 0.45;
  private recordDest: MediaStreamAudioDestinationNode | null = null;

  constructor(private readonly provider: AssetProvider) {
    try {
      this.muted = localStorage.getItem("gs_muted") === "1";
      const savedVol = Number.parseFloat(localStorage.getItem("gs_volume") ?? "");
      if (Number.isFinite(savedVol) && savedVol >= 0 && savedVol <= 1) {
        this.volume = savedVol;
      }
    } catch {
      this.muted = false;
    }
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public getVolume(): number {
    return this.volume;
  }

  public setVolume(vol: number): void {
    this.volume = Math.max(0, Math.min(1, vol));
    try {
      localStorage.setItem("gs_volume", String(this.volume));
    } catch {
      // ignore storage errors
    }
  }

  public getCaptureStream(): MediaStream | null {
    this.unlock();
    if (!this.ctx || typeof this.ctx.createMediaStreamDestination !== "function") return null;
    if (!this.recordDest) {
      this.recordDest = this.ctx.createMediaStreamDestination();
    }
    return this.recordDest.stream;
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    try {
      localStorage.setItem("gs_muted", muted ? "1" : "0");
    } catch {
      // ignore storage errors in private browsing
    }
  }

  public toggleMute(): boolean {
    this.setMuted(!this.muted);
    return this.muted;
  }

  /** Unlocks the Web Audio context from a direct user gesture (required on mobile Safari/Chrome). */
  public unlock(): void {
    if (!this.ctx && typeof AudioContext !== "undefined") {
      this.ctx = new AudioContext();
    }
    if (this.ctx && this.ctx.state === "suspended") {
      void this.ctx.resume().catch(() => {});
    }
  }

  public play(logicalPath: string, delayMs = 0, gainScale = 1): void {
    if (this.muted || !logicalPath) return;
    if (!this.ctx || this.ctx.state !== "running") return;
    if (this.missing.has(logicalPath)) return;

    const trigger = (buf: AudioBuffer | null) => {
      if (!buf || !this.ctx || this.muted) return;
      try {
        const src = this.ctx.createBufferSource();
        const gain = this.ctx.createGain();
        src.buffer = buf;
        gain.gain.value = Math.max(0, Math.min(1, this.volume * gainScale));
        src.connect(gain);
        gain.connect(this.ctx.destination);
        if (this.recordDest) {
          gain.connect(this.recordDest);
        }
        src.start(this.ctx.currentTime + Math.max(0, delayMs) / 1000);
      } catch {
        // ignore transient audio scheduling errors
      }
    };

    const cached = this.buffers.get(logicalPath);
    if (cached) {
      trigger(cached);
      return;
    }

    void this.load(logicalPath).then(trigger);
  }

  private async load(logicalPath: string): Promise<AudioBuffer | null> {
    if (!this.ctx) return null;
    const inflight = this.pending.get(logicalPath);
    if (inflight) return inflight;

    const url = this.provider.getAudioUrl(logicalPath);
    const task = (async (): Promise<AudioBuffer | null> => {
      try {
        const res = await fetch(url, { cache: "force-cache" });
        if (!res.ok) {
          this.missing.add(logicalPath);
          console.warn(`[SoundManager] missing audio "${logicalPath}" (http ${res.status})`);
          return null;
        }
        const ab = await res.arrayBuffer();
        const decoded = await this.ctx!.decodeAudioData(ab);
        this.buffers.set(logicalPath, decoded);
        return decoded;
      } catch (err) {
        this.missing.add(logicalPath);
        console.warn(`[SoundManager] failed to decode audio "${logicalPath}"`, err);
        return null;
      } finally {
        this.pending.delete(logicalPath);
      }
    })();

    this.pending.set(logicalPath, task);
    return task;
  }
}
