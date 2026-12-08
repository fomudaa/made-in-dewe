import crypto from "node:crypto";
import { PACKET_TYPE } from "../../constants";
import { AccountDB, PlayerDB, SessionDB } from "../../database/services";
import { registerDialog } from "../../game/network/dialog-handler";
import { encodeTextPacket } from "../../game/network/transport";
import { Variant } from "../../game/packets/variants";
import { Player, PlayerStateFlags } from "../../game/player";
import { serverManager } from "../../game/server/server-manager";
import { DialogBuilder } from "../../utils/dialog-builder";
import { logger } from "../../utils/logger";
import { TextParser } from "../../utils/text-parser";
import { GtWasmTransportPeer } from "./protocol-adapter";

const gtAuthLogger = logger.child({ service: "GtWebAuth" });
const GUEST_PROVIDER_ID = "guest_device";
const WEB_PLATFORM_TYPE = 9;
const GROWID_REGEX = /^[A-Za-z0-9_]{3,18}$/;

let dialogRegistered = false;

function sanitizeDeviceKey(peer: GtWasmTransportPeer, kv: TextParser): string {
  const candidates = [
    peer.enetPeer.clientDeviceId,
    kv.get("rid"),
    kv.get("mac"),
    kv.get("wk"),
    kv.get("gid"),
  ];
  for (const raw of candidates) {
    const clean = raw.trim().replace(/[^A-Za-z0-9_.:-]/g, "");
    if (clean.length >= 6 && !/^0+$/.test(clean) && clean !== "02:00:00:00:00:00") {
      return crypto.createHash("sha256").update(clean).digest("hex").slice(0, 32);
    }
  }
  return "";
}

function sanitizeGuestBaseName(raw: string): string {
  const stripped = raw
    .replace(/`./g, "")
    .replace(/[^A-Za-z0-9]/g, "")
    .replace(/\d{3}$/, "")
    .slice(0, 12);
  return stripped.length >= 2 ? stripped : "Guest";
}

async function allocateUniqueGuestName(baseName: string): Promise<string> {
  for (let attempt = 0; attempt < 25; attempt++) {
    const suffix = Math.floor(100 + Math.random() * 900);
    const candidate = `${baseName}_${suffix}`;
    const exists = await PlayerDB.exists(candidate.toLowerCase());
    if (!exists) return candidate;
  }
  const fallbackSuffix = crypto.randomInt(1000, 9999);
  return `Guest_${fallbackSuffix}`;
}

function sendLogonFail(player: Player, message: string, clearGrowId = false): void {
  if (clearGrowId) {
    player.variants.sendSetHasGrowID(false, "", "");
  }
  player.variants.sendOnConsoleMessage(message);
  player.sendBuffer(encodeTextPacket(PACKET_TYPE.GAME_MESSAGE, "action|logon_fail"));
  player.disconnectLater();
}

async function finalizeWasmLogin(
  player: Player,
  peer: GtWasmTransportPeer,
  playerId: number,
  displayName: string,
  growIdPass: string,
  isGuest: boolean,
  onAuthenticated?: (player: Player) => void,
): Promise<void> {
  peer.guestAccount = isGuest;
  player.removeStateStatus(PlayerStateFlags.LOGIN_REQUEST);
  player.addStateStatus(PlayerStateFlags.IN_GAME);
  player.playerId = playerId;
  player.tankIDName = displayName.toLowerCase();
  player.displayName = displayName;
  player.auth.metadata.tankIDName = player.tankIDName;
  player.auth.metadata.tankIDPass = growIdPass;
  player.auth.isAuthenticated = true;

  const record = await PlayerDB.getById(playerId);
  if (record) {
    player.loadFromRecord(record);
  } else {
    player.loadFromRecord({
      id: playerId,
      name: player.tankIDName,
      display_name: displayName,
    } as Parameters<typeof player.loadFromRecord>[0]);
  }

  // Kick any older live connection for the same GrowServer account
  const previous = serverManager.players.find(
    (other) =>
      other !== player &&
      other.playerId === player.playerId &&
      other.hasStateStatus(PlayerStateFlags.IN_GAME),
  );
  if (previous) {
    previous.variants.sendOnConsoleMessage("`4Someone else logged into this account.``");
    previous.leaveWorld(false);
    previous.disconnectLater();
  }

  await PlayerDB.updateLastSeen(player.playerId, peer.ip);

  if (isGuest) {
    player.variants.sendSetHasGrowID(false, "", "");
    player.variants.sendOnConsoleMessage(
      `\`2Logged in as \`#Guest Account\`2 (\`w${player.displayName}\`2)! Use \`wGet a GrowID\`\` in the Pause Menu anytime to save with a password.\`\``,
    );
  } else {
    player.variants.sendSetHasGrowID(true, player.displayName, growIdPass);
  }

  player.variants.sendSuperMain(209);
  onAuthenticated?.(player);
}

