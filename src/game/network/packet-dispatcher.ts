import { isDevelopment } from "../../configs/server-config";
import { LOGON_MODE, PACKET_TYPE, PLATFORM_ID, TANK_HEADER_SIZE } from "../../constants";
import { PlayerDB, SessionDB } from "../../database/services";
import { ExtendBuffer } from "../../utils/extend-buffer";
import { logger } from "../../utils/logger";
import { TextColor } from "../../utils/text-color";
import { decodeTextPacket } from "../../utils/text-packet";
import { TextParser } from "../../utils/text-parser";
import { GameUpdatePacket } from "../packets/game-packet";
import { Player, PlayerStateFlags } from "../player";
import { serverManager } from "../server/server-manager";
import { GameMessageMap } from "./game-message-handler";
import { handleTankPacket } from "./tank-handler";

/** Actions permitted on a WebSocket connection prior to completing authentication. */
const PRE_AUTH_WS_ACTIONS: ReadonlySet<string> = new Set([
  "web_auth",
  "quit",
]);

/** Server routing context passed to the shared incoming packet dispatcher. */
export interface PacketDispatchContext {
  serverLabel: string;
  port: number;
  /** Optional callback triggered once a peer finishes authentication. */
  onAuthenticated?: (player: Player) => void;
}

/**
 * Loads an authenticated player record from the database, disconnects any older
 * in-game session for the same account, and transitions the player to `IN_GAME`.
 */
async function attachAuthenticatedAccount(
  player: Player,
  playerId: number,
  tankIDName: string,
  sessionToken: string,
  context: PacketDispatchContext,
): Promise<void> {
  player.removeStateStatus(PlayerStateFlags.LOGIN_REQUEST);
  player.addStateStatus(PlayerStateFlags.IN_GAME);
  player.playerId = playerId;
  player.tankIDName = tankIDName.toLowerCase();
  player.displayName = tankIDName;

  const record = await PlayerDB.getById(player.playerId);
  if (record) {
    player.loadFromRecord(record);
  } else {
    player.loadFromRecord({
      id: player.playerId,
      name: player.tankIDName,
      display_name: player.tankIDName,
    } as Parameters<typeof player.loadFromRecord>[0]);
    logger.warn({ id: player.id, playerId: player.playerId }, "player record not found, using defaults");
  }

  // A second game connection of the same account replaces the first one;
  // a login-hop connection already closing is skipped because it is not IN_GAME.
  const previous = serverManager.players.find(
    (other) => other !== player && other.playerId === player.playerId && other.hasStateStatus(PlayerStateFlags.IN_GAME),
  );
  if (previous) {
    previous.variants.sendOnConsoleMessage("`4Someone else logged into this account.``");
    previous.leaveWorld(false);
    previous.disconnectLater();
  }

  player.variants.sendSetHasGrowID(true, player.tankIDName, sessionToken);
  player.variants.sendOnSetFeatureEnableFlags();
  context.onAuthenticated?.(player);
}

/**
 * Authenticates a WebSocket client directly using an HTTP session token issued
 * by `/api/web/auth/login` or `/api/web/auth/register`.
 */
