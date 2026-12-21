# Thingport

Thingport installs from TrueNAS's community catalog: the app, its Postgres database and nothing else.

- **First start.** Open Thingport right after it installs and register: the first account becomes the admin. After that, anyone who can reach Thingport can register too, until you turn off **Administration** → **Auth** → **Allow new registrations**. Do that before you let anyone else reach it.
- **FlareSolverr.** MakerWorld, Printables, Thingiverse, MyMiniFactory, Thangs and CGTrader sometimes show a bot check, and imports from them fail until it clears. FlareSolverr gets past it. Install the FlareSolverr app and copy its address from HexOS (normally `http://<server-ip>:30098`). Then in Thingport open **Administration** → **Connections** → **FlareSolverr** and enter it. The address doesn't follow FlareSolverr if its port or the server's address changes: enter the new one then. System Health warns that the address is plain HTTP; the requests never leave the server.
- **Folders.** The model library is in `ApplicationsCapacity/thingport/library`. `ApplicationsPerformance/thingport/data` holds the sign-in secret Thingport makes on first start. Everything else, settings included, is in the database, in `ApplicationsPerformance/thingport/postgres_data`.

More: [Thingport on TrueNAS](https://www.thingport.net/docs/install/truenas/).
