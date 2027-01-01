# Syncthing

## Finding devices at home

On a new install, Syncthing can find nearby devices that announce themselves on the same network.
You still choose which devices to pair and which folders to share.

If your computer or phone cannot find the server, try adding the device from Syncthing on the server.
The server can hear local announcements, but its own announcements stay inside the container network.

## How the install works

The TrueNAS chart leaves UDP 21027 unpublished by default. The script publishes it with
`$PORT(21027)` so an occupied port does not block installation. If HexOS assigns another port,
local announcements still go to 21027 and the server will miss them.

The script version stays at 1.1.1. This change alone offers no update to existing installations.
Recheck existing port assignments before a future version bump.