async function handleWebSessionAuth(
  player: Player,
  text: TextParser,
  context: PacketDispatchContext,
): Promise<void> {
  const sessionToken = text.get("token").trim();
  if (!sessionToken) {
    player.variants.sendOnConsoleMessage(new TextColor().crazyRed("Missing session token, please login again.").str());
    player.disconnectLater();
    return;
  }

  const active = await SessionDB.getWithPlayer(sessionToken);
  if (!active) {
    player.variants.sendOnConsoleMessage(new TextColor().crazyRed("Invalid or expired session token, please login again.").str());
    player.disconnectLater();
    return;
  }

  const protocol = text.getInt("protocol", 0, 216);
  const country = text.get("country").trim().toLowerCase().slice(0, 4) || "us";
  player.auth.metadata.token = sessionToken;
  player.auth.metadata.tankIDName = active.player.name.toLowerCase();
  player.auth.metadata.platformID = text.getInt("platformID", 0, PLATFORM_ID.HTML5) as PLATFORM_ID;
  player.auth.metadata.country = country;
  player.auth.metadata.playerAge = Math.max(18, text.getInt("player_age", 0, 18));
  player.auth.isAuthenticated = true;

  await attachAuthenticatedAccount(player, active.player.id, active.player.name, sessionToken, context);

  // Follow the same logon acceptance sequence used by native clients.
  player.variants.sendOnOverrideGdprFromServer(player.auth.metadata.playerAge);
  player.variants.sendSuperMain(protocol);

  logger.info(
    { id: player.id, playerId: player.playerId, name: player.tankIDName, transport: player.peer.transport },
    "web player authenticated via session token",
  );
}

/**
 * Decodes one incoming binary packet and dispatches it to the shared text or tank handlers.
 * Used identically by both the ENet `GameServer` and the WebSocket gateway.
 */
