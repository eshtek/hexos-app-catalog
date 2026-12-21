# Thingport

Thingport installs from TrueNAS's community catalog: the app, its Postgres database and nothing else.

- **First start.** Open Thingport and register: the first account becomes the admin. Thingport makes its own sign-in secret on first start, in its data folder.
- **FlareSolverr.** MakerWorld, Printables, Thingiverse, MyMiniFactory, Thangs and CGTrader sometimes show a bot check, and imports from them fail until it clears. FlareSolverr gets past it. Install the FlareSolverr app, then in Thingport open **Administration** → **Connections** → **FlareSolverr** and enter `http://<server-ip>:30098`. System Health warns that the address is plain HTTP; the requests never leave the server.
- **Folders.** The model library is in `ApplicationsCapacity/thingport/library`; the sign-in secret and settings in `ApplicationsPerformance/thingport/data`; the database in `ApplicationsPerformance/thingport/postgres_data`.

More: [Thingport on TrueNAS](https://www.thingport.net/docs/install/truenas/).
