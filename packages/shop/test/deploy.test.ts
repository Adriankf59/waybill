// The files a server is set up with (`deploy/`), held to what they are for.
//
// No nginx and no systemd runs here. So this reads `nginx.conf` with a small
// reader of its own, checks that every directive stands where nginx's
// documentation allows it, and then plays requests through the maps and the
// locations by the rules of that documentation. It catches a missing brace or
// a header on the wrong answer; that nginx takes the file is still for
// `nginx -t` to say.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { clientKey } from "../../reconciler/src/guard.ts";
import { LIMITS } from "../src/orders.ts";
import { ORDERS_ALL, ORDERS_EACH, OUTAGES_ALL, OUTAGES_EACH } from "../src/shop.ts";

const textOf = (file: string) => readFileSync(file, "utf8").replaceAll("\r\n", "\n");

/* ------------------------------------------------------- reading nginx.conf */

interface Directive {
  name: string;
  args: string[];
  /** What stands between its braces, or null when it ends with a semicolon. */
  block: Directive[] | null;
}

/** One word of the file. A mark is a brace or a semicolon that is not in quotes. */
interface Word {
  said: string;
  mark: boolean;
}

/** The words of the file, as nginx takes it apart: a quoted one is one word, and a comment is none. */
function wordsOf(text: string): Word[] {
  const words: Word[] = [];
  const word = /\s+|#[^\n]*|([{};])|"((?:[^"\\]|\\.)*)"(?=[\s;{])|'((?:[^'\\]|\\.)*)'(?=[\s;{])|([^\s;{}"'#][^\s;{]*)/y;
  while (word.lastIndex < text.length) {
    const line = text.slice(0, word.lastIndex).split("\n").length;
    const found = word.exec(text);
    assert.ok(found !== null, `line ${line} does not read`);
    const [, mark, double, single, bare] = found;
    const said = mark ?? double ?? single ?? bare;
    if (said !== undefined) words.push({ said, mark: mark !== undefined });
  }
  return words;
}

function read(text: string): Directive[] {
  const words = wordsOf(text);
  const inside = (deep: boolean): Directive[] => {
    const all: Directive[] = [];
    for (;;) {
      const first = words.shift();
      if (first === undefined || (first.mark && first.said === "}")) {
        assert.equal(first !== undefined, deep, "every brace has its other half");
        return all;
      }
      const args: string[] = [];
      while (words[0]?.mark === false) args.push((words.shift() as Word).said);
      const end = words.shift();
      assert.ok(!first.mark && (end?.said === ";" || end?.said === "{"), `${first.said} ends with a semicolon or opens a block`);
      all.push({ name: first.said, args, block: end.said === "{" ? inside(true) : null });
    }
  };
  return inside(false);
}

const CONF = read(textOf("deploy/nginx.conf"));
const named = (list: Directive[] | null, name: string) => (list ?? []).filter((one) => one.name === name);
const [plain, secure] = named(CONF, "server") as [Directive, Directive];

/** Where nginx allows what this file uses, by its documentation. A directive that is new here has to be looked up there. */
const ALLOWED = new Map<string, string[]>([
  ...["map", "limit_req_zone", "limit_conn_zone", "log_format", "server"].map((name): [string, string[]] => [name, ["http"]]),
  ...["listen", "server_name", "ssl_certificate", "ssl_certificate_key", "ssl_protocols", "client_header_timeout", "location"].map((name): [string, string[]] => [name, ["server"]]),
  // Most of these also in `http`, where the file has none of them.
  ...["access_log", "add_header", "client_body_timeout", "client_max_body_size", "index", "limit_conn", "limit_conn_log_level", "limit_conn_status", "limit_req", "limit_req_log_level"].map((name): [string, string[]] => [name, ["server", "location"]]),
  ...["limit_req_status", "proxy_connect_timeout", "proxy_http_version", "proxy_read_timeout", "proxy_set_header", "return", "root", "server_tokens", "try_files"].map((name): [string, string[]] => [name, ["server", "location"]]),
  ["proxy_pass", ["location"]],
  ...["include", "set_real_ip_from", "real_ip_header"].map((name): [string, string[]] => [name, ["http", "server", "location"]]),
]);