export async function dispatchIncomingPacket(
  player: Player,
  data: Uint8Array,
  context: PacketDispatchContext,
): Promise<void> {
  if (data.byteLength < 4) {
    logger.debug({ id: player.id, size: data.byteLength }, "ignored truncated packet header");
    return;
  }

  const buf = new ExtendBuffer(Array.from(data));
  const type = buf.readI32();

  // In-game protocol inspection during development: text packets only,
  // game packets (movement) arrive many times per second and would flood the console.
  if (
    isDevelopment() &&
    player.peer.transport !== "ws" &&
    type !== PACKET_TYPE.GAME_PACKET &&
    player.hasStateStatus(PlayerStateFlags.IN_GAME)
  ) {
    const packetTypeName = PACKET_TYPE[type] ?? "UNKNOWN";
    player.variants.sendOnConsoleMessage(
      new TextColor().dev("[DEBUG] ").white("Packet: ").yellow(packetTypeName).lightGray(` (${type})`).str(),
    );
  }

  switch (type) {
    case PACKET_TYPE.GENERIC_TEXT:
    case PACKET_TYPE.GAME_MESSAGE: {
      const payload = decodeTextPacket(data);
      const text = new TextParser(payload);
      const action = text.get("action");
      logger.debug(
        {
          netID: player.netID,
          transport: player.peer.transport,
          action: action || undefined,
          keys: text.getEntries().map(([key]) => key),
        },
        "text packet received",
      );

      if (text.contains("action")) {
        if (action === "web_auth") {
          await handleWebSessionAuth(player, text, context);
          return;
        }

        // Prevent unauthenticated WebSocket peers from invoking gameplay actions.
        if (
          player.peer.transport === "ws" &&
          !player.hasStateStatus(PlayerStateFlags.IN_GAME) &&
          !PRE_AUTH_WS_ACTIONS.has(action)
        ) {
          logger.warn({ id: player.id, action }, "rejected unauthenticated websocket action");
          player.variants.sendOnConsoleMessage(new TextColor().crazyRed("Authentication required.").str());
          return;
        }

        try {
          const actionFunc = GameMessageMap[action];
          if (actionFunc) {
            await actionFunc(player, text);
          } else {
            throw new Error(`unknown action: ${action}`);
          }
        } catch (err) {
          logger.error({ err, action, id: player.id }, "failed to handle action");
        }
      }

      // Server static content requests (logon acceptance).
      if (text.contains("tankIDName") && !text.contains("ltoken") && text.contains("token")) {
        player.variants.sendOnOverrideGdprFromServer(Math.max(18, text.getInt("player_age", 0, 18)));
        player.variants.sendSuperMain(text.getInt("protocol", 0, 216));
      }

      if (text.contains("ltoken")) {
        const ltoken = text.get("ltoken");
        const success = player.auth.parseLToken(ltoken);

        if (!success || !player.auth.validate()) {
          player.variants.sendOnConsoleMessage(new TextColor().crazyRed("Invalid login metadata, try again?").str());
          return;
        }

        const sessionToken = player.auth.token;
        const session = sessionToken ? await SessionDB.getByToken(sessionToken) : undefined;
        if (!session) {
          player.variants.sendOnConsoleMessage(
            new TextColor().crazyRed("Invalid or expired session token, please login again.").str(),
          );
          return;
        }

        player.tankIDName = player.auth.tankIDName;
        player.displayName = player.auth.tankIDName;
        player.playerId = session.player_id;

        player.removeStateStatus(PlayerStateFlags.LOGIN_REQUEST);
        player.addStateStatus(PlayerStateFlags.ENTERING_GAME);

        const dbPlayer = await PlayerDB.getByName(player.tankIDName);
        if (dbPlayer) {
          player.playerId = dbPlayer.id;
        }

        const optimalServer = serverManager.getOptimalServer("least_connections");
        const targetPort = optimalServer ? optimalServer.port : context.port;
        const targetServerLabel = optimalServer ? optimalServer.serverLabel : context.serverLabel;

        const transferSession = player.auth.prepareTransfer({
          playerId: player.playerId,
          sourceServer: context.serverLabel,
          targetServer: targetServerLabel,
          sessionToken,
        });

        player.variants.sendSetHasGrowID(true, player.tankIDName, sessionToken);
        player.sendOnSendToServer(undefined, targetPort, "", LOGON_MODE.WELCOME, transferSession.token);
        player.disconnectLater();
      }

      // Handle incoming sub-server transfer validation (after OnSendToServer with WELCOME).
      if (text.contains("token") && text.contains("user")) {
        player.auth.parseRaw(payload);
        const token = text.get("token");
        const user = text.get("user");

        player.addStateStatus(PlayerStateFlags.LOGIN_REQUEST);

        const isValidTransfer = player.auth.validateSubServerTransfer(token, user);
        if (!isValidTransfer) {
          player.variants.sendOnConsoleMessage(
            new TextColor().crazyRed("Sub-server transfer verification failed or expired.").str(),
          );
          player.disconnectLater();
          return;
        }

        const parsedPlayerId = Number(user);
        const resolvedId = !Number.isNaN(parsedPlayerId) && parsedPlayerId > 0 ? parsedPlayerId : player.playerId;
        const savedToken = player.auth.metadata.tankIDPass || player.auth.transferSession?.sessionToken || "";

        await attachAuthenticatedAccount(player, resolvedId, player.auth.tankIDName, savedToken, context);
        logger.info(
          { id: player.id, playerId: player.playerId, name: player.tankIDName },
          "player sub-server transfer verified successfully",
        );
      }

      break;
    }

    case PACKET_TYPE.GAME_PACKET: {
      if (data.byteLength < 4 + TANK_HEADER_SIZE) {
        logger.debug({ id: player.id, size: data.byteLength }, "ignored truncated game packet");
        return;
      }

      // Guard against forged extraDataLength overflowing the frame buffer.
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const extraLen = view.getUint32(4 + TANK_HEADER_SIZE - 4, true);
      if (4 + TANK_HEADER_SIZE + extraLen > data.byteLength) {
        logger.warn({ id: player.id, extraLen, size: data.byteLength }, "ignored game packet with invalid extra length");
        return;
      }

      if (player.peer.transport === "ws" && !player.hasStateStatus(PlayerStateFlags.IN_GAME)) {
        const tankType = data[4]!;
        // Allow PING_REQUEST (22), PING_REPLY (21), and DISCONNECT (26) before auth.
        if (tankType !== 21 && tankType !== 22 && tankType !== 26) {
          return;
        }
      }

      await handleTankPacket(player, GameUpdatePacket.fromExtendBuffer(buf));
      break;
    }
  }
}
