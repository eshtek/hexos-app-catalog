# Fluxer

Chat with friends, family or a club on a server of your own: text channels, voice and video calls, and screen sharing.

**Your admin account.** The first time you open Fluxer, it asks for a setup token. It's on the app's Settings tab as Setup token. Fluxer then walks you through making the admin account and naming your server.

**Calls need HexOS Anywhere.** Browsers only allow the microphone and camera on an `https` address. At its home address, Fluxer runs over plain `http`, so text works and calls don't. Turn on Fluxer's HexOS Anywhere address, and Fluxer moves there on its own: open it at that address, at home too. HexOS also opens Fluxer's call ports on its game relay, so calls work away from home. Turn off Require sign-in for Fluxer, or Fluxer's own apps can't connect; Fluxer still asks for its own password.

**If the address changes.** HexOS moves Fluxer when its Anywhere address is renamed or turned off. A passkey works only at the address it was made at, so after a move, sign in with your password and add the passkey again.

**Ports.** Fluxer publishes its web page and one TCP and one UDP port for calls. Calls from outside reach those two through HexOS's game relay, which can give them other numbers outside. Fluxer is told those numbers, and the box keeps its own.
