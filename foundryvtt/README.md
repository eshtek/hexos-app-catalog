# Foundry Virtual Tabletop on HexOS

This script runs [felddy/foundryvtt](https://github.com/felddy/foundryvtt-docker) 14.371.1, pinned to its published multi-platform digest. TrueNAS's catalog doesn't carry Foundry, so it runs as a custom app.

Foundry is paid software, and the image ships without it. On its first start the container signs in to foundryvtt.com with the account the owner gives at install, downloads Foundry 14.371 and fetches the account's license key. An account with several licenses gets one of them at random. The install asks for the account up front for that reason. The username and password stay in the app's TrueNAS values, and the owner can change them from the app's settings in HexOS.

The downloaded release is kept in `container_cache` inside the data folder. A container that is made again, after an update or a settings change, installs from that copy instead of downloading again. `CONTAINER_CACHE_SIZE` keeps one release there.

The install also asks for an admin password. Foundry's setup screen, where worlds, systems and modules are managed, asks for it. The image writes it at every start, so a change from the app's settings takes effect at the next start. Players never need it: they join a world with the user accounts the game master makes inside it.

The first visit asks the owner to accept Foundry's license agreement. Telemetry is turned off so Foundry doesn't ask about it at every start.

Everything Foundry keeps is in the Applications Performance location at `foundryvtt/data`, mounted at `/data`: its `Config`, its `Data` (worlds, systems, modules and uploaded maps), its `Logs` and the release cache. HexOS snapshots this folder for updates. The container runs as the apps user (568). The image makes its install folder writable by any user, so it needs no root.

Foundry sits in the games category but isn't an Arcade game. Players reach it at its web address, at home or through HexOS Anywhere, and Foundry carries its game over the same connection. HexOS offers no game relay ports for it, because its only port is its web page. Foundry's own audio and video chat isn't set up: it needs UDP ports this script doesn't publish.

## Checking a change on a HexOS server

1. Install from the catalog with a real foundryvtt.com account, and confirm the app log shows the download and the license key.
2. Open the web page, accept the license agreement, sign in to the setup screen with the admin password, and create a world.
3. Restart the app and confirm the world is still there, and that the log says Foundry installed from the cache.
4. Turn on HexOS Anywhere for the app, join the world from its Anywhere address on another network, and move a token.

Icon: Foundry's own 512-pixel icon from foundryvtt.com.
