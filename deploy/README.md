# Running Waybill on a server

For a Linux VPS with nginx and systemd. Everything here is for **testnet**:
the contract has not been audited, so do not point it at mainnet.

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

## 1. A user and folders

```sh
sudo useradd --system --home-dir /srv/waybill --shell /usr/sbin/nologin waybill
sudo mkdir -p /srv/waybill/app /srv/waybill/site
sudo chown -R waybill:waybill /srv/waybill
```

`/srv/waybill/app` holds the code, `/srv/waybill/site` the built site. The
service keeps its state in `/var/lib/waybill`, which systemd creates readable
by that user only.

## 2. Code and build

Node.js 22.12 or newer. As the `waybill` user:

```sh
cd /srv/waybill/app
git clone https://github.com/Adriankf59/waybill.git .
npm ci
npm run build
rsync -a --delete web/out/ /srv/waybill/site/
```

Leave `NEXT_PUBLIC_WAYBILL_API` unset: the pages then call `/api` on their
own origin, which nginx passes to the service.

## 3. The service

```sh
sudo cp deploy/waybill-service.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now waybill-service
journalctl -u waybill-service -f
```

On first start it makes a testnet account for the reconciler, funds it from
friendbot and saves the key in `/var/lib/waybill/service.json`. The log
should say `Listening on 127.0.0.1:8787, counting clients by X-Real-IP`.

Next to it, in `/var/lib/waybill/history/`, the service keeps a recording of
each watched vault's events, because the RPC drops them after about a week.
Receipts and audits of older payments read from it. It also serves the
recordings in the repository's `history/` folder as they are.

`service.json` is written as a whole, and the file from before each save is
kept beside it as `service.json.bak`. It also holds, per webhook, the events
that could not be delivered and any gap in what could be read.

Back `service.json` up somewhere safe. Vaults name this reconciler's address: if
the key is lost, they stop being settled until each owner names a new
reconciler, and every webhook has to be set again.

To bring a key you already have, set `WAYBILL_RECONCILER_SECRET` with
`systemctl edit waybill-service` instead of putting it in the unit file.

## 4. The demo shop (optional)

With the reconciler service running, set the shop up once. This makes its
testnet accounts, deploys its vault, names its checkout key and sets its
webhook, which is why it needs your domain:

```sh
sudo install -d -o waybill -g waybill -m 700 /var/lib/waybill-shop
sudo -u waybill env \
  WAYBILL_SHOP_STATE_DIR=/var/lib/waybill-shop \
  WAYBILL_SITE=https://your.domain \
  /usr/bin/node node_modules/tsx/dist/cli.mjs packages/shop/src/serve.ts setup
```

Two files appear in `/var/lib/waybill-shop`. `shop.json` is what the shop's
server runs with: the vault's id, the checkout key and the webhook's signing
secret. `shop-owner.json` holds the vault owner's and the payout account's
keys; the server never reads it, so move it off the machine once the set-up
is done, or at least out of the shop's reach:

```sh
sudo install -d -m 700 /root/waybill
sudo mv /var/lib/waybill-shop/shop-owner.json /root/waybill/
sudo chown root:root /root/waybill/shop-owner.json
```

Put it back before running the set-up again. Then:

```sh
sudo cp deploy/waybill-shop.service /etc/systemd/system/
# replace waybill.example.com in the unit with your domain
sudo systemctl daemon-reload
sudo systemctl enable --now waybill-shop
```

The webhook goes to `https://your.domain/shop-api/webhook`, so nginx (next
step) has to be in place before an order can complete. Running the set-up
again changes nothing that is already there.

### Storage rent

Testnet charges steeply for contract storage while it holds more than its
target. This timer keeps the shop's vault paid for ahead of time and tops up
the two accounts that pay for its calls, all from the testnet faucet. It
holds no key:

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

## 5. nginx and TLS

Get a certificate first (for example `certbot certonly --webroot -w
/var/www/acme -d your.domain`), then:

