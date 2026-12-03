# Disc insertion and long rips

The ARM 19.1.0 image starts its ripper from a udev rule. The rule waits for the ripper, so a job that is still reading the disc when the device event reaches its 7,200-second deadline can receive SIGTERM.

Starting with catalog script 1.0.4, the ripper container overrides the image's `61-docker-arm.rules`. An add or change event for nonblank optical media writes the drive name to a FIFO in `/run` and returns. The startup command opens the FIFO before the image initializes udev, so it can accept insertions during startup.

The image's `my_init` runs the listener as the `arm` user. The listener starts the upstream wrapper separately for each drive. The wrapper takes ARM's per-drive lock and executes the ripper, so a second insertion event for the same drive cannot start a concurrent rip. ARM still owns job cancellation, ejection and drive release.

The command ships in the versioned Compose definition. The HexOS app update applies it to existing installations, and new installations receive it at startup. The image digest stays pinned. When changing the image, check the name of the vendor udev rule, the init entry point, the wrapper's per-drive lock and the path it uses to start the ripper.

## Verifying a change

Run `bun test _lib/arm.test.ts` to check that a busy drive leaves the listener free to accept another drive. For a lifetime check, use the pinned image on an isolated Linux lab host. Shorten the device event timeout and run a representative worker longer than the timeout. Check the signal sender on the original launch path. With the catalog command applied, check that udev settles while the worker is still running, a duplicate event starts no second job, and the lock can be acquired again when the worker exits.

On an installed app, also insert a generated disc in a virtual optical drive, check the finished output, and abandon a second active job through ARM. Check the worker PID, the drive's current job and the tray state. A virtual disc exercises the guest's block-device path. Physical drive firmware and physical media require separate testing.