/**
 * Handles the native ReGrowtopia 1.50 logon `GENERIC_TEXT` packet received on `/enet`
 * (`tankIDName` + `tankIDPass` for GrowID accounts, or `requestedName` for persistent Guest accounts)
 * against GrowServer's real SQLite database (`PlayerDB` + `AccountDB` + `Bun.password`).
 */
export async function handleGtWasmLogon(
  player: Player,
  peer: GtWasmTransportPeer,
  text: TextParser,
  onAuthenticated?: (player: Player) => void,
): Promise<void> {
  const rawName = text.get("tankIDName").trim();
  const rawPass = text.get("tankIDPass");
  const requestedName = text.get("requestedName").trim();

  // Mode A: Registered GrowID login (shared with native APK/PC ENet & /api/web/auth)
  if (rawName.length > 0) {
    if (!GROWID_REGEX.test(rawName)) {
      sendLogonFail(
        player,
        "`4Unable to log on: `oGrowID must be 3-18 letters, numbers, or underscores.``",
        true,
      );
      return;
    }

    const normalized = rawName.toLowerCase();
    const [playerRec, credAccount] = await Promise.all([
      PlayerDB.getByName(normalized),
      AccountDB.getByProvider("credential", normalized),
    ]);

    const storedHash = credAccount?.password || playerRec?.password || "";
    if (!playerRec || !storedHash) {
      sendLogonFail(
        player,
        "`4Unable to log on: `oThat `wGrowID`` doesn't seem valid, or the password is wrong. If you don't have one, press `wCancel``, un-check `w'I have a GrowID'``, then click `wConnect``.``",
        true,
      );
      return;
    }

    let valid = false;
    try {
      valid = await Bun.password.verify(rawPass, storedHash);
    } catch {
      valid = false;
    }
    if (!valid) {
      // Also accept active session token if pasted as password by external portal
      const activeSess = rawPass.length >= 16 ? await SessionDB.getWithPlayer(rawPass) : undefined;
      if (activeSess && activeSess.player.id === playerRec.id) {
        valid = true;
      }
    }

    if (!valid) {
      sendLogonFail(
        player,
        "`4Unable to log on: `oThat `wGrowID`` doesn't seem valid, or the password is wrong.``",
        true,
      );
      return;
    }

    const displayName = playerRec.display_name || playerRec.name;
    gtAuthLogger.info({ playerId: playerRec.id, name: playerRec.name, ip: peer.ip }, "gt-web GrowID login");
    await finalizeWasmLogin(player, peer, playerRec.id, displayName, rawPass, false, onAuthenticated);
    return;
  }

  // Mode B: Persistent Guest account stored in GrowServer's SQLite DB keyed by deviceKey
  const deviceKey = sanitizeDeviceKey(peer, text);
  if (deviceKey) {
    const existingGuest = await AccountDB.getByProvider(GUEST_PROVIDER_ID, deviceKey);
    if (existingGuest) {
      const rec = await PlayerDB.getById(existingGuest.player_id);
      if (rec) {
        // If the guest already upgraded to a credential GrowID, don't overwrite it silently — keep as guest only if no password.
        const hasCred = Boolean(rec.password && rec.password.length > 0);
        if (!hasCred) {
          gtAuthLogger.info({ playerId: rec.id, name: rec.name, ip: peer.ip }, "gt-web guest resumed");
          await finalizeWasmLogin(player, peer, rec.id, rec.display_name || rec.name, "", true, onAuthenticated);
          return;
        }
      }
    }
  }

  const baseName = sanitizeGuestBaseName(requestedName);
  const guestName = await allocateUniqueGuestName(baseName);
  const created = await PlayerDB.create({
    name: guestName.toLowerCase(),
    display_name: guestName,
    password: "",
    mac: text.get("mac").trim() || null,
    ip: peer.ip,
    rid: new Uint8Array(16),
    gid: new Uint8Array(16),
    vid: new Uint8Array(16),
    sid: new Uint8Array(16),
    platform_type: WEB_PLATFORM_TYPE,
    hash: 0,
    gems: 0,
    level: 1,
    xp: 0,
    skin_color: 0x8295c3ff,
  });

  if (deviceKey) {
    try {
      await AccountDB.create({
        player_id: created.id,
        provider_id: GUEST_PROVIDER_ID,
        account_id: deviceKey,
        password: null,
      });
    } catch {
      // Duplicate race; player record is still valid
    }
  }

  gtAuthLogger.info({ playerId: created.id, name: created.name, ip: peer.ip }, "gt-web guest created");
  await finalizeWasmLogin(player, peer, created.id, created.display_name || guestName, "", true, onAuthenticated);
}

