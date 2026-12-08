/**
 * Built-in browser gameplay recorder (WebM via MediaRecorder) & PNG screenshot utility.
 * Clean TypeScript adaptation of gt-localhost's MagnoliaRecorder stability model:
 * single active session, 1 s chunk flush, crash-safe save on error/stop.
 */

export interface RecorderStatus {
  recording: boolean;
  elapsedSec: number;
  withAudio: boolean;
  mimeType: string;
}

const MIME_CANDIDATES = [
  "video/webm;codecs=vp9,opus",
  "video/webm;codecs=vp8,opus",
  "video/webm;codecs=vp9",
  "video/webm;codecs=vp8",
  "video/webm",
];

function pickMimeType(): string {
  if (typeof MediaRecorder === "undefined") return "";
  for (const mime of MIME_CANDIDATES) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch {
      // continue
    }
  }
  return "";
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 1500);
}

function timestampSlug(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export class GameplayRecorder {
  private recorder: MediaRecorder | null = null;
  private stream: MediaStream | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private withAudio = false;
  private mimeType = "video/webm";
  private timer: number | null = null;
  private saved = false;
  private worldLabel = "world";

  constructor(private readonly onChange: (status: RecorderStatus) => void) {}

  public isSupported(): boolean {
    return typeof MediaRecorder !== "undefined" && typeof HTMLCanvasElement.prototype.captureStream === "function";
  }

  public isRecording(): boolean {
    return this.recorder !== null;
  }

  public getStatus(): RecorderStatus {
    return {
      recording: this.recorder !== null,
      elapsedSec: this.recorder ? Math.floor((Date.now() - this.startedAt) / 1000) : 0,
      withAudio: this.withAudio,
      mimeType: this.mimeType,
    };
  }

  public start(canvas: HTMLCanvasElement, worldName: string, audioStream?: MediaStream | null): boolean {
    if (this.recorder || !this.isSupported()) return false;
    try {
      const videoStream = canvas.captureStream(30);
      const tracks: MediaStreamTrack[] = [...videoStream.getVideoTracks()];
      this.withAudio = false;
      if (audioStream) {
        const audioTracks = audioStream.getAudioTracks();
        if (audioTracks.length > 0) {
          tracks.push(audioTracks[0]!);
          this.withAudio = true;
        }
      }
      const combined = new MediaStream(tracks);
      const mime = pickMimeType();
      const opts: MediaRecorderOptions = {
        videoBitsPerSecond: 2_000_000,
        audioBitsPerSecond: 128_000,
      };
      if (mime) opts.mimeType = mime;

      const rec = new MediaRecorder(combined, opts);
      this.recorder = rec;
      this.stream = combined;
      this.chunks = [];
      this.saved = false;
      this.startedAt = Date.now();
      this.mimeType = mime || rec.mimeType || "video/webm";
      this.worldLabel = (worldName || "growserver").replace(/[^A-Za-z0-9_-]/g, "_").toLowerCase();

      rec.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) this.chunks.push(ev.data);
      };
      rec.onerror = () => {
        this.finalize();
      };
      rec.onstop = () => {
        this.finalize();
      };

      rec.start(1000);
      this.timer = window.setInterval(() => this.onChange(this.getStatus()), 500);
      this.onChange(this.getStatus());
      return true;
    } catch {
      this.cleanup();
      return false;
    }
  }

  public stop(): void {
    if (!this.recorder) return;
    try {
      if (this.recorder.state !== "inactive") {
        this.recorder.stop();
        return;
      }
    } catch {
      // fall through to finalize
    }
    this.finalize();
  }

  private finalize(): void {
    if (!this.saved && this.chunks.length > 0) {
      this.saved = true;
      const blob = new Blob(this.chunks, { type: this.mimeType || "video/webm" });
      triggerDownload(blob, `growserver-${this.worldLabel}-${timestampSlug()}.webm`);
    }
    this.cleanup();
  }

  private cleanup(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.stream) {
      for (const track of this.stream.getVideoTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
    }
    this.recorder = null;
    this.stream = null;
    this.chunks = [];
    this.startedAt = 0;
    this.withAudio = false;
    this.onChange(this.getStatus());
  }
}

export function captureCanvasScreenshot(canvas: HTMLCanvasElement, worldName: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const slug = (worldName || "growserver").replace(/[^A-Za-z0-9_-]/g, "_").toLowerCase();
      canvas.toBlob(
        (blob) => {
          if (!blob) {
            resolve(false);
            return;
          }
          triggerDownload(blob, `growserver-${slug}-${timestampSlug()}.png`);
          resolve(true);
        },
        "image/png",
      );
    } catch {
      resolve(false);
    }
  });
}

export function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}
