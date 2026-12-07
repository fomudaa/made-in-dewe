import { PACKET_TYPE, TANK_PACKET_TYPE } from "../../constants";
import { Collection } from "../../utils/collection";

interface TokenBucketState {
  tokens: number;
  updatedAt: number;
}

/** Configurable per-connection limits for WebSocket binary frames. */
export interface WsGuardLimits {
  /** Maximum allowed incoming binary frame size in bytes. */
  maxFrameBytes: number;
  /** Number of consecutive/total rate-limit drops before disconnecting the peer. */
  maxViolations: number;
  /** Text packets (chat/actions/login): steady tokens/sec and burst. */
  textRate: number;
  textBurst: number;
  /** Movement (`TANK_PACKET_TYPE.STATE`) packets: steady tokens/sec and burst. */
  movementRate: number;
  movementBurst: number;
  /** Tile/item interaction packets: steady tokens/sec and burst. */
  interactionRate: number;
  interactionBurst: number;
  /** Ping/keepalive packets: steady tokens/sec and burst. */
  pingRate: number;
  pingBurst: number;
}

export const DEFAULT_WS_GUARD_LIMITS: WsGuardLimits = {
  maxFrameBytes: 262_144,
  maxViolations: 120,
  textRate: 12,
  textBurst: 32,
  movementRate: 60,
  movementBurst: 120,
  interactionRate: 16,
  interactionBurst: 28,
  pingRate: 10,
  pingBurst: 20,
};

export type WsFrameCheckResult =
  | { ok: true; category: string }
  | { ok: false; reason: "frame_too_short" | "frame_too_large" | "rate_limited"; shouldClose: boolean };

/**
 * Per-connection token-bucket rate limiter and frame-size guard for the WebSocket gateway.
 */
export class WsSessionGuard {
  public violations = 0;
  private readonly buckets: Collection<string, TokenBucketState> = new Collection();
  private readonly limits: WsGuardLimits;

  constructor(limits: Partial<WsGuardLimits> = {}) {
    this.limits = { ...DEFAULT_WS_GUARD_LIMITS, ...limits };
  }

  /** Consumes one token from the named category bucket if available. */
  public allow(category: string, rate: number, burst: number, now = Date.now()): boolean {
    const bucket = this.buckets.get(category) ?? { tokens: burst, updatedAt: now };
    const elapsedMs = Math.max(0, now - bucket.updatedAt);
    bucket.tokens = Math.min(burst, bucket.tokens + (elapsedMs * rate) / 1000);
    bucket.updatedAt = now;
    this.buckets.set(category, bucket);

    if (bucket.tokens < 1) {
      this.violations++;
      return false;
    }

    bucket.tokens -= 1;
    return true;
  }

  /** Validates raw incoming binary frame size and applies per-category rate limits. */
  public checkFrame(data: Uint8Array, now = Date.now()): WsFrameCheckResult {
    if (data.byteLength < 4) {
      this.violations++;
      return {
        ok: false,
        reason: "frame_too_short",
        shouldClose: this.violations >= this.limits.maxViolations,
      };
    }

    if (data.byteLength > this.limits.maxFrameBytes) {
      this.violations++;
      return { ok: false, reason: "frame_too_large", shouldClose: true };
    }

    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const packetType = view.getInt32(0, true);

    if (packetType === PACKET_TYPE.GENERIC_TEXT || packetType === PACKET_TYPE.GAME_MESSAGE) {
      if (!this.allow("text", this.limits.textRate, this.limits.textBurst, now)) {
        return { ok: false, reason: "rate_limited", shouldClose: this.violations >= this.limits.maxViolations };
      }
      return { ok: true, category: "text" };
    }

    if (packetType === PACKET_TYPE.GAME_PACKET && data.byteLength >= 5) {
      const tankType = data[4]!;
      if (tankType === TANK_PACKET_TYPE.STATE) {
        if (!this.allow("movement", this.limits.movementRate, this.limits.movementBurst, now)) {
          return { ok: false, reason: "rate_limited", shouldClose: this.violations >= this.limits.maxViolations };
        }
        return { ok: true, category: "movement" };
      }

      if (tankType === TANK_PACKET_TYPE.PING_REQUEST || tankType === TANK_PACKET_TYPE.PING_REPLY) {
        if (!this.allow("ping", this.limits.pingRate, this.limits.pingBurst, now)) {
          return { ok: false, reason: "rate_limited", shouldClose: this.violations >= this.limits.maxViolations };
        }
        return { ok: true, category: "ping" };
      }

      if (
        tankType === TANK_PACKET_TYPE.TILE_CHANGE_REQUEST ||
        tankType === TANK_PACKET_TYPE.TILE_ACTIVATE_REQUEST ||
        tankType === TANK_PACKET_TYPE.ITEM_ACTIVATE_REQUEST ||
        tankType === TANK_PACKET_TYPE.ITEM_ACTIVATE_OBJECT_REQUEST
      ) {
        if (!this.allow("interaction", this.limits.interactionRate, this.limits.interactionBurst, now)) {
          return { ok: false, reason: "rate_limited", shouldClose: this.violations >= this.limits.maxViolations };
        }
        return { ok: true, category: "interaction" };
      }
    }

    if (!this.allow("other", 20, 40, now)) {
      return { ok: false, reason: "rate_limited", shouldClose: this.violations >= this.limits.maxViolations };
    }
    return { ok: true, category: "other" };
  }
}
