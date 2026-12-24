import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { frontConf, PANELS } from "../game-panels/embed";

// The front door of the game panels: one address for the panel and Wings, so both open over
// HexOS Anywhere (game-panels/front.conf says how).

const PORTS = { pelican: [30180, 30181], pterodactyl: [30162, 30163] } as const;

for (const app of PANELS) {
  const { services, "x-portals": portals } = JSON.parse(readFileSync(new URL(`../${app}.json`, import.meta.url), "utf8")).app_values;
  const [panelPort, wingsPort] = PORTS[app];

  describe(`${app}'s front door`, () => {
    test("carries front.conf as it is in the repo (run `bun game-panels/embed.ts` after a change)", () => {
      expect(services.web.environment.front_conf).toBe(frontConf(app));
    });

    test("holds the web port, the one Open and Anywhere go to", () => {
      expect(services.web.ports).toEqual([{ target: 80, published: `$PORT(${panelPort})` }]);
      expect(portals[0].port).toBe(`$PORT(${panelPort})`);
    });

    // HexOS finds the port an installed app was given by its service's name and place in the list.
    // The panel held this port before the front door did, so without an entry of its own an update
    // would move the web page of an app that was installed on another port, and Wings would lose it.
    test("the panel keeps an entry for its old port, on UDP where nothing answers", () => {
      expect(services.panel.ports).toEqual([{ target: 80, published: `$PORT(${panelPort})`, protocol: "udp" }]);
    });

    test("knows the addresses the panel writes into its pages", () => {
      const { panel_address, wings_address } = services.web.environment;
      expect(`http://${panel_address}`).toBe(services.panel.environment.APP_URL);
      expect(wings_address).toBe(`$SERVER_LAN_IP:$PORT(${wingsPort})`);
      expect(services.wings.ports[0]).toEqual({ target: 8080, published: `$PORT(${wingsPort})` });
    });

    test("the panel believes the visitor's address from it, so its sign-in limit counts visitors apart", () => {
      expect(services.panel.environment.TRUSTED_PROXIES).toBe("10.0.0.0/8,172.16.0.0/12,192.168.0.0/16");
    });
  });
}

// Pelican signs its forms with the panel's address inside: changed on the way out, none of them saves
test("only Wings' address is changed in a page, never the panel's", () => {
  for (const app of PANELS) {
    const filters = frontConf(app).split("\n").filter((line) => line.trim().startsWith('sub_filter "'));
    expect(filters).toHaveLength(4);
    for (const filter of filters) expect(filter).toContain("WINGS_ADDRESS");
  }
});

test("Pelican is given the visitor's address on each request", () => {
  expect(frontConf("pelican")).toContain("fastcgi_param APP_URL $visit_url;");
  expect(frontConf("pelican")).toContain("fastcgi_param ASSET_URL $visit_url;");
});
