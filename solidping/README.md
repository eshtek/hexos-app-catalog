# SolidPing on HexOS

This script installs the [official SolidPing Docker image](https://github.com/fclairamb/solidping/pkgs/container/solidping) at version 0.70.0, pinned to its published multi-platform digest (amd64 and arm64). SolidPing checks websites, APIs, ports, DNS records, SSL certificates and hosts (ICMP ping), sends alerts (email, Slack, Discord, Telegram, webhooks…) and publishes status pages. It can import monitors from Uptime Kuma.

The app listens on container port 4000. HexOS publishes it on a movable host port starting at 31150 and provides a Web UI Launch link over HTTP on the server's LAN. Use an HTTPS reverse proxy on an untrusted network, and never forward the HTTP port directly to the internet.

## First sign-in

HexOS asks for an admin email and password. They become `SP_ADMIN_EMAIL` and `SP_ADMIN_PASSWORD`, which SolidPing reads only when its database is empty: it then creates that account in the `default` organization. The first sign-in asks for a new password right away. Both questions are `installonly`, since changing them later has no effect.

Until that first password change, a restart with `SP_ADMIN_PASSWORD` set resets the account to that password, which recovers a mistyped one. After the change, SolidPing never reads it again.

## Storage

Everything lives in the Applications Performance location at `solidping/data`, mounted at `/data`, which HexOS snapshots for updates:

- `solidping.db` (and its `-wal`/`-shm` files): the SQLite database, the image's default;
- `encryption.key`: the master key that encrypts the secrets SolidPing stores (check credentials, integration tokens, signing key). SolidPing generates it on first start (`SP_ENCRYPTION_GENERATE_KEY`). A backup of the database without this file loses those secrets, so back up the whole folder;
- `files/`: uploads (logos, status page assets).

The container runs as UID/GID 568 (`apps`), and HexOS assigns the folder to `apps`. The image's own user is 65532 and needs no particular UID.

## Checking a change on a HexOS server

1. Install from the catalog with a test email and password. Launch opens the sign-in page; sign in with them and set the new password it asks for.
2. Add an HTTP check and an ICMP (ping) check, and confirm both turn Up within a minute. ICMP works without extra capabilities: the binary carries `cap_net_raw` as a file capability.
3. Restart the app and confirm the account, the checks and their history remain.
4. Confirm `solidping/data` holds `solidping.db`, `encryption.key` and `files/`, owned by 568.

These steps were run against the pinned image with Docker on a workstation (UID 568, empty bind-mounted `/data`, same environment), not yet on a HexOS server.

Icon and screenshots: from the SolidPing repository (`deploy/casaos/solidping/`), AGPL-3.0, by its author.
