import type { Server, ServerWebSocket } from "bun";
import { PACKET_TYPE, TANK_PACKET_TYPE, WEB } from "../constants";
import { Collection } from "../utils/collection";
import { logger } from "../utils/logger";
import { dispatchIncomingPacket } from "../game/network/packet-dispatcher";
import { WebSocketPeerAdapter, type WsSocketData } from "../game/network/transport";
import { WsSessionGuard, type WsGuardLimits } from "../game/network/ws-guard";
import { GameUpdatePacket } from "../game/packets/game-packet";
import { Player, PlayerStateFlags } from "../game/player";
import { serverManager } from "../game/server/server-manager";

interface ActiveWsConnection {
  ws: ServerWebSocket<WsSocketData>;
  peer: WebSocketPeerAdapter;
  player: Player;
  guard: WsSessionGuard;
  authTimer: ReturnType<typeof setTimeout> | null;
  lastSeenAt: number;
  cleanedUp: boolean;
}

/** Configuration accepted by `startWebSocketGateway()`. */
export interface WebSocketGatewayOptions {
  host?: string;
  port?: number;
  wsPath?: string;
  serverLabel?: string;
  maxConnections?: number;
  maxBufferedBytes?: number;
  pingIntervalMs?: number;
  idleTimeoutMs?: number;
  authTimeoutMs?: number;
  allowedOrigins?: string[];
  guardLimits?: Partial<WsGuardLimits>;
  /** Optional HTTP handler for non-WebSocket routes (used by the web API and static UI). */
  httpHandler?: (req: Request) => Response | Promise<Response>;
}

/** Running handle returned by `startWebSocketGateway()`. */
export interface WebSocketGatewayHandle {
  readonly server: Server<WsSocketData>;
  readonly port: number;
  readonly serverLabel: string;
  readonly wsPath: string;
  readonly connectionCount: () => number;
  stop: () => Promise<void>;
}

const HELLO_PAYLOAD = new Uint8Array([PACKET_TYPE.SERVER_HELLO, 0, 0, 0, 0]);

/** Parses comma-separated allowed origins from `WEB_CLIENT_ORIGIN`. */
function resolveAllowedOrigins(explicit?: string[]): string[] {
  if (explicit) return explicit;
  const raw = process.env.WEB_CLIENT_ORIGIN?.trim();
  if (!raw || raw === "*") return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/** Extracts best-effort client IP from reverse-proxy headers or socket metadata. */
function extractClientIp(req: Request, server: Server<WsSocketData>): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  const cf = req.headers.get("cf-connecting-ip")?.trim();
  if (cf) return cf;
  return server.requestIP(req)?.address || "127.0.0.1";
}

/** Converts incoming Bun WebSocket message payloads to a `Uint8Array`. */
function toUint8Array(message: string | Buffer | ArrayBuffer | Uint8Array): Uint8Array | null {
  if (typeof message === "string") return null;
  if (message instanceof Uint8Array) return message;
  return new Uint8Array(message);
}

let activeGateway: WebSocketGatewayHandle | null = null;

/** Returns the active singleton WebSocket gateway, if started. */
export function getActiveWebSocketGateway(): WebSocketGatewayHandle | null {
  return activeGateway;
}

/**
 * Starts the binary WebSocket gateway backed by `Bun.serve`.
 * Incoming binary frames carry the exact same Growtopia packet layout as ENet
 * and are dispatched through `dispatchIncomingPacket()`.
 */
