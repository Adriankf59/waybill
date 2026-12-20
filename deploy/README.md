# Running Waybill on a server

For a Linux VPS with nginx and systemd. Everything here is for **testnet**:
the contract has not been audited, so do not point it at mainnet.

What runs where:

- The **site** is static files (`web/out`). nginx serves them; no Node.js
  process is involved.
- The **reconciler service** (`npm run service`) is a Node.js process on
  `127.0.0.1:8787`. nginx passes `/api/` to it. It holds the reconciler's key
  and the webhook secrets, and sends webhooks to shops' servers.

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

Node.js 20 or newer. As the `waybill` user:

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

Back that file up somewhere safe. Vaults name this reconciler's address: if
the key is lost, they stop being settled until each owner names a new
reconciler, and every webhook has to be set again.

To bring a key you already have, set `WAYBILL_RECONCILER_SECRET` with
`systemctl edit waybill-service` instead of putting it in the unit file.

## 4. nginx and TLS

Get a certificate first (for example `certbot certonly --webroot -w
/var/www/acme -d your.domain`), then:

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
- limits `/api/` to 10 requests a second per client, and registering a vault
  or setting a webhook to 30 a minute;
- sets `X-Real-IP` itself, which the service uses to count clients.

## 5. Firewall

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
If the domain is on Cloudflare, create the DNS record as *DNS only* until the
certificate is issued, then turn the proxy on if you want it. Real client
addresses then come from `CF-Connecting-IP`, which nginx's `real_ip_header`
must be set to; otherwise every client looks like a Cloudflare address to the
rate limits. With Cloudflare Web Analytics on, also allow its script (see the
comment in `nginx.conf`).

A server that already has sites set up with `certbot --nginx` can instead
start from the HTTP part of `nginx.conf` alone and let
`certbot --nginx -d your.domain --redirect` add TLS and the redirect.

sudo systemctl restart waybill-service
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

## Checks after deploying

```sh
curl -sI https://your.domain/ | grep -i content-security-policy
curl -s https://your.domain/api/info
ss -ltnp | grep 8787        # should show 127.0.0.1:8787 only
```

Then open `/dashboard/`, pick the testnet demo wallet and deploy a vault.