/** Fails when a directive stands where nginx does not allow it. */
function walk(list: Directive[], context: string) {
  for (const { name, args, block } of list) {
    assert.ok(ALLOWED.get(name)?.includes(context), `${name} in ${context}`);
    if (name === "map") {
      assert.ok(args.length === 2 && args.every((arg) => /^\$\w+$/.test(arg)), `map ${args.join(" ")}`);
      for (const entry of block ?? []) assert.ok(entry.args.length === 1 && entry.block === null, `one value for ${entry.name}`);
    } else if (name === "server" || name === "location") walk(block ?? [], name);
    else assert.ok(block === null && args.length > 0, name);
  }
}

test("N01 nginx.conf reads, and every directive stands where nginx allows it", () => {
  walk(CONF, "http");
  // What is named is there: each zone that is used, and each variable of this file's own.
  const text = textOf("deploy/nginx.conf");
  const zones = [...named(CONF, "limit_req_zone"), ...named(CONF, "limit_conn_zone")].map(({ args }) => /^zone=(\w+):\d+m$/.exec(args[1] ?? "")?.[1]);
  const used = [...text.matchAll(/^\s*limit_(?:req zone=|conn )(\w+)/gm)].map(([, zone]) => zone);
  assert.ok(used.length > 4 && used.every((zone) => zones.includes(zone)), used.join(", "));
  const defined = new Set([...named(CONF, "map").map(({ args }) => args[1]), ...[...text.matchAll(/\(\?<(\w+)>/g)].map(([, name]) => `$${name}`)]);
  for (const [variable] of text.matchAll(/\$w(?:aybill|b)\w*/g)) assert.ok(defined.has(variable), variable);
  assert.deepEqual([named(CONF, "server").length, plain.block?.[0]?.args, secure.block?.[0]?.args], [2, ["80"], ["443", "ssl"]]);
});

/* ---------------------------------------------------------- playing requests */

/** What a map makes of a value: a word of its own first, then the first pattern that fits, then `default`. */
function mapped(variable: string, value: string): string {
  const entries = named(CONF, "map").find(({ args }) => args[1] === variable)?.block;
  assert.ok(entries != null, variable);
  const word = entries.find(({ name }) => !name.startsWith("~") && name !== "default" && name.toLowerCase() === value.toLowerCase());
  if (word !== undefined) return word.args[0] ?? "";
  for (const { name, args } of entries.filter((entry) => entry.name.startsWith("~"))) {
    const found = new RegExp(name.slice(1)).exec(value);
    if (found !== null) return (args[0] ?? "").replace(/\$(\w+)/g, (_, group: string) => found.groups?.[group] ?? "");
  }
  return entries.find(({ name }) => name === "default")?.args[0] ?? "";
}

/** The answers nginx adds a header to when the line does not say `always`. */
const GOOD = [200, 201, 204, 206, 301, 302, 303, 304, 307, 308];

interface Answer {
  status: number;
  headers: Record<string, string>;
  /** Where the request is passed on to, if it is. */
  passed?: string;
  limits: string[];
}

/** What becomes of a request over https for `uri`, on a site with these files. `unchanged` is a browser asking whether its copy still holds. */
function answerTo(uri: string, files: string[], unchanged = false): Answer {
  const locations = named(secure.block, "location");
  const from = (place: Directive, status: number): Answer => {
    // Headers named in a location replace the server's. They do not add up.
    const own = named(place.block, "add_header");
    const headers: Record<string, string> = {};
    for (const { args } of own.length > 0 ? own : named(secure.block, "add_header")) {
      const [name = "", said = "", when] = args;
      const value = said.startsWith("$") ? mapped(said, uri) : said;
      if (value !== "" && (when === "always" || GOOD.includes(status))) headers[name] = value;
    }
    const limits = named(place.block, "limit_req").map(({ args }) => (args[0] ?? "").replace("zone=", ""));
    return { status, headers, passed: named(place.block, "proxy_pass")[0]?.args[0], limits };
  };
  const long = ({ args }: Directive) => args[0]?.length ?? 0;
  const place =
    locations.find(({ args }) => args[0] === "=" && args[1] === uri) ??
    locations.filter(({ args }) => args.length === 1 && uri.startsWith(args[0] ?? "")).sort((a, b) => long(b) - long(a))[0];
  assert.ok(place !== undefined, uri);
  const tried = named(place.block, "try_files")[0]?.args;
  if (tried === undefined) return from(place, 200);
  for (const one of tried.slice(0, -1)) {
    const path = one.replace("$uri", uri).replace("//", "/");
    if (files.includes(path)) return from(place, unchanged ? 304 : 200);
    // A folder: its index, which nginx looks up from the start.
    if (one.endsWith("/") && files.includes(`${path}index.html`)) return answerTo(`${path}index.html`, files, unchanged);
  }
  const last = tried.at(-1) ?? "";
  if (last.startsWith("=")) return from(place, Number(last.slice(1)));
  const next = locations.find(({ args }) => args[0] === last);
  assert.ok(next !== undefined, last);
  return from(next, Number(named(next.block, "return")[0]?.args[0]));
}

const CHUNK = "/_next/static/chunks/0a1b2c.js";
const SITE = ["/index.html", "/index.txt", "/shop/index.html", "/icon.svg", CHUNK];

test("N02 a script that is not there yet is kept by nobody, one that is there for a year, and a page is asked for again", () => {
  // Until 24 December 2026 a missing one was kept for a year, by Cloudflare too. Whoever built a commit before it was
  // deployed knew its names and could ask for them, and the pages of the next deploy had no scripts.
  const missing = answerTo("/_next/static/chunks/of-the-next-build.js", SITE);
  assert.deepEqual([missing.status, missing.headers["Cache-Control"]], [404, "no-store"]);
  assert.equal(answerTo("/_next/static/chunks/", SITE).headers["Cache-Control"], "no-store", "a folder is no file");
  for (const unchanged of [false, true]) {
    assert.equal(answerTo(CHUNK, SITE, unchanged).headers["Cache-Control"], "public, max-age=31536000, immutable");
    // The .txt files are what the site's router fetches in a page's place. Both name the scripts of one build.
    for (const page of ["/", "/shop/", "/index.txt"]) assert.equal(answerTo(page, SITE, unchanged).headers["Cache-Control"], "no-cache", page);
  }
  assert.equal(answerTo("/icon.svg", SITE).headers["Cache-Control"], undefined);
  assert.equal(answerTo("/api/info", SITE).headers["Cache-Control"], undefined, "the services say for themselves");
  for (const uri of ["/", CHUNK, "/_next/static/none.js", "/nothing", "/shop-api/catalog"]) assert.equal(answerTo(uri, SITE).headers["X-Content-Type-Options"], "nosniff", uri);
  for (const uri of ["/", "/shop/", "/nothing", "/api/info"]) assert.match(answerTo(uri, SITE).headers["Content-Security-Policy"] ?? "", /frame-ancestors 'none'/, uri);
});

test("N03 the log has no order's id, no query and no address a visitor came from", () => {
  const id = "0123456789abcdef0123456789abcdef";
  const format = named(CONF, "log_format")[0]?.args.slice(1).join("") ?? "";
  /** The log's line for a request. What is known of it has nginx's own names. */
  const line = (request: string, referer: string) => {
    const [path = "", query = ""] = request.split("?");
    const known: Record<string, string> = {
      remote_addr: "203.0.113.9",
      time_local: "24/Dec/2026:12:00:00 +0000",
      request_method: "GET",
      status: "200",
      body_bytes_sent: "1",
      request_time: "0.01",
      http_user_agent: "browser",
      uri: path,
      request: `GET ${request} HTTP/1.1`,
      request_uri: request,
      args: query,
      http_referer: referer,
    };
    return format.replace(/\$(\w+)/g, (variable, name: string) => {
      const value = name.startsWith("waybill_") ? mapped(variable, path).replace("$uri", path) : known[name];
      assert.ok(value !== undefined, `${variable} is not one this test knows`);
      return value;
    });
  };
  const from = `https://waybill.example.com/shop/?order=${id}`;
  const asked = [`/shop-api/orders/${id}`, `/shop-api/orders/${id}/download`, `/shop-api/orders/${id}/outage`, `/shop-api/orders/${id.toUpperCase()}`, `/shop/?order=${id}&run=outage`, "/pay/?vault=CAT6&id=1&d=c2VjcmV0"];
  for (const request of asked) assert.doesNotMatch(line(request, from), /[0-9a-f]{9}|c2VjcmV0|\?/i, request);
  assert.match(line(`/shop-api/orders/${id}/download`, from), /^203\.0\.113\.9 \[.*\] "GET \/shop-api\/orders\/\[order\]\/download" 200 1 0\.01 "browser"$/);
  assert.match(line("/judge/", from), /"GET \/judge\/"/);
  // In both servers, or nginx's usual format would still be written for one of them.
  for (const server of [plain, secure]) assert.deepEqual(named(server.block, "access_log").map(({ args }) => args), [["/var/log/nginx/waybill.access.log", "waybill"]]);
  for (const limit of ["limit_req_log_level", "limit_conn_log_level"]) assert.deepEqual(named(secure.block, limit)[0]?.args, ["info"], "the error log names a request in full");
});

/** An IPv6 address as nginx writes it (`ngx_inet6_ntop`): the first of its longest runs of two zeros or more is left out. */
function asNginxWrites(groups: number[]): string {
  let [start, length] = [-1, 1];
  for (let i = 0; i < 8; i++) {
    let run = 0;
    while (i + run < 8 && groups[i + run] === 0) run += 1;
    if (run > length) [start, length] = [i, run];
    i += run;
  }
  const hex = (part: number[]) => part.map((group) => group.toString(16)).join(":");
  return start === -1 ? hex(groups) : `${hex(groups.slice(0, start))}::${hex(groups.slice(start + length))}`;
}

test("N04 nginx counts an IPv6 visitor by the same /64 as the services do, wherever the address has its zeros", () => {
  assert.equal(asNginxWrites([0x2001, 0xdb8, 0, 0, 1, 0, 0, 1]), "2001:db8::1:0:0:1");
  assert.equal(asNginxWrites([0x2001, 0, 0xa, 0xb, 0, 0, 0, 0]), "2001:0:a:b::");
  // A row of numbers that is the same on every run, with many zeros in it.
  let state = 20261224;
  const next = (below: number) => (state = (state * 48271) % 2147483647) % below;
  const group = () => (next(3) === 0 ? next(0xffff) + 1 : 0);
  const byNginx = new Map<string, string>();
  const byServices = new Map<string, string>();
  for (let n = 0; n < 4000; n++) {
    const network = [0x2000 + next(0x1000), group(), group(), group()];
    for (let k = 0; k < 4; k++) {
      const address = asNginxWrites([...network, group(), group(), group(), group()]);
      const [ours, theirs] = [mapped("$waybill_client", address), clientKey(address)];
      assert.equal(byNginx.get(ours) ?? theirs, theirs, `${address} is counted with another visitor's`);
      assert.equal(byServices.get(theirs) ?? ours, ours, `${address} is not counted with its own network's`);
      byNginx.set(ours, theirs);
      byServices.set(theirs, ours);
    }
  }
  assert.ok(byNginx.size > 2000);
  assert.equal(mapped("$waybill_client", "203.0.113.9"), "$binary_remote_addr");
  for (const zone of [...named(CONF, "limit_req_zone"), ...named(CONF, "limit_conn_zone")]) assert.match(zone.args[0] ?? "", /^\$waybill_(client|write_key)$/);
  assert.deepEqual([mapped("$waybill_write_key", "GET"), named(CONF, "map").find(({ args }) => args[1] === "$waybill_write_key")?.block?.[0]?.args], ["", ["$waybill_client"]]);
});

// Found on 2026-12-24 (F-1): the services were given `$remote_addr`, which is
// the visitor's own address only while nobody stands in between. The live site
// is behind Cloudflare, and the file said nothing of that: whoever came through
// one of its servers would have shared one visitor's orders of a day.
test("N05 a request reaches the services with the visitor's own address, also behind Cloudflare, and nothing else they may claim to be", () => {
  for (const [uri, to, limits] of [
    ["/api/vaults", "http://127.0.0.1:8787", ["waybill_api", "waybill_writes"]],
    ["/shop-api/orders", "http://127.0.0.1:8790", ["waybill_api", "waybill_writes"]],
    // The service brings every shop's notifications from one address: they are not one visitor's writes.
    ["/shop-api/webhook", "http://127.0.0.1:8790", ["waybill_api"]],
    ["/shop-api/webhooks", "http://127.0.0.1:8790", ["waybill_api", "waybill_writes"]],
  ] as const) {
    const answer = answerTo(uri, SITE);
    assert.deepEqual([answer.passed, answer.limits], [to, limits], uri);
  }
  const passing = named(secure.block, "location").filter(({ block }) => named(block, "proxy_pass").length > 0);
  assert.equal(passing.length, 3);
  for (const place of passing) {
    const passed = Object.fromEntries(named(place.block, "proxy_set_header").map(({ args }) => [args[0], args[1]]));
    assert.deepEqual(passed, { Host: "$host", "X-Real-IP": "$remote_addr", "X-Forwarded-For": "" }, place.args.join(" "));
  }

  // Behind Cloudflare that is Cloudflare's address. One line changes it, for this site alone: off as the file is, and good once its mark is taken away.
  const text = textOf("deploy/nginx.conf");
  const off = /^ {4}# (include (\/etc\/nginx\/[\w-]+\.conf);)$/gm;
  const [line, ...others] = [...text.matchAll(off)];
  assert.ok(line !== undefined && others.length === 0);
  const on = read(text.replace(off, "    $1"));
  walk(on, "http");
  const site = named(on, "server")[1]?.block ?? null;
  assert.deepEqual([named(CONF, "include"), named(secure.block, "include"), named(on, "include"), named(site, "include").map(({ args }) => args)], [[], [], [], [[line[2]]]]);

  // What makes the file stands above the line, and makes that file, which is nowhere that nginx reads by itself.
  const above = text.slice(0, line.index).split("\n    #   ").slice(-4).map((part) => part.split("\n")[0] ?? "");
  assert.match(above[0] ?? "", /^\{ for list in ips-v4 ips-v6; do curl -fsS "https:\/\/www\.cloudflare\.com\/\$list"; echo; done \|$/);
  assert.equal(above[3], `} | sudo tee ${line[2]}`);
  const [, pattern = "", put = ""] = /sed -n 's\|(.*)\|(.*)\|p'$/.exec(above[1] ?? "") ?? [];
  const header = /^ *echo '(.*)'$/.exec(above[2] ?? "")?.[1] ?? "";
  // Two lines as Cloudflare gives them, and what comes when it gives a page in their place.
  const lists = ["173.245.48.0/20", "2400:cb00::/32", "", "<html>Error 1015</html>"];
  const made = read([...lists.filter((one) => new RegExp(pattern).test(one)).map((one) => put.replace("&", one)), header].join("\n"));
  walk(made, "server");
  assert.deepEqual(made.map(({ name, args }) => [name, ...args]), [["set_real_ip_from", "173.245.48.0/20"], ["set_real_ip_from", "2400:cb00::/32"], ["real_ip_header", "CF-Connecting-IP"]]);
});

/* ------------------------------------------------------ the units, the guide */

/** The settings of a unit's [Service] part, each with all its lines. */
function serviceOf(unit: string): Record<string, string[]> {
  const part = (textOf(`deploy/${unit}.service`).split(/^\[Service\]$/m)[1] ?? "").split(/^\[/m)[0] ?? "";
  const settings: Record<string, string[]> = {};
  for (const [, name = "", value = ""] of part.matchAll(/^(\w+)=(.*)$/gm)) (settings[name] ??= []).push(value);
  return settings;
}

test("N06 no two things that run share a user, and no key stands where every user can read it", () => {
  const service = serviceOf("waybill-service");
  const shop = serviceOf("waybill-shop");
  const rent = serviceOf("waybill-rent");
  assert.deepEqual([service.User, service.Group, shop.User, shop.Group], [["waybill"], ["waybill"], ["waybill-shop"], ["waybill-shop"]]);
  assert.deepEqual([rent.User, rent.DynamicUser, rent.StateDirectory], [undefined, ["true"], undefined]);
  for (const unit of [service, shop, rent]) {
    // systemd shows these to anybody who asks.
    for (const line of unit.Environment ?? []) assert.doesNotMatch(line, /SECRET|KEY|\bS[A-Z2-7]{55}\b/, line);
    assert.deepEqual([unit.NoNewPrivileges, unit.ProtectSystem, unit.UMask], [["true"], ["strict"], ["0077"]]);
    assert.equal(unit.MemoryDenyWriteExecute, undefined, "Node does not start with it");
  }
  for (const unit of [service, shop]) {
    assert.deepEqual(unit.StateDirectoryMode, ["0700"]);
    assert.ok(unit.Environment?.includes("WAYBILL_HOST=127.0.0.1"));
  }
  assert.notDeepEqual(service.StateDirectory, shop.StateDirectory);
  assert.deepEqual(service.EnvironmentFile, ["-/etc/waybill/service.env"]);

  const guide = textOf("deploy/README.md");
  for (const user of ["waybill-build", "waybill", "waybill-shop"]) assert.match(guide, new RegExp(`^sudo useradd --system .* ${user}( .*)?$`, "m"), user);
  // Whoever runs what npm brings along owns no key, and it installs without the packages' own programs.
  assert.doesNotMatch(guide, /\bnpm ci\b(?! --ignore-scripts|` runs)/);
  assert.doesNotMatch(guide, /sudo -u waybill\s/);
  assert.match(guide, /22\.24,\s+24\.24 or 26\.15 at least/);
});

test("N07 the guide copies the scripts of a new build before the pages that name them, and takes no old one away under a page", () => {
  const updating = ((textOf("deploy/README.md").split(/^## Updating$/m)[1] ?? "").split("```")[1]?.split("\n") ?? []).map((line) => line.trim());
  const steps = [
    // It ends at the first step that fails: a build that did not finish must not be copied over the site.
    /^sudo -u waybill-build -H sh -ec '$/,
    /^npm run build$/,
    /^rsync -a web\/out\/_next\/ \/srv\/waybill\/site\/_next\/ /,
    /^rsync -a --delete --exclude=\/_next\/ web\/out\/ \/srv\/waybill\/site\/ /,
    /^find \/srv\/waybill\/site\/_next -type f -mtime \+30 -delete /,
    /^' &&$/,
    /^sudo systemctl restart waybill-service &&$/,
  ].map((line) => updating.findIndex((one) => line.test(one)));
  assert.ok(!steps.includes(-1), steps.join(" "));
  assert.deepEqual([...steps].sort((a, b) => a - b), steps);
});

test("N08 the numbers the guide gives for the demo shop are the shop's own", () => {
  const guide = textOf("deploy/README.md").replace(/\s+/g, " ");
  const [hour, day] = ORDERS_ALL;
  for (const words of [
    `${ORDERS_EACH.many} orders a day per visitor, and ${hour?.many} an hour and ${day?.many} a day for all visitors together`,
    `${OUTAGES_EACH.many} orders an hour per visitor, ${OUTAGES_ALL[0]?.many} for all together`,
    `The newest ${LIMITS.keepShipped.toLocaleString("en-US")} are in \`shop-orders.json\``,
    `kept until eight days after its invoice expired, or, when there are ${LIMITS.maxUnpaid.toLocaleString("en-US")} of them`,
    `for two days at least. At ${day?.many} orders a day they cannot fill the book`,
  ]) {
    assert.ok(guide.includes(words), words);
  }
  assert.deepEqual([LIMITS.graceMs, LIMITS.leastGraceMs], [8 * 86_400_000, 2 * 86_400_000]);
});
