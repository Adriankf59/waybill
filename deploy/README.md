# Running Waybill on a server

For a Linux VPS with nginx and systemd. Everything here is for **testnet**:
the contract has not been audited, so do not point it at mainnet.

These are instructions: they say how to set a server up, and nothing about
how a particular one is set up. [`nginx.conf`](nginx.conf) and the unit files
were changed after a security review on 24 December 2026, and that version of
them has not run on a server yet. Each step says how to see that it works.

What runs where:

- The **site** is static files (`web/out`). nginx serves them; no Node.js
  process is involved.
- The **reconciler service** (`npm run service`) is a Node.js process on
  `127.0.0.1:8787`. nginx passes `/api/` to it. It holds the reconciler's key
  and the webhook secrets, and sends webhooks to shops' servers.
- The **demo shop** (`npm run shop`, optional) is a second Node.js process on
  `127.0.0.1:8790`. nginx passes `/shop-api/` to it. It is a shop like any
  other: it holds a checkout key for a vault of its own and is told about
  paid invoices by webhook. Without it the `/shop/` page says that the shop
  is not answering, and everything else works.

The contract itself is not built or uploaded here. The site and the service
create vaults from code that is already on testnet;
[`RELEASE.md`](RELEASE.md) is how a new build gets there and how anyone
checks it.

Never run `npm run dev` on a server. It starts the Next.js development
server and lets webhooks go to local addresses, so anyone with a vault could
make your server send requests to services on its own network.

## 1. Users and folders

A user for each thing that runs, so that one of them broken into does not
hand over the others:

| User | What runs as it | What it can read |
|---|---|---|
| `waybill-build` | Fetching the code, installing its packages, building the site. No service | Nothing that is secret |
| `waybill` | The reconciler service | `/var/lib/waybill`: the reconciler's key and every merchant's webhook secret |
| `waybill-shop` | The demo shop, which answers strangers | `/var/lib/waybill-shop`: its checkout key, its own webhook secret and its orders |

```sh
sudo useradd --system --home-dir /srv/waybill --shell /usr/sbin/nologin waybill-build
sudo useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin waybill
sudo useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin waybill-shop   # with the demo shop
sudo install -d -o waybill-build -g waybill-build -m 755 /srv/waybill /srv/waybill/app /srv/waybill/site
```

`/srv/waybill/app` holds the code and `/srv/waybill/site` the built site, both
readable for every user. The services' state is in `/var/lib/waybill` and
`/var/lib/waybill-shop`, each readable by its own user only.

