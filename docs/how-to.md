# How-To Guide - GrowServer (GTPS)

This guide provides step-by-step instructions for common administrative tasks, configuring custom items, setting up developer commands, and managing worlds on **GrowServer**.

---

## 1. How to Become a Developer / Admin
To use administrative commands (`/find`, `/search`, `/warp`, `/ban`, etc.) in-game:
1. Log into the server and create/register your GrowID (e.g. `AdminTest`).
2. Go to your server terminal console where GrowServer is running.
3. Type the following command:
   ```text
   role AdminTest developer
   ```
4. You now have full developer permissions in-game.

---

## 2. How to Use In-Game Developer Commands
Once you have the `developer` role, you can use these chat commands in any world:
- `/warp <world_name>` - Instantly teleport to any world.
- `/find <item_name>` or `/item <id> [amount]` - Spawn items directly into your inventory.
- `/tp <player_name>` - Teleport to another player.
- `/kick <player_name>` - Kick a player from the server.
- `/ban <player_name>` - Ban a player.
- `/broadcast <message>` or `/sb <message>` - Send a Super Broadcast to all online players across all sub-servers.

---

## 3. How to Add Custom Items & Textures
1. Navigate to `resources/custom-items/`.
2. Create or place your custom PNG assets inside the folder structure (e.g. `resources/custom-items/growserver/interface/banner/my_item.png`).
3. Add a `conf.toml` configuration specifying the target item ID in `items.dat` and texture mappings.
4. Compile the assets by running:
   ```bash
   bun run build:assets
   ```
5. Restart the server. The custom asset will be compiled into RTTEX format and served via the local CDN.

---

## 4. How to Reset Worlds or Database
- **Reset All Worlds:** Delete world binary files located in `data/worlds/`:
  ```bash
  rm -rf data/worlds/*
  ```
- **Reset Database (LibSQL):** Delete the local database file `data/local.db` and run setup:
  ```bash
  rm data/local.db
  bun run setup
  ```

---

## 5. How to Compile into a Standalone Executable
If you want to bundle GrowServer into a single standalone binary file:
1. Run the compilation script:
   ```bash
   bun run compile
   ```
2. The compiled binary will be generated in `dist/`.