export function startWebSocketGateway(options: WebSocketGatewayOptions = {}): WebSocketGatewayHandle {
  const host = options.host ?? WEB.HOST;
  const configuredPort = options.port ?? WEB.PORT;
  const wsPath = options.wsPath ?? WEB.WS_PATH;
  const maxConnections = options.maxConnections ?? WEB.MAX_CONNECTIONS;
  const maxBufferedBytes = options.maxBufferedBytes ?? WEB.MAX_BUFFERED_BYTES;
  const pingIntervalMs = options.pingIntervalMs ?? WEB.PING_INTERVAL_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? WEB.IDLE_TIMEOUT_MS;
  const authTimeoutMs = options.authTimeoutMs ?? WEB.AUTH_TIMEOUT_MS;
  const maxFrameBytes = options.guardLimits?.maxFrameBytes ?? WEB.MAX_FRAME_BYTES;
  const allowedOrigins = resolveAllowedOrigins(options.allowedOrigins);

  const connections: Collection<number, ActiveWsConnection> = new Collection();
  let nextPeerId = 1;
  let resolvedPort = configuredPort;
  let serverLabel = options.serverLabel ?? `ws-${configuredPort}`;

  const cleanupConnection = (peerId: number, reason: string): void => {
    const conn = connections.get(peerId);
    if (!conn || conn.cleanedUp) return;
    conn.cleanedUp = true;
    connections.delete(peerId);

    if (conn.authTimer) {
      clearTimeout(conn.authTimer);
      conn.authTimer = null;
    }

    conn.peer.dispose();
    conn.player.leaveWorld(false);
    void conn.player.saveToDatabase();
    serverManager.unregisterPlayer(conn.player);

    logger.info(
      {
        thread: `WsGateway:${resolvedPort}`,
        id: conn.player.id,
        reason,
        playerCount: connections.size,
      },
      "websocket peer disconnected",
    );
  };

  const server = Bun.serve<WsSocketData>({
    hostname: host,
    port: configuredPort,
    async fetch(req, srv) {
      const url = new URL(req.url);

      if (url.pathname === wsPath) {
        if (connections.size >= maxConnections) {
          logger.warn({ thread: `WsGateway:${resolvedPort}`, count: connections.size }, "rejected websocket: max connections reached");
          return new Response("server full", { status: 503 });
        }

        const origin = req.headers.get("origin") ?? undefined;
        if (allowedOrigins.length > 0 && origin && !allowedOrigins.includes(origin)) {
          logger.warn({ thread: `WsGateway:${resolvedPort}`, origin }, "rejected websocket: disallowed origin");
          return new Response("forbidden origin", { status: 403 });
        }

        const requestedProtocols = req.headers.get("sec-websocket-protocol");
        const upgradeHeaders: Record<string, string> = {};
        if (requestedProtocols) {
          const list = requestedProtocols.split(",").map((item) => item.trim());
          if (list.includes("binary")) {
            upgradeHeaders["Sec-WebSocket-Protocol"] = "binary";
          }
        }

        const peerId = nextPeerId++;
        const upgraded = srv.upgrade(req, {
          headers: upgradeHeaders,
          data: {
            peerId,
            ip: extractClientIp(req, srv),
            connectedAt: Date.now(),
            ...(origin ? { origin } : {}),
          },
        });

        if (upgraded) return undefined;
        return new Response("websocket upgrade required", { status: 426 });
      }

      if (options.httpHandler) {
        return await options.httpHandler(req);
      }

      return new Response("not found", { status: 404 });
    },
    websocket: {
      // Allow slightly over maxFrameBytes so our guard returns an explicit close code 1009.
      maxPayloadLength: maxFrameBytes + 64,
      idleTimeout: Math.max(10, Math.ceil(idleTimeoutMs / 1000)),
      sendPings: false,
      open(ws) {
        const peer = new WebSocketPeerAdapter(ws, maxBufferedBytes);
        const player = new Player(peer, serverLabel, resolvedPort);
        const guard = new WsSessionGuard({ maxFrameBytes, ...options.guardLimits });
        const now = Date.now();

        const authTimer =
          authTimeoutMs > 0
            ? setTimeout(() => {
                const entry = connections.get(peer.id);
                if (!entry || entry.cleanedUp) return;
                if (!entry.player.hasStateStatus(PlayerStateFlags.IN_GAME)) {
                  logger.debug({ thread: `WsGateway:${resolvedPort}`, id: entry.player.id }, "closing unauthenticated websocket peer");
                  try {
                    entry.ws.close(4001, "authentication timeout");
                  } catch {
                    // socket already closed
                  }
                }
              }, authTimeoutMs)
            : null;

        connections.set(peer.id, {
          ws,
          peer,
          player,
          guard,
          authTimer,
          lastSeenAt: now,
          cleanedUp: false,
        });

        serverManager.registerPlayer(player);
        player.sendBuffer(HELLO_PAYLOAD);
        player.addStateStatus(PlayerStateFlags.LOGIN_REQUEST);

        logger.info(
          {
            thread: `WsGateway:${resolvedPort}`,
            id: player.id,
            ip: peer.ip,
            playerCount: connections.size,
          },
          "websocket peer connected",
        );
      },
      async message(ws, rawMessage) {
        const conn = connections.get(ws.data.peerId);
        if (!conn || conn.cleanedUp) return;

        const now = Date.now();
        conn.lastSeenAt = now;
        conn.peer.lastPongAt = now;

        const bytes = toUint8Array(rawMessage as string | Buffer | ArrayBuffer | Uint8Array);
        if (!bytes) {
          // Optional lightweight JSON keepalive ping for browser environments.
          if (typeof rawMessage === "string" && rawMessage.length <= 128) {
            try {
              const parsed = JSON.parse(rawMessage) as { type?: unknown; t?: unknown };
              if (parsed.type === "ping") {
                if (conn.guard.allow("ping", 10, 20, now)) {
                  ws.sendText(JSON.stringify({ type: "pong", t: typeof parsed.t === "number" ? parsed.t : now }));
                }
                return;
              }
            } catch {
              // fall through and ignore malformed text frames
            }
          }
          return;
        }

        const check = conn.guard.checkFrame(bytes, now);
        if (!check.ok) {
          if (check.reason === "frame_too_large") {
            logger.warn(
              { thread: `WsGateway:${resolvedPort}`, id: conn.player.id, size: bytes.byteLength, maxFrameBytes },
              "closing websocket peer: frame too large",
            );
            try {
              ws.close(1009, "message too big");
            } catch {
              // ignore
            }
            return;
          }

          if (check.shouldClose) {
            logger.warn(
              { thread: `WsGateway:${resolvedPort}`, id: conn.player.id, reason: check.reason, violations: conn.guard.violations },
              "closing websocket peer: exceeded rate limit",
            );
            try {
              ws.close(1008, "rate limit exceeded");
            } catch {
              // ignore
            }
          }
          return;
        }

        try {
          await dispatchIncomingPacket(conn.player, bytes, {
            serverLabel,
            port: resolvedPort,
            onAuthenticated: () => {
              if (conn.authTimer) {
                clearTimeout(conn.authTimer);
                conn.authTimer = null;
              }
            },
          });
        } catch (err) {
          logger.error({ thread: `WsGateway:${resolvedPort}`, err, id: conn.player.id }, "failed to handle websocket packet");
        }
      },
      pong(ws) {
        const conn = connections.get(ws.data.peerId);
        if (!conn) return;
        const now = Date.now();
        conn.lastSeenAt = now;
        conn.peer.lastPongAt = now;
      },
      close(ws, code, reason) {
        cleanupConnection(ws.data.peerId, reason ? `${code}:${reason}` : String(code));
      },
    },
  });

  resolvedPort = server.port ?? configuredPort;
  if (!options.serverLabel && configuredPort === 0) {
    serverLabel = `ws-${resolvedPort}`;
  }

  const keepaliveTimer =
    pingIntervalMs > 0
      ? setInterval(() => {
          const now = Date.now();
          for (const conn of connections.values()) {
            if (conn.cleanedUp) continue;
            if (now - conn.lastSeenAt > idleTimeoutMs) {
              logger.debug({ thread: `WsGateway:${resolvedPort}`, id: conn.player.id }, "terminating idle websocket peer");
              try {
                conn.ws.close(1001, "idle timeout");
              } catch {
                // ignore
              }
              cleanupConnection(conn.peer.id, "idle timeout");
              continue;
            }
            try {
              conn.ws.ping();
              if (conn.player.hasStateStatus(PlayerStateFlags.IN_GAME)) {
                const pingBuf = GameUpdatePacket.create({
                  type: TANK_PACKET_TYPE.PING_REQUEST,
                  itemID: now & 0x7fffffff,
                }).parse()!;
                conn.peer.send(pingBuf);
              }
            } catch {
              cleanupConnection(conn.peer.id, "ping failed");
            }
          }
        }, pingIntervalMs)
      : null;

  const handle: WebSocketGatewayHandle = {
    server,
    port: resolvedPort,
    serverLabel,
    wsPath,
    connectionCount: () => connections.size,
    async stop() {
      if (keepaliveTimer) clearInterval(keepaliveTimer);
      for (const conn of [...connections.values()]) {
        try {
          conn.ws.close(1001, "server shutting down");
        } catch {
          // ignore
        }
        cleanupConnection(conn.peer.id, "server shutdown");
      }
      server.stop(true);
      if (activeGateway === handle) activeGateway = null;
      logger.info({ thread: `WsGateway:${resolvedPort}` }, "websocket gateway stopped");
    },
  };

  if (options.port === undefined || options.port === WEB.PORT) {
    activeGateway = handle;
  }

  logger.info(
    { thread: `WsGateway:${resolvedPort}`, host, port: resolvedPort, path: wsPath, maxConnections, maxFrameBytes },
    "websocket gateway started",
  );

  return handle;
}
