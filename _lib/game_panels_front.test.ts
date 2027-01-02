import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { frontConf, frontJs, PANELS } from "../game-panels/embed";
// @ts-expect-error nginx runs it as it is, so it has no types
import front from "../game-panels/front.js";

// The front door of the game panels: one address for the panel and Wings, so both open over
// HexOS Anywhere (game-panels/front.conf says how).

/** front.js as nginx runs it: a response in two chunks, cut inside a character. */
function visit(away: string, wings_address: string) {
  const request = (headersOut: Record<string, string>, upstream_http_location?: string) => {
    const sent: Buffer[] = [];
    let done = false;
    const r = {
      variables: { away, wings_address, upstream_http_location },
      headersOut,
      sendBuffer: (data: Buffer) => void sent.push(Buffer.from(data)),
      done: () => void (done = true),
    };
    return { r, sent, isDone: () => done };
  };
  return {
    location: (value?: string) => front.location(request({}, value).r),
    page(text: string, type = "text/html; charset=UTF-8") {
      const { r, sent, isDone } = request({ "Content-Type": type, "Content-Length": "1" });
      front.head(r);
      const bytes = Buffer.from(text);
      const cut = Math.max(bytes.indexOf(0xc3) + 1, 10);
      for (const [chunk, last] of [[bytes.subarray(0, cut), false], [bytes.subarray(cut), true]] as const) {
        if (isDone()) sent.push(chunk);
        else front.page(r, chunk, { last });
      }
      const seen = Buffer.concat(sent).toString();
      // A changed page has another length, so it can't keep the old one
      if (seen !== text) expect(r.headersOut["Content-Length"]).toBeUndefined();
      return seen;
    },
  };
}

const PORTS = { pelican: [30180, 30181], pterodactyl: [30162, 30163] } as const;

for (const app of PANELS) {
  const { services, "x-portals": portals } = JSON.parse(readFileSync(new URL(`../${app}.json`, import.meta.url), "utf8")).app_values;
  const [panelPort, wingsPort] = PORTS[app];

  describe(`${app}'s front door`, () => {
    test("carries front.conf as it is in the repo (run `bun game-panels/embed.ts` after a change)", () => {
      expect(services.web.environment.front_conf).toBe(frontConf(app));
      expect(services.web.environment.front_js).toBe(frontJs());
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

    // The node keeps the address it was made with, or the one its owner gave it, whatever the server's is now
    describe("a node saved as nas.local, on a server now at 192.0.2.10", () => {
      const at = (away: string) => visit(away, `192.0.2.10:${wingsPort}`);
      const node = `nas.local:${wingsPort}`;
      const json = JSON.stringify({ socket: `ws://${node}/api/servers/1a2b/ws`, url: `http://${node}/upload/file?token=é` });
      const escaped = json.replaceAll("/", "\\/");
      const html = `<p>\u00e9</p><script>fetch('http://${node}', { mode: 'no-cors' }); new WebSocket("ws://${node}/api/servers/1a2b/ws")</script>`;

      test("away, its console and file links carry the visitor's address", () => {
        for (const page of [json, escaped, html]) {
          const seen = at("panel.example.com").page(page);
          expect(seen).toBe(page.replaceAll("ws:", "wss:").replaceAll("http:", "https:").replaceAll(node, "panel.example.com"));
          expect(seen).not.toContain("nas.local");
        }
        expect(at("panel.example.com").location(`http://${node}/download/file?token=x`)).toBe("https://panel.example.com/download/file?token=x");
        expect(at("panel.example.com").location(`http://${node}/download/backup?token=x`)).toBe("https://panel.example.com/download/backup?token=x");
      });

      test("at home, every page and redirect is as the panel wrote it", () => {
        for (const page of [json, escaped, html]) expect(at("").page(page)).toBe(page);
        expect(at("").location(`http://${node}/download/file?token=x`)).toBe(`http://${node}/download/file?token=x`);
      });

      test("away, the panel's own address, other ports and https addresses stay", () => {
        const page = `http://192.0.2.10:${panelPort}/ http://nas.local:${panelPort}/ http://other.lan:8080/ http://nas.local:${wingsPort}0/ https://${node}/ wss://${node}/`;
        expect(at("panel.example.com").page(page)).toBe(page);
        expect(at("panel.example.com").location("https://panel.example.com/login")).toBe("https://panel.example.com/login");
        expect(at("panel.example.com").location(undefined)).toBe("");
      });

      // The panel's own link is in the same answer, so the page is one that does get changed
      const text = (words: string) => JSON.stringify({ description: words, socket: `ws://${node}/api/servers/1a2b/ws` });
      const onlySocket = (page: string) => page.replace(`ws://${node}/api`, "wss://panel.example.com/api");

      test("a guide link in a server's description stays, at home and away, on Wings' port too", () => {
        for (const page of [text(`Guide: http://guide.lan:${wingsPort}/help`), text(`Guide: http://${node}/help`)]) {
          expect(at("").page(page, "application/json")).toBe(page);
          expect(at("panel.example.com").page(page, "application/json")).toBe(onlySocket(page));
          const slashed = page.replaceAll("/", "\\/");
          expect(at("panel.example.com").page(slashed, "application/json")).toBe(onlySocket(page).replaceAll("/", "\\/"));
        }
        expect(at("panel.example.com").location(`http://guide.lan:${wingsPort}/help`)).toBe(`http://guide.lan:${wingsPort}/help`);
      });

      test("a bare address on Wings' port in a text stays, at home and away", () => {
        for (const words of [`Wings is at http://${node}`, `'http://${node}' and ws://${node}/`, `http://guide.lan:${wingsPort}`]) {
          expect(at("").page(text(words), "application/json")).toBe(text(words));
          expect(at("panel.example.com").page(text(words), "application/json")).toBe(onlySocket(text(words)));
        }
      });

      test("away, a file or script passes through as it came", () => {
        expect(at("panel.example.com").page(json, "text/plain")).toBe(json);
      });
    });
  });
}

// Wings refuses a console whose Origin isn't the panel address in its config.yml, which can be an older one
test("the console brings Wings the panel address Wings itself names", () => {
  for (const app of PANELS) {
    const [console] = frontConf(app).split("location ~ ^/api/servers/")[1]!.split("location ");
    expect(console).toContain("auth_request_set $wings_panel $upstream_http_access_control_allow_origin;");
    expect(console).toContain("proxy_set_header Origin $wings_panel;");
  }
});

test("Pelican is given the visitor's address on each request", () => {
  expect(frontConf("pelican")).toContain("fastcgi_param APP_URL $visit_url;");
  expect(frontConf("pelican")).toContain("fastcgi_param ASSET_URL $visit_url;");
});
