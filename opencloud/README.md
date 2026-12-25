# OpenCloud

Files for your household, on your own server, in your browser. Open it with Launch. The first time, your browser warns about the certificate: accept it once.

**Signing in.** The sign-in you chose while installing is OpenCloud's administrator, and the only account it starts with. Make accounts for other people in OpenCloud itself, under Admin settings, Users.

**Where files are.** Each person's files are in the Documents folder, in `opencloud/users/<their username>-<short id>`. Spaces you share are in `opencloud/projects`. Anyone with access to Documents can see all of these over the network. Treat them as read-only there: OpenCloud may not notice a change made that way, and it can't save over a file someone put there.

**New documents.** "New documents are made as" sets what the New menu creates. You can change it on the Settings tab. Every format still opens.

**Editing documents.** Install Euro-Office, ONLYOFFICE or Collabora and connect it from OpenCloud's Connections tab. There's nothing to copy. Pre-configure Collabora sets Collabora up for OpenCloud when it finds OpenCloud, which only works with Collabora on port 9980. If you install OpenCloud after Collabora, run Pre-configure Collabora from Collabora's card first. A Nextcloud already connected to Collabora then needs Connect to Collabora run again. Connecting gives OpenCloud the editor's certificate, so your browser may warn about OpenCloud once more: accept it, and the editor opens without a warning of its own. Firefox remembers a warning for each port, so there, open the editor's own address once (Launch on its card) and accept it.

**Calendars and contacts** work with any CalDAV or CardDAV app, and you can turn them off on the Settings tab.

**Search** finds file names. "Search inside documents" also finds words inside files. It's off unless you turn it on, since it uses about 1 GB more memory.

**Web apps.** Choose extra apps like Draw.io or Maps while installing, or later on the Settings tab.

**Away from home.** OpenCloud works at one address only. To use it away from home, turn on its HexOS Anywhere address, then click Enable Anywhere for OpenCloud on its card. OpenCloud then opens at that address everywhere, at home too, and Launch opens it. Phones and computers you set up with the home address need the new address. A browser works with Require sign-in on or off. OpenCloud's phone and computer apps need it off; OpenCloud still asks for its own password. If a browser shows "Not logged in" after you sign in, click Enable Anywhere for OpenCloud once more. For documents away from home, turn on the Anywhere address of your office app too and click Enable Anywhere for OpenCloud again. Use its home address moves OpenCloud back home, which you need if HexOS Anywhere stops, for example when your license ends.

**ONLYOFFICE on the same server.** On a chart with the Editor callback address setting, Enable Anywhere for OpenCloud keeps document reads and saves on the server. Your browser uses the Anywhere address. If editing stopped after the server changed its home address, click Enable Anywhere for OpenCloud again. An editor address or callback you set yourself stays yours.