A server where all of it runs as one user can be changed step by step:
[below](#from-one-user-to-three).

## 2. Code and build

Node.js in the newest release of a line that still gets security fixes: 22.24,
24.24 or 26.15 at least, the security releases of 7 December 2026. (The code
itself runs from 22.12 on.) As the build user:

```sh
sudo -u waybill-build -H sh
cd /srv/waybill/app
git clone https://github.com/Adriankf59/waybill.git .
npm ci --ignore-scripts
npm test
npm run build
rsync -a web/out/ /srv/waybill/site/
exit
```

`--ignore-scripts` keeps the packages from running programs of their own while
they are installed. Going by what is in them, nothing here needs those, and
`npm test` shows whether that holds on your machine.

Leave `NEXT_PUBLIC_WAYBILL_API` and `NEXT_PUBLIC_WAYBILL_SHOP` unset: the pages
then call `/api` and `/shop-api` on their own origin, which nginx passes on.

An upgrade of Node reaches the two services only when they are started again.
What they run now: `sudo readlink /proc/$(systemctl show -p MainPID --value
waybill-service)/exe`, and the same with `waybill-shop`.

## 3. The service

```sh
cd /srv/waybill/app
sudo cp deploy/waybill-service.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now waybill-service
journalctl -u waybill-service -f
```

On first start it makes a testnet account for the reconciler, funds it from
friendbot and saves the key in `/var/lib/waybill/service.json`. The log
should say `Listening on 127.0.0.1:8787, counting clients by X-Real-IP`, and
what it pays at most: `Pays at most 50 XLM in network fees for one settlement,
and 200 for one vault in a day`, and then `For invoices in tokens it does not
know: at most 1 XLM, and 5 in a day`.

**`service.json` holds secrets in plain text**: the reconciler's key, and the
signing secret of every webhook merchants have set. Whoever reads it can sign
"this order is paid" for each of those shops, and can credit a payment to the
wrong invoice of the same vault. systemd makes its folder readable for the
`waybill` user alone (mode 0700); root can read it too. Keep it that way, and
let nothing else run as that user.

It is written as a whole, and the file from before each save is kept beside
it as `service.json.bak`, with the same secrets in it. It also holds, per
webhook, the events that could not be delivered and any gap in what could be
read.

Back it up, encrypted before it leaves the machine:

```sh
sudo cat /var/lib/waybill/service.json | age -r <your public key> > service.json.age
```

Vaults name this reconciler's address: if the key is lost, they stop being
settled until each owner names a new reconciler, and every webhook has to be
set again. After changing the key, delete the copies of the old one.

To change what the service pays, set `WAYBILL_MAX_SETTLE_FEE` and
`WAYBILL_MAX_DAILY_FEES`, in XLM; a value that is not an amount above zero
stops it at its start. When a vault's `lastError` names one of them while
testnet's storage is dear, raise it and restart. On testnet set
`WAYBILL_MAX_SETTLE_FEE=100` and `WAYBILL_MAX_DAILY_FEES=400` from the start:
the dearest honest settlement so far was quoted 47.7 XLM, close to the 50 the
service pays unless told otherwise. The file for them is the
`/etc/waybill/service.env` below, one to a line.

`WAYBILL_MAX_SETTLE_FEE_OTHER` (1) and `WAYBILL_MAX_DAILY_FEES_OTHER` (5) are
the same for invoices in a token the service does not know, any but XLM and
USDC. Left out, they are never above the first two. Such a token's contract has
a say in what a settlement costs, so raise them only for a merchant you trust
who bills in one.

Each settlement also offers 0.01 XLM for its place in a ledger, of which the
network takes a thousandth while there is room. What a vault has cost in a day
is counted by what was offered.

The service takes on vaults only on its own terms, so after a change of
`WAYBILL_FEE_RECIPIENT` or `WAYBILL_FEE_BPS` a vault made before it can stay on
the list and cannot be added to it.

When a shop cannot be told, the log has the first reason, once until a delivery
gets through: `webhook not delivered (…); trying again`. It is a status, `No
answer in time`, `The connection ended without an answer` (a server that
answers with another protocol), `… is not reachable from the internet`, which
also stands for a name without an address, or what the system says of the
connection. A question that the RPC does not answer ends after 20 seconds, and
the pass is tried again.

Next to `service.json`, in `/var/lib/waybill/history/`, the service keeps a
recording of each watched vault's events, because the RPC drops them after
about a week. Receipts and audits of older payments read from it. It also
serves the recordings in the repository's `history/` folder as they are.

To bring a key you already have, put it into a file that only root can read.
systemd reads it before it starts the service:

```sh
sudo install -d -m 700 /etc/waybill
sudo install -m 600 /dev/null /etc/waybill/service.env
sudoedit /etc/waybill/service.env          # WAYBILL_RECONCILER_SECRET=S…
sudo systemctl restart waybill-service
```

Not into an `Environment=` line, neither in the unit nor with
`systemctl edit`: every user of the machine can read those, with
`systemctl show waybill-service -p Environment`.

## 4. The demo shop (optional)

With the reconciler service running, set the shop up once. This makes its
testnet accounts, deploys its vault, names its checkout key and sets its
webhook, which is why it needs your domain:

```sh
sudo install -d -o waybill-shop -g waybill-shop -m 700 /var/lib/waybill-shop
cd /srv/waybill/app
sudo -u waybill-shop env \
  WAYBILL_SHOP_STATE_DIR=/var/lib/waybill-shop \
  WAYBILL_SITE=https://your.domain \
  /usr/bin/node node_modules/tsx/dist/cli.mjs packages/shop/src/serve.ts setup
```

Two files appear in `/var/lib/waybill-shop`. `shop.json` is what the shop's
server runs with: the vault's id, the checkout key and the webhook's signing
secret (a `.bak` beside it is the file from before its last change).
`shop-owner.json` holds the vault owner's and the payout account's keys; the
server never reads it, so move it off the machine once the set-up is done, or
at least out of the shop's reach:

```sh
sudo install -d -m 700 /root/waybill
sudo mv /var/lib/waybill-shop/shop-owner.json /root/waybill/
sudo chown root:root /root/waybill/shop-owner.json
```

Put it back, readable for `waybill-shop`, before running the set-up again.
Then:

```sh
sudo cp deploy/waybill-shop.service /etc/systemd/system/
# replace waybill.example.com in the unit with your domain
sudo systemctl daemon-reload
sudo systemctl enable --now waybill-shop
```

`WAYBILL_SITE` in the unit is the site as visitors have it in the address bar,
`https://` included. Pay links lead there, and the shop takes orders from pages
of that site only: with another name in it, the shop page is told "Orders are
placed from the shop's own page", and the shop's log says which site it was
started for.

The webhook goes to `https://your.domain/shop-api/webhook`, so nginx (next
step) has to be in place before an order can complete.

Running the set-up again changes nothing that is already there. It never puts
another vault under orders that exist: when it cannot read the shop's vault it
stops, and when that vault is gone or names another reconciler it asks for a
folder without orders. A new vault runs the released build
(`PUBLISHED_WASM_HASH`), whatever the service names.

### Storage rent

Testnet charges steeply for contract storage while it holds more than its
target. This timer keeps the shop's vault paid for ahead of time and tops up
the two accounts that pay for its calls, all from the testnet faucet. It
holds no key, and runs as a user that exists only while it does:

```sh
sudo cp deploy/waybill-rent.service deploy/waybill-rent.timer /etc/systemd/system/
# put the vault and the two addresses into the service
sudo systemctl daemon-reload
sudo systemctl enable --now waybill-rent.timer
sudo systemctl start waybill-rent        # and once now
journalctl -u waybill-rent -n 20
```

To look without sending anything, from any machine:
`npm run rent -- --vault C… --account G… --account G…`.

The unit looks after the vault and its code, not after invoices: a paid one is
an entry of its own and runs out within 30 days. To carry the shop's on as
well, add `--invoices all` to the command in the unit.

## 5. nginx and TLS

Get a certificate first (for example `certbot certonly --webroot -w
/var/www/acme -d your.domain`), then:

```sh
sudo cp deploy/nginx.conf /etc/nginx/conf.d/waybill.conf
# replace waybill.example.com with your domain
sudo install -m 640 -o www-data -g adm /dev/null /var/log/nginx/waybill.access.log
sudo nginx -t && sudo systemctl reload nginx
```

A server that already has sites set up with `certbot --nginx` can instead
start from the HTTP part of `nginx.conf` alone and let
`certbot --nginx -d your.domain --redirect` add TLS and the redirect. Where
certbot or you have changed the file since, bring later changes of
`nginx.conf` in by hand and do not copy it over.

`deploy/nginx.conf`:

- serves only `/srv/waybill/site`, never the repository;
- sets the security headers the site needs (`Content-Security-Policy`,
  `Strict-Transport-Security`, `X-Content-Type-Options`, `Referrer-Policy`,
  `Permissions-Policy`). `frame-ancestors 'none'` keeps the pay page out of
  other sites' frames. What these headers do not stop is in
  [SECURITY.md](../SECURITY.md#what-is-still-open);
- lets browsers and Cloudflare keep the scripts for a year, but no answer that
  one is missing, and has pages asked for again each time. A "not found" that
  is kept would leave the next build without its scripts, and the names of
  those are known to whoever builds this repository;
- limits `/api/` and `/shop-api/` to 10 requests a second per client, their
  writes (registering a vault, setting a webhook, placing an order) to 30 a
  minute, and each client to 60 requests at a time. An IPv6 client counts per
  /64, as in the services;
- sets `X-Real-IP` itself, which the services use to count clients;
- writes a log without order ids, queries or the address a visitor came from.
  An order's id is all it takes to fetch the order's file, and a pay link has
  the invoice's text in its query. The error log cannot be told to leave them
  out: it still names a request in full when something goes wrong with it.

### Behind Cloudflare

**Visitors' addresses.** nginx then sees Cloudflare's address, and the
visitor's in the header `CF-Connecting-IP`. It believes that header only from
the addresses named with `set_real_ip_from`; without any it ignores it, and all
who come through one address of Cloudflare's share the limits of one visitor.
Name Cloudflare's own ranges and nothing wider: with `0.0.0.0/0`, whoever
reaches the server directly can put any address into the header, and no limit
holds them.

```sh
{ for list in ips-v4 ips-v6; do curl -fsS "https://www.cloudflare.com/$list"; echo; done |
    sed -n 's|^[0-9a-f.:]*/[0-9]*$|set_real_ip_from &;|p'
  echo 'real_ip_header CF-Connecting-IP;'
} | sudo tee /etc/nginx/cloudflare-real-ip.conf
```

Read the file before you load it (22 ranges and the header on 24 December
2026). Then take the `# ` off the line
`include /etc/nginx/cloudflare-real-ip.conf;` in this site's 443 block and
load it:

```sh
sudo nginx -t && sudo systemctl reload nginx
```

There it holds for this site alone; in `conf.d` the file would hold for every
site of this nginx. Where one with the same lines is in `conf.d` already
(`grep -rn 'set_real_ip_from\|real_ip_header' /etc/nginx/` finds it), this site
is covered and the line can stay off.

Then open the site and look at `/var/log/nginx/waybill.access.log`: the address
in it has to be yours and none of Cloudflare's. The shop's log shows it as
well: each order ends with `counted for a visitor from 203.0.113.0/24`, and
orders from two networks have to name two.

**The certificate, without giving the server's address away.** A DNS record
that was *DNS only* for an hour stays in archives of DNS answers for good, and
whoever has the address can go around Cloudflare. So create the record proxied
from the start, and get the certificate in a way that needs no public record:
certbot's DNS challenge (`certbot certonly --dns-cloudflare`, with a token for
this zone alone), or an Origin CA certificate from Cloudflare (SSL/TLS, Origin
Server), which only Cloudflare trusts. Set the encryption mode to *Full
(strict)*.

**TLS versions.** `ssl_protocols` in `nginx.conf` is for the way from
Cloudflare to this server. What visitors may use is Cloudflare's setting:
SSL/TLS, Edge Certificates, Minimum TLS Version, 1.2. It holds for every site
of the domain.

**The cache.** If an earlier version of `nginx.conf` ran here, empty
Cloudflare's cache once the new one is loaded: Caching, Configuration, Purge
Everything. The old one let it keep "not found" for a missing script for a
year, and what was kept before stays until then.

**Web Analytics.** With it on, also allow its script (see the comment in
`nginx.conf`).

#### Only through Cloudflare

Whoever knows the server's address can ask it directly, past everything
Cloudflare does. Authenticated Origin Pulls ends that for this site and leaves
the others on the machine alone: nginx then answers only who shows a
certificate of Cloudflare's. In this order, or every visitor gets an error:

1. In Cloudflare, SSL/TLS mode *Full (strict)*.
2. On a server with several sites, nginx has to be new enough that a resumed
   session cannot skip the check (CVE-2025-23419): on Ubuntu 24.04
   `1.24.0-2ubuntu7.3` or newer (`dpkg -s nginx | grep Version`).
3. Fetch the certificate to check against:

   ```sh
   sudo curl -fsSo /etc/nginx/cloudflare-origin-pull-ca.pem \
     https://developers.cloudflare.com/ssl/static/authenticated_origin_pull_ca.pem
   ```

   Every customer of Cloudflare's shares that one, so it proves "through
   Cloudflare" and not "through your account". A certificate of your own,
   uploaded for the zone or the hostname, proves both
   ([Cloudflare's guide](https://developers.cloudflare.com/ssl/origin-configuration/authenticated-origin-pull/)).
4. In the 443 block of `nginx.conf` take the `#` from both lines, with
   `ssl_verify_client optional;` for now, and add `$ssl_client_verify` to the
   end of `log_format waybill`. Reload.
5. In Cloudflare, SSL/TLS, Origin Server, switch Authenticated Origin Pulls on
   (*Global* is the switch for the certificate all customers share).
6. When every new line of the log ends in `SUCCESS`, change `optional` to `on`,
   take the variable out of the log format, and reload.
7. From another machine,
   `curl -sI --resolve your.domain:443:<the server's address> https://your.domain/`
   has to answer 400 now, and the site has to open as before.

The shop's own webhooks go to the public name, and so through Cloudflare too.

## 6. Firewall

Only SSH, HTTP and HTTPS from outside:

```sh
sudo ufw default deny incoming
sudo ufw allow OpenSSH
sudo ufw allow 80,443/tcp
sudo ufw enable
```

The services listen on `127.0.0.1` anyway; this also covers anything else
running on the machine. On one that has other things to do, look first at what
is in use (`sudo ss -ltnp`): the last line closes every other port at once.

## Updating

```sh
sudo -u waybill-build -H sh -ec '
  cd /srv/waybill/app
  git pull --ff-only
  npm ci --ignore-scripts
  npm test
  npm run build
  rsync -a web/out/_next/ /srv/waybill/site/_next/                  # the new scripts; nothing is removed
  rsync -a --delete --exclude=/_next/ web/out/ /srv/waybill/site/   # then the pages that name them
  find /srv/waybill/site/_next -type f -mtime +30 -delete           # scripts no build has made for a month
' &&
  sudo systemctl restart waybill-service &&
  sudo systemctl restart waybill-shop    # if you run the demo shop
```

Back up both state folders first. The version of 24 December 2026 adds a field
to `service.json` (`unusedSince`), can name the end of a ledger as a webhook's
checkpoint, and reads the shop's books as they are; the version before it
reads both files again, so going back is safe as long as no order has moved to
`shop-shipped/`, a folder it does not know. Look at the list under `vaults` in
`service.json` too: every vault on it stays watched, whatever it runs. To drop
one, stop the service, take its id out of `vaults` and `webhooks`, and start it
again.

The commands stop at the first step that fails, before anything on the site has
changed if that is the build. The order matters: a page must not be there before
the scripts it names, and a page that somebody has open still needs its old
ones.
An update changes neither `/etc/nginx` nor `/etc/systemd`: when `git log -p
deploy/` shows a change you want, bring it over by hand and try it.

A restart ends the service at once, also in the middle of a settlement or a
webhook. Nothing is lost by that: the new one reads each vault again, and a
shop can hear of the same payment twice, which it has to be ready for anyway.

### Trying a unit

A line in a unit that keeps the service from starting is an outage. After
copying a changed one:

```sh
systemd-analyze verify /etc/systemd/system/waybill-service.service
sudo systemctl daemon-reload
sudo systemctl restart waybill-service && sleep 10 && systemctl is-active waybill-service
curl -s http://127.0.0.1:8787/api/info | head -c 120; echo
journalctl -u waybill-service -n 30 --no-pager
```

For the shop, ask `http://127.0.0.1:8790/shop-api/catalog`; for the rent job,
`sudo systemctl start waybill-rent` and its log. Then place one order in the
shop and see it shipped: only that uses every part. To try a single line,
`sudo systemctl edit --runtime waybill-service` puts it into a file that is
gone after the next boot. Do not go back with `systemctl revert`, which also
removes the drop-ins you need. `systemd-analyze security waybill-service` gives
a score, to compare with the one from before.

### From one user to three

Until 24 December 2026 this guide had one user, `waybill`, for the build, the
reconciler service and the shop. Such a server works, but the shop's process
and everything `npm ci` runs can read the reconciler's key. One step at a time,
each with its own check:

```sh
# 1. The build. The services only read the code, so nothing is restarted.
sudo useradd --system --home-dir /srv/waybill --shell /usr/sbin/nologin waybill-build
sudo chown -R waybill-build:waybill-build /srv/waybill
sudo -u nobody test -r /srv/waybill/app/package.json || echo "the code is not readable for the services"

# 2. The shop. systemd hands its state folder over to the new user when it starts.
sudo useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin waybill-shop
sudo cp /srv/waybill/app/deploy/waybill-shop.service /etc/systemd/system/   # and your domain in it
sudo systemctl daemon-reload && sudo systemctl restart waybill-shop
curl -s http://127.0.0.1:8790/shop-api/catalog | head -c 80; echo

# 3. Who can read what now
sudo stat -c '%U %a %n' /var/lib/waybill /var/lib/waybill-shop*
```

A drop-in that names another state folder for the shop goes on working. To go
back, put `User=waybill` and `Group=waybill` into the unit again and restart it.

## What the service does to protect itself

- It listens on `127.0.0.1` unless `WAYBILL_HOST` names another address, and on
  port 8787 unless `PORT` names another. Set and empty is the same as not set.
- It signs and pays for what it settles, so it takes on only a vault that runs
  the published build, names this reconciler, and pays this service's fee to
  its fee account. A settlement that would cost more than 50 XLM in network
  fees waits, and so does a vault whose settlements have cost 200 XLM within a
  day (`WAYBILL_MAX_SETTLE_FEE`, `WAYBILL_MAX_DAILY_FEES`). For invoices in a
  token it does not know that is 1 XLM and 5 (`WAYBILL_MAX_SETTLE_FEE_OTHER`,
  `WAYBILL_MAX_DAILY_FEES_OTHER`).
- One vault cannot take all its time or its memory: a vault gets three
  settlements a turn, and is read about ten thousand events at a time. What
  somebody with many vaults can still hold up is in
  [docs/limits.md](../docs/limits.md#the-service).
- It watches 200 vaults at most (`WAYBILL_MAX_VAULTS`), and says in its log
  when it turns one away. One client can add ten a day, and a vault that has had
  no invoice, checkout key or webhook for a day gives its place back.
- Registering a vault, asking for a webhook challenge and setting a webhook
  count against 20 requests a minute per client (an IPv6 client counts per
  /64). Reads are answered from memory and are not counted.
- Webhook challenges are signed values that expire after five minutes; handing
  them out stores nothing, so asking for many fills nothing up.
- Webhooks go only to public `https` addresses, checked again at the moment of
  connecting, without following redirects. The names are asked of the name
  servers in `/etc/resolv.conf`; one that stands only in `/etc/hosts` is not
  found. Each try has five seconds in all, and they are sent beside the
  settlements, so a slow shop delays nobody's payment.
- Clients get 10 seconds to send their headers and 15 for the whole request.
- Errors from the network or the RPC are logged, not sent back.
- It answers a page of any site, on purpose: the dashboard can be served from
  another host than the service (`NEXT_PUBLIC_WAYBILL_API`). There are no
  accounts and no cookies, what it tells is public, and setting a webhook takes
  the signature of the vault's owner. What a page elsewhere can do is use up
  its own visitors' 20 requests a minute.

## What the demo shop does to protect itself

- It listens on `127.0.0.1` unless `WAYBILL_HOST` says otherwise, and on port
  8790 unless `WAYBILL_SHOP_PORT` does.
- Every order is a transaction the shop pays for, so orders have limits: 6
  requests a minute per client, 30 orders a day per visitor, and 240 an hour
  and 500 a day for all visitors together. At most 8 wait for their invoice at
  once. The outage switch has its own: 8 orders an hour per visitor, 40 for all
  together.
- No visitor can use up what all of them share. A request is read and checked
  before it counts, and the last quarter of each shared limit goes only to
  visitors who have had none within that hour or day. A visitor is an IPv4
  address, or the /48 of an IPv6 one, which is the most that one home or office
  is given; for the limits of a minute it is the /64. Who had what is kept in
  memory, so a restart forgets it, but not how many orders the day has had.
- When a limit turns people away the log says which, once a minute at most:
  `Turned away: an order: …`. If it says that nobody gets one, someone with
  hundreds of addresses is at it. No limit here tells those from visitors:
  that is for a rate limiting rule on `/shop-api/orders` in Cloudflare.
- It ships an order only on a webhook whose signature checks out, that is at
  most five minutes old, and that names the shop's vault and the order's
  invoice, asset and amount. The buyer's browser cannot mark an order paid.
- In a browser only pages of `WAYBILL_SITE` can place an order or press an
  order's outage switch. A page elsewhere could otherwise order through its
  visitors, from their addresses.
- An order's id is 128 random bits and is the buyer's only key to it. The log
  has its first eight digits, and the network the order was counted for: the
  /24 of an IPv4 visitor or the /48 of an IPv6 one, never a whole address.
- It answers a webhook 2xx only once the event is on disk, and 503 when it
  could not store it. Its state is `shop-orders.json` and `shop-inbox.json`
  in its state folder, each written as a whole with the previous one kept as
  `.bak`. If either does not read, the service does not start: repair it or
  put the `.bak` in its place, which goes back by one save.
- It never drops a paid order. The newest 1,000 are in `shop-orders.json`, and
  older ones in `shop-shipped/`, a file for each.
- An unpaid order is kept until eight days after its invoice expired, or, when
  there are 3,000 of them, until there is need for its place, but for two days
  at least. At 500 orders a day they cannot fill the book. Run one shop process
  per state folder.
- The file it ships is built from values it has checked, and is sent with a
  policy that lets it run nothing when opened.

## Checks after deploying

```sh
S=https://your.domain
curl -sI $S/ | grep -iE 'content-security-policy|cache-control'                  # the policy, and no-cache
curl -sI $S/_next/static/none-$(date +%s).js | grep -iE '^HTTP|cache-control'    # 404 and no-store
curl -s $S/api/info
curl -s $S/shop-api/catalog                                                      # with the demo shop
ss -ltnp | grep -E ':(8787|8790)\b'                                              # 127.0.0.1 only
sudo tail -n 5 /var/log/nginx/waybill.access.log                                 # your own address
systemctl show waybill-service -p Environment                                    # no key in it
sudo find /var/lib/waybill* -name '*.json*' -perm /o+r -not -path '*/history/*'  # prints nothing
```

Then open `/dashboard/`, pick the testnet demo wallet and deploy a vault, and
place one order in the shop.
