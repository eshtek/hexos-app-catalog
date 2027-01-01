import { pbkdf2Sync, randomBytes } from "node:crypto";

/** A password the way qBittorrent stores it: PBKDF2-SHA512, 100,000 rounds, salt and hash in base64. */
export function qbittorrentHash(password: string): string {
  const salt = randomBytes(16);
  return `"@ByteArray(${salt.toString("base64")}:${pbkdf2Sync(password, salt, 100_000, 64, "sha512").toString("base64")})"`;
}

/**
 * qBittorrent.conf as ghcr.io/home-operations/qbittorrent:5.3.1 rewrites it at first start over the
 * file seed-webui writes: its WebUI settings move from `[Preferences]` `WebUI\Key=` to bare keys in `[WebUI]`.
 */
export function qbittorrent531Conf(signIn: { username: string; password: string }, whitelist = true): string {
  return `[AutoRun]
enabled=false
program=

[BitTorrent]
Session\\AsyncIOThreadsCount=10
Session\\DefaultSavePath=/downloads/qbittorrent/complete/
Session\\DiskCacheSize=-1
Session\\DiskIOReadMode=DisableOSCache
Session\\DiskIOType=SimplePreadPwrite
Session\\DiskIOWriteMode=EnableOSCache
Session\\DiskQueueSize=4194304
Session\\FilePoolSize=40
Session\\HashingThreadsCount=2
Session\\Port=6881
Session\\QueueingSystemEnabled=true
Session\\ResumeDataStorageType=SQLite
Session\\SSL\\Port=62750
Session\\TempPath=/downloads/qbittorrent/incomplete/
Session\\TempPathEnabled=true
Session\\UseOSCache=true
Session\\UseRandomPort=false

[LegalNotice]
Accepted=true

[Meta]
MigrationVersion=12

[Network]
Cookies=@Invalid()
PortForwardingEnabled=false
Proxy\\HostnameLookupEnabled=false
Proxy\\Profiles\\BitTorrent=true
Proxy\\Profiles\\Misc=true
Proxy\\Profiles\\RSS=true

[Preferences]
Connection\\ResolvePeerCountries=true
General\\Locale=en

[WebUI]
Address=*
AuthSubnetWhitelist=10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
AuthSubnetWhitelistEnabled=${whitelist}
CSRFProtection=false
HostHeaderValidation=false
LocalHostAuth=false
Password_PBKDF2=${qbittorrentHash(signIn.password)}
Port=8080
ServerDomains=*
UseUPnP=false
Username=${signIn.username}
`;
}