/**
 * Opens Growtopia's native "Get a GrowID" dialog when a player clicks the Pause Menu button
 * (`action|growid`). Registers the dialog handler once against GrowServer's `dialog-handler`.
 */
export function openGetGrowIdDialog(player: Player, errorMessage?: string): void {
  ensureGrowIdDialogRegistered();
  const isGuest = player.peer instanceof GtWasmTransportPeer && player.peer.guestAccount;
  if (!isGuest) {
    player.variants.sendOnConsoleMessage(
      `\`2You are already logged into GrowID \`w${player.displayName}\`2.\`\``,
    );
    return;
  }

  const dlg = new DialogBuilder()
    .defaultColor("`o")
    .addLabelWithIcon("`wGet a GrowID``", 242, "big")
    .addSpacer("small")
    .addTextBox(
      "Register a `wGrowID`` to protect your account with a password and play on both `wWeb`` and `wAndroid/PC`` using the same GrowServer account!",
    );
  if (errorMessage) {
    dlg.addTextBox(`\`4${errorMessage}\`\``);
  }
  dlg
    .addSpacer("small")
    .addInputBox("logon", "GrowID:", "", 18)
    .addInputBox("password", "Password:", "", 64)
    .addInputBox("password_verify", "Password Verify:", "", 64)
    .addSpacer("small")
    .addQuickExit()
    .endDialog("gtweb_create_growid", "Cancel", "Get My GrowID!");

  player.variants.sendOnDialogRequest(dlg.str());
}

/** Registers the `gtweb_create_growid` dialog return callback in GrowServer's dialog registry. */
export function ensureGrowIdDialogRegistered(): void {
  if (dialogRegistered) return;
  dialogRegistered = true;

  registerDialog("gtweb_create_growid", async (player, action) => {
    if (!(player.peer instanceof GtWasmTransportPeer) || !player.peer.guestAccount) {
      return;
    }

    const growId = action.get("logon").trim();
    const password = action.get("password");
    const verify = action.get("password_verify");

    if (!GROWID_REGEX.test(growId)) {
      openGetGrowIdDialog(player, "GrowID must be 3-18 characters (letters, numbers, underscores only).");
      return;
    }
    if (password.length < 6 || password.length > 128) {
      openGetGrowIdDialog(player, "Password must be between 6 and 128 characters long.");
      return;
    }
    if (password !== verify) {
      openGetGrowIdDialog(player, "Passwords do not match. Please try again.");
      return;
    }

    const normalized = growId.toLowerCase();
    const [existingPlayer, existingAccount] = await Promise.all([
      PlayerDB.getByName(normalized),
      AccountDB.getByProvider("credential", normalized),
    ]);
    if ((existingPlayer && existingPlayer.id !== player.playerId) || existingAccount) {
      openGetGrowIdDialog(player, `The GrowID '${growId}' is already taken.`);
      return;
    }

    const hashedPassword = await Bun.password.hash(password);
    await PlayerDB.updateById(player.playerId, {
      name: normalized,
      display_name: growId,
      password: hashedPassword,
    });
    await AccountDB.create({
      player_id: player.playerId,
      provider_id: "credential",
      account_id: normalized,
      password: hashedPassword,
    });

    player.peer.guestAccount = false;
    player.tankIDName = normalized;
    player.displayName = growId;
    player.auth.metadata.tankIDName = normalized;
    player.auth.metadata.tankIDPass = password;

    player.variants.sendSetHasGrowID(true, growId, password);
    player.variants.sendOnConsoleMessage(
      `\`2Congratulations! Your GrowID \`w${growId}\`2 has been created on GrowServer. You can now log in with it on Web and native clients!\`\``,
    );
    if (player.world) {
      player.world.broadcastVariant(Variant.from({ netID: player.netID }, "OnNameChanged", player.formattedName));
    }
    gtAuthLogger.info({ playerId: player.playerId, growId }, "gt-web guest upgraded to GrowID");
  });
}
