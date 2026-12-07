import { NodeENetServer, type Packet, type Peer } from "growtopia.wasm";
import EventEmitter from "events";
import dayjs from "dayjs";
import { logger } from "../../utils/logger";
import { Player, PlayerStateFlags } from "../player";
import { Collection } from "../../utils/collection";
import { serverManager } from "./server-manager";
import { dispatchIncomingPacket } from "../network/packet-dispatcher";
import { ENetPeerAdapter, type OutgoingPayload } from "../network/transport";

export interface GameServerEvents {
  "server:started": (data: { port: number; serverLabel: string }) => void;
  "server:stopped": (data: { port: number; serverLabel: string }) => void;
  "player:connect": (player: Player) => void;
  "player:disconnect": (player: Player) => void;
  "player:receive": (player: Player, packet: Packet, channelID: number) => void;
}

export declare interface GameServer {
  on<K extends keyof GameServerEvents>(event: K, listener: GameServerEvents[K]): this;
  off<K extends keyof GameServerEvents>(event: K, listener: GameServerEvents[K]): this;
  once<K extends keyof GameServerEvents>(event: K, listener: GameServerEvents[K]): this;
  emit<K extends keyof GameServerEvents>(event: K, ...args: Parameters<GameServerEvents[K]>): boolean;
}

export class GameServer extends EventEmitter {
  public uptime = 0;
  public host: NodeENetServer;
  public serverLabel: string;

  constructor(
    public port: number,
    serverLabel?: string,
    public maxPlayers = 1000,
  ) {
    super();
    this.serverLabel = serverLabel ?? `server-${this.port}`;
    this.host = new NodeENetServer("0.0.0.0", this.port, 1024, 2);
  }

  /** Get players connected to this game server instance from central ServerManager */
  public get players(): Collection<string, Player> {
    return serverManager.getPlayersByServer(this.serverLabel);
  }

  /** Get connected player count for this game server */
  public get playerCount(): number {
    return this.players.size;
  }

  public start(): void {
    this.uptime = dayjs().unix();
    this.host.start();
    this.host.startPolling(15);

    this.onConnect();
    this.onDisconnect();
    this.onReceive();

    this.emit("server:started", { port: this.port, serverLabel: this.serverLabel });
  }

  public stop(): void {
    for (const player of this.players.values()) {
      player.disconnect();
    }
    this.emit("server:stopped", { port: this.port, serverLabel: this.serverLabel });
  }

  /** Broadcast a packet to all connected players on this server instance */
  public broadcast(packet: OutgoingPayload, ignorePlayerID?: string): void {
    for (const [id, player] of this.players) {
      if (ignorePlayerID !== undefined && id === ignorePlayerID) continue;
      player.send(packet);
    }
  }

  public onConnect(): void {
    this.host.emitter.on("connect", (peer: Peer) => {
      const player = new Player(new ENetPeerAdapter(peer), this.serverLabel, this.port);
      serverManager.registerPlayer(player);

      logger.info({ id: player.id, port: this.port, serverLabel: this.serverLabel, playerCount: this.playerCount }, "peer connected");

      const helloPayload = new Uint8Array([1, 0, 0, 0, 0]);
      player.sendBuffer(helloPayload);
      player.addStateStatus(PlayerStateFlags.LOGIN_REQUEST);

      this.emit("player:connect", player);
    });
  }

  public onDisconnect(): void {
    this.host.emitter.on("disconnect", (peer: Peer) => {
      const globalID = `${this.serverLabel}:${peer.id}`;
      const player = serverManager.getPlayerByID(globalID);
      if (player) {
        player.leaveWorld(false);
        void player.saveToDatabase();
        serverManager.unregisterPlayer(player);
        this.emit("player:disconnect", player);
      }
      logger.info({ id: globalID, port: this.port, serverLabel: this.serverLabel, playerCount: this.playerCount }, "peer disconnected");
    });
  }

  public onReceive(): void {
    this.host.emitter.on("receive", async (peer: Peer, packet: Packet, channelID: number) => {
      const data = packet.data();
      const globalID = `${this.serverLabel}:${peer.id}`;
      const player = serverManager.getPlayerByID(globalID);
      if (!player) return;

      try {
        await this.handlePacket(player, data);
      } catch (err) {
        // a bad packet or a vanished peer must never take the server down
        logger.error({ err, id: player.id }, "failed to handle incoming packet");
      }

      this.emit("player:receive", player, packet, channelID);
    });
  }

  /**
   * Decodes one incoming packet and dispatches it via the shared transport-agnostic handler.
   */
  public async handlePacket(player: Player, data: Uint8Array): Promise<void> {
    await dispatchIncomingPacket(player, data, {
      serverLabel: this.serverLabel,
      port: this.port,
    });
  }
}