If the domain is on Cloudflare, create the DNS record as *DNS only* until the
certificate is issued, then turn the proxy on if you want it. Real client
addresses then come from `CF-Connecting-IP`, which nginx's `real_ip_header`
must be set to; otherwise every client looks like a Cloudflare address to the
rate limits. With Cloudflare Web Analytics on, also allow its script (see the
comment in `nginx.conf`).

A server that already has sites set up with `certbot --nginx` can instead
start from the HTTP part of `nginx.conf` alone and let
`certbot --nginx -d your.domain --redirect` add TLS and the redirect.

```sh
sudo cp deploy/nginx.conf /etc/nginx/conf.d/waybill.conf
# replace waybill.example.com with your domain
sudo nginx -t && sudo systemctl reload nginx
```

`deploy/nginx.conf`:

- serves only `/srv/waybill/site`, never the repository;
- sets the security headers the site needs (`Content-Security-Policy`,
  `Strict-Transport-Security`, `X-Content-Type-Options`, `Referrer-Policy`,
  `Permissions-Policy`). `frame-ancestors 'none'` keeps the pay page out of
  other sites' frames;
- limits `/api/` and `/shop-api/` to 10 requests a second per client, and
  their writes (registering a vault, setting a webhook, placing an order) to
  30 a minute;
- sets `X-Real-IP` itself, which the service uses to count clients.

## 6. Firewall

Only SSH, HTTP and HTTPS from outside:

```sh
sudo ufw default deny incoming
sudo ufw allow OpenSSH
sudo ufw allow 80,443/tcp
sudo ufw enable
```

The service listens on `127.0.0.1` anyway; this also covers anything else
running on the machine.

## Updating

```sh
cd /srv/waybill/app && git pull && npm ci && npm run build
rsync -a --delete web/out/ /srv/waybill/site/
sudo systemctl restart waybill-service
sudo systemctl restart waybill-shop    # if you run the demo shop
```

## What the service does to protect itself

- It listens on `127.0.0.1` unless `WAYBILL_HOST` says otherwise.
- Registering a vault, asking for a webhook challenge and setting a webhook
  count against 20 requests a minute per client (an IPv6 client counts per
  /64). Reads are answered from memory and are not counted.
- Webhook challenges are signed values that expire after five minutes; handing
  them out stores nothing, so asking for many fills nothing up.
- Webhooks go only to public `https` addresses, checked again at the moment of
  connecting, without following redirects.
- Clients get 10 seconds to send their headers and 15 for the whole request.
- Errors from the network or the RPC are logged, not sent back.

## What the demo shop does to protect itself

- It listens on `127.0.0.1` unless `WAYBILL_HOST` says otherwise.
- Every order is a transaction the shop pays for, so orders count against 6 a
  minute per client and 240 an hour for everyone together, and at most 8 wait
  for their invoice at once.
- It ships an order only on a webhook whose signature checks out, that is at
  most five minutes old, and that names the shop's vault and the order's
  invoice, asset and amount. The buyer's browser cannot mark an order paid.
- An order's id is 128 random bits and is the buyer's only key to it.
- It answers a webhook 2xx only once the event is on disk, and 503 when it
  could not store it. Its state is `shop-orders.json` and `shop-inbox.json`
  in its state folder, each written as a whole with the previous one kept as
  `.bak`. If either does not read, the service does not start: repair it or
  put the `.bak` in its place, which goes back by one save.
- It never drops a paid order, nor an unpaid one until eight days after its
  invoice expired. Past 5,000 orders it takes no new ones. Run one shop
  process per state folder.
- The file it ships is built from values it has checked, and is sent with a
  policy that lets it run nothing when opened.

## Checks after deploying

```sh
curl -sI https://your.domain/ | grep -i content-security-policy
curl -s https://your.domain/api/info
ss -ltnp | grep 8787        # should show 127.0.0.1:8787 only
curl -s https://your.domain/shop-api/catalog   # with the demo shop
```

Then open `/dashboard/`, pick the testnet demo wallet and deploy a vault.
