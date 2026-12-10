# Disc insertion and long rips

The ARM 19.1.0 image starts its ripper from a udev rule. The rule waits for the ripper, so a job that is still reading the disc when the device event reaches its 7,200-second deadline can receive SIGTERM.

Starting with catalog script 1.0.4, the ripper container overrides the image's `61-docker-arm.rules`. An add or change event for nonblank optical media writes the drive name to a FIFO in `/run` and returns. The startup command opens the FIFO before the image initializes udev, so it can accept insertions during startup.

The image's `my_init` runs the listener as the `arm` user. The listener starts the upstream wrapper separately for each drive. The wrapper takes ARM's per-drive lock and executes the ripper, so a second insertion event for the same drive cannot start a concurrent rip. ARM still owns job cancellation, ejection and drive release.

The command ships in the versioned Compose definition. The HexOS app update applies it to existing installations, and new installations receive it at startup. The image digest stays pinned. When changing the image, check the name of the vendor udev rule, the init entry point, the wrapper's per-drive lock and the path it uses to start the ripper.

## Verifying a change

Run `bun test _lib/arm.test.ts` to check that a busy drive leaves the listener free to accept another drive. For a lifetime check, use the pinned image on an isolated Linux lab host. Shorten the device event timeout and run a representative worker longer than the timeout. Check the signal sender on the original launch path. With the catalog command applied, check that udev settles while the worker is still running, a duplicate event starts no second job, and the lock can be acquired again when the worker exits.

On an installed app, also insert a generated disc in a virtual optical drive, check the finished output, and abandon a second active job through ARM. Check the worker PID, the drive's current job and the tray state. A virtual disc exercises the guest's block-device path. Physical drive firmware and physical media require separate testing.

# Slow first start on hard drives

The ARM image changes the owner of every file under `/opt/arm` each time it starts. A new container pays for that once: overlayfs copies each file into the container's own layer, and OpenZFS syncs a whole transaction group for each one. On a busy pool of hard drives this has taken 12 minutes. An install, an update and HexOS's own restart all make a new container.

Starting with catalog script 1.0.5, compose waits for no service's health. Before, the dashboard waited for the ripper to be healthy, so a ripper that started after its 10-minute start period failed the install and TrueNAS removed the app. TrueNAS limits a compose start to 20 minutes, so a longer start period could not fix that.

The dashboard's own command now waits until the ripper accepts connections on port 8080, then starts the image's `uvicorn` command. The dashboard reads ARM's hardware details once at its start, so starting it first would leave them blank. The app reads as deploying in TrueNAS until the ripper is healthy.

The `configure-arm` step waits up to 20 minutes for the ripper after the install, and again after its own restart. Its timeout is 45 minutes to cover both. A ripper that never answers still fails that step with a message. The app then stays deploying, so a broken ripper is not reported as working. When changing the dashboard image, check that its command is still `uvicorn backend.main:app` in `/app`.

The dashboard holds every visitor at ARM's setup wizard until the ripper records that setup is done. The dashboard's own setup-complete request only passes that on to the ripper. Because the dashboard can still be starting when the ripper first answers, `configure-arm` sends the request to the ripper itself, at `/api/v1/setup/complete`. It asks up to 10 times, 3 seconds apart, and fails the step if the ripper never records it.
