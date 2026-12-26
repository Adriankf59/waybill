// The integration guide, in English and Indonesian.
//
// Prose only. Code samples are named here and loaded from `examples/`, the
// same files that are run against testnet, so the page cannot drift from code
// that works. The playground's are the files in `examples/integration/`, run
// by a test against a vault made of fixtures, and its payloads come from a
// recording of that run. In text, `x` is code, **x** is strong, [label](href)
// is a link.
import type { Language } from "./strings.ts";

export type CodeKey =
  | "setup"
  | "button"
  | "address"
  | "status"
  | "wait"
  | "webhook"
  | "recover"
  | "event"
  | "create"
  | "checkout"
  | "orders"
  | "runIntegration"
  | "step1"
  | "step2"
  | "step3"
  | "step4"
  | "step5"
  | "step6"
  | "step7"
  | "checkoutAnswer"
  | "deliveryNormal"
  | "deliveryDuplicate"
  | "storedOrder";

/**
 * The samples that are files, by the name the guide calls them and their
 * path under `examples/`. The page reads each when the site is built, and a
 * test runs the same files, so what a reader copies is what was tested.
 */
export const EXAMPLE_FILES = {
  address: "deposit-address.ts",
  status: "check-invoice.ts",
  wait: "wait-for-payment.ts",
  webhook: "webhook-receiver.ts",
  recover: "recover-from-ledger.ts",
  create: "create-invoice.ts",
  checkout: "checkout-server.ts",
  step1: "integration/1-create-invoice.ts",
  step2: "integration/2-checkout-link.ts",
  step3: "integration/3-receive-webhook.ts",
  step4: "integration/4-verify-signature.ts",
  step5: "integration/5-deduplicate.ts",
  step6: "integration/6-grant-entitlement.ts",
  step7: "integration/7-confirm-fulfilment.ts",
} as const satisfies Partial<Record<CodeKey, string>>;

export type ExampleKey = keyof typeof EXAMPLE_FILES;

export type Block =
  | { p: string }
  | { h3: string }
  | { code: CodeKey }
  | { note: string; warn?: boolean }
  | { list: string[]; ordered?: boolean }
  | { table: { head: [string, string]; rows: [string, string][] } }
  /** The recorded run of the integration example, sent one request at a time. */
  | { replay: true };

export interface Section {
  id: string;
  title: string;
  blocks: Block[];
}

export interface Guide {
  title: string;
  lede: string;
  contents: string;
  copy: string;
  sections: Section[];
}

export const GUIDE: Record<Language, Guide> = {
  en: {
    title: "Integrate Waybill",
    lede: "Take payments through your own vault, from a link you paste into a chat to an address on your own checkout page. Everything here runs on Stellar testnet.",
    contents: "On this page",
    copy: "Copy",
    sections: [
      {
        id: "start",
        title: "Before you start",
        blocks: [
          {
            p: "To see the whole flow before reading on, open the [integration playground](#playground): an order from its invoice to its fulfilment, one request at a time, with no wallet.",
          },
          {
            p: "Then you need a vault. Deploy one from the [dashboard](/dashboard/?new), and note its ID: it starts with `C` and is 56 characters long. One that has no invoice, no checkout key and no webhook after a day is no longer watched; opening it in the dashboard brings it back.",
          },
          {
            p: "The code on this page uses Waybill's TypeScript SDK. Every sample that is a file is in the repository's `examples/` and runs as it is, so begin with a clone. The last line here reads an invoice from testnet:",
          },
          { code: "setup" },
          {
            note: "Amounts are whole numbers in the asset's smallest unit. XLM has seven decimals, so 1 XLM is `10000000`.",
          },
        ],
      },
      {
        id: "link",
        title: "Pay links, no code",
        blocks: [
          {
            p: "Create an invoice in the dashboard and choose **Copy pay link**. Send the link to your customer, or put it behind a button on your site:",
          },
          { code: "button" },
          {
            p: "The customer pays on the Waybill pay page with a wallet or by scanning the QR code. The invoice turns to Paid in your dashboard by itself.",
          },
          {
            table: {
              head: ["Parameter", "Meaning"],
              rows: [
                ["`vault`", "The vault's contract ID."],
                ["`id`", "The invoice number."],
                [
                  "`d`",
                  "Your business name and the description, encoded. Optional. The pay page shows them only when they match the hash stored in the vault, so an edited link cannot show false text. The name can have up to 80 characters and the description up to 200, on one line and without control or bidirectional characters. Otherwise the page shows the vault owner's address in place of the name.",
                ],
              ],
            },
          },
        ],
      },
      {
        id: "address",
        title: "A deposit address for your own checkout",
        blocks: [
          {
            p: "Every invoice has its own deposit address: the vault's ID with the invoice number packed into it. It starts with `W`. The address is computed, not fetched, so this works offline.",
          },
          { code: "address" },
          {
            p: "Show the address, or a QR code of it, on your own page. The customer sends an ordinary transfer of the invoice's asset to it. There is no memo to fill in and no contract to call.",
          },
          {
            p: "A customer can also pay in parts. A part under a tenth of the invoice is not counted, unless it covers all that is left to pay, so tell your customers not to try the address with a small amount first. Waybill's own pay page says so under the address.",
          },
          {
            note: "The customer's wallet or exchange has to support sending to `W` contract addresses. Tokens that arrive by `mint` or `transfer_from` carry no invoice number and stay in the vault as unallocated funds.",
          },
        ],
      },
      {
        id: "status",
        title: "Check an invoice",
        blocks: [
          { p: "Reading needs no key and no account. Anyone can read any vault." },
          { code: "status" },
          {
            table: {
              head: ["Status", "Meaning"],
              rows: [
                ["`Open`", "Nothing is held for the invoice."],
                ["`Partial`", "Some funds are held, less than the amount due."],
                ["`Paid`", "Covered, and released to the payout address."],
                ["`Cancelled`", "Closed by the owner. Funds held, if any, wait for a refund."],
                ["`Refunded`", "Cancelled, and everything held was sent back."],
              ],
            },
          },
        ],
      },
      {
        id: "wait",
        title: "Know when an invoice is paid",
        blocks: [
          {
            p: "Set a **webhook** and the reconciler service tells your server. In the dashboard, open **Webhook** at the bottom of the page, enter an address on your server, and save with the owner wallet. Your wallet signs the request; nothing is sent to the network. The dashboard then shows a signing secret, once.",
          },
          { p: "Every paid invoice becomes one POST with a JSON body:" },
          { code: "event" },
          {
            p: "The `Waybill-Signature` header holds a time and an HMAC-SHA256 of the time and the body under your secret. Check it before believing the body: `verifyWebhook` gives you the event, or null when it is not to be believed. This server uses it, and ignores an event it has already handled:",
          },
          { code: "webhook" },
          {
            list: [
              "A delivery is repeated until your server answers with a 2xx status, waiting longer each time. The same event can therefore arrive twice: tell by its `id`.",
              "Amounts are text, in the asset's smallest unit. `amount` is what the invoice asked for; `net` went to your payout address and `fee` to the fee account.",
              "The address must start with `https://` and be reachable from the internet. The server above speaks http and listens on its own machine only (`WAYBILL_HOST` sets another address), so a proxy with a certificate stands in front of it. A service you run yourself with `npm run dev` also accepts a local address.",
              "Only the vault's owner can set or remove the webhook. The owner has to be a plain account (an address starting with `G`) for which its own key signs alone, without a second signer.",
            ],
          },
          { h3: "Catch up after an outage" },
          {
            p: "The webhook is the ledger's own event, brought over. So a shop that was down can also read what it missed by itself: `paidSince` asks an RPC which of your vault's invoices were paid after your last checkpoint. It needs no key and no server of Waybill's, and gives the same events, with the same `id`. Use an RPC you trust: it is believed about the events and about the vault alike. This shop reads them when it starts, then takes webhooks, and both lead to one function:",
          },
          { code: "recover" },
          {
            p: "The RPC keeps about seven days of events. After a longer outage `gap` names the ledgers nobody could show: ask the vault about the orders still open from then. In the terminal, `npm run recover -- --vault <vault ID>` prints the same list for any vault. With `--after <checkpoint>` it prints only what was paid since, and ends with exit code 1 when an order may be missing.",
          },
          { h3: "Without a server" },
          {
            p: "Without a server to receive webhooks, ask the vault every few seconds and act when the status is `Paid`.",
          },
          { code: "wait" },
          {
            p: "An invoice shows as Paid a few seconds after the transfer, once the reconciler has reported it. The vault releases the funds in that same step, so Paid means the money is already at your payout address. If that address cannot take the asset, for want of a trustline say, the payment waits, and the ones after it behind it, until it can. The dashboard says so.",
          },
        ],
      },
      {
        id: "create",
        title: "Create invoices from code",
        blocks: [
          {
            p: "Creating an invoice is signed by the vault's owner. This script signs with the owner's secret key and prints a pay link that the pay page accepts.",
          },
          { code: "create" },
          {
            warn: true,
            note: "Run this only where the owner key is safe, such as your own machine. Do not put the owner key on a web server: the same key can refund and withdraw. For a shop's checkout, use a checkout key instead, described next.",
          },
        ],
      },
      {
        id: "checkout",
        title: "Invoices at checkout",
        blocks: [
          {
            p: "Give your shop's server a **checkout key**: an address that may open invoices for your vault and nothing else. It cannot refund, withdraw, or change where money goes, and every invoice it opens still pays out to your payout address. If the key leaks, no funds can be moved with it.",
          },
          {
            ordered: true,
            list: [
              "Make a new Stellar account just for this, and fund it with a little XLM for fees.",
              "In the dashboard, open **Checkout key** at the bottom of the page, paste that account's address, and save.",
              "Start the server below with that account's secret key.",
            ],
          },
          { code: "checkout" },
          { p: "Your shop creates an order and checks on it over HTTP:" },
          { code: "orders" },
          {
            p: "An order names a product, never a price: the prices are in the server, so a caller cannot choose what to pay. The server has no login and listens on its own machine only, on port 8792 (`WAYBILL_HOST` and `PORT` set others), so run it behind your shop's own backend, which keeps the invoice number with its order.",
          },
          {
            p: "The owner can replace or remove the checkout key at any time from the same dialog. A removed key stops working at once.",
          },
          {
            note: "Invoices opened by the server show in the dashboard without a description, because the text stays with whoever created it. Vaults deployed before this role existed do not have it: deploy a new vault to use a checkout key.",
          },
        ],
      },
      {
        id: "playground",
        title: "Integration playground",
        blocks: [
          {
            p: "The whole way from an order to a fulfilled one, in seven steps. Each code block below is a file in `examples/integration/`, read when this site is built, and the tests run those same files against the service's own delivery engine. Run all seven on your machine:",
          },
          { code: "runIntegration" },
          {
            note: "This is a simulation. The vault is made of fixtures, so it needs no wallet, no key and no network, and nothing in it is a payment. What is real is the code on both sides: the seven files as the shop, and the service's delivery engine and signature as Waybill. The seven files have been run against this fixture, not against testnet.",
          },
          { h3: "Replay: one paid invoice, four requests" },
          {
            p: "The run above, recorded. Send its requests one at a time and watch what the shop's server answers and what it has on disk. The replay sends no request and asks for no secret.",
          },
          { replay: true },
          { h3: "1. Create an invoice" },
          {
            p: "The shop's server opens an invoice with its **checkout key**, the key from [Invoices at checkout](#checkout). `Vault.issueInvoice` is the call the demo shop makes on testnet; in the simulation a fixture answers it.",
          },
          { code: "step1" },
          { h3: "2. Generate the checkout link" },
          {
            p: "Give the customer the invoice's own deposit address, a link to the pay page, or both. The address is computed from the vault's ID and the invoice number, so this step reads nothing.",
          },
          { code: "step2" },
          { p: "In the recorded run it returned:" },
          { code: "checkoutAnswer" },
          { h3: "3. Receive the payment notification" },
          {
            p: "When the invoice is paid, the service POSTs one event to your webhook address. Read the body as text, with a limit, and keep it as it arrived. Parse it only after the signature in step 4 has checked out, and check every field's shape: some of them end up in what you ship.",
          },
          { code: "step3" },
          { p: "The delivery that got through in the recorded run:" },
          { code: "deliveryNormal" },
          {
            warn: true,
            note: "This payload is sanitized and cannot be used to check a real signature. The signature and the secret are not published, `payout` and `tx` are left out because a simulation has no true value for them, and the time is the simulation's clock. To see a signature check out, run the command above: it signs with a secret made for that run.",
          },
          { h3: "4. Validate the signed webhook" },
          {
            p: "The address of your server is not a secret, so a body proves nothing by itself. The `Waybill-Signature` header holds a time and an HMAC-SHA256 of the time and the body under your signing secret. Refuse anything that does not match or is older than five minutes, before reading the body. It is written out here so that it can be read, or ported to another language; in the SDK it is `verifyWebhook`.",
          },
          { code: "step4" },
          {
            list: [
              "The signing secret is shown once, in the dashboard, when the webhook is set. Keep it on the server. It never belongs in a browser.",
              "In the recorded run, a copy of the event signed with another secret was answered `401` and changed nothing.",
            ],
          },
          { h3: "5. Deduplicate the delivery" },
          {
            p: "The same event can arrive more than once: its `id` never changes. Decide what an arrival means from the order it is about, in one pure function. An order that already has its entitlement gets nothing more, whichever event asks.",
          },
          { code: "step5" },
          { p: "The same event, delivered again in the recorded run. Same body, new time and signature, and the same answer:" },
          { code: "deliveryDuplicate" },
          { h3: "6. Grant the entitlement" },
          {
            p: "Write the entitlement into the order, in one write of the whole file, before anyone is told. That record is also what step 5 reads, so there is no second list of handled events that could disagree with it after a crash.",
          },
          { code: "step6" },
          { p: "What a server started anew read from disk after both deliveries: one entitlement, and a count of two arrivals." },
          { code: "storedOrder" },
          { h3: "7. Confirm fulfilment" },
          {
            p: "Your answer to the webhook is the confirmation. Answer 2xx only once the event is on disk, and with anything else when it is not: the service then brings it again.",
          },
          { code: "step7" },
          {
            table: {
              head: ["Answer", "Meaning"],
              rows: [
                ["`204`", "On disk: granted just now, a repeat of one already granted, or set aside for a person to look at."],
                ["`401`", "Not signed by Waybill, or older than five minutes. Nothing was read from the body."],
                ["`413`", "Longer than an event can be."],
                ["`503`", "A good event that could not be written. Nothing was granted, and it is sent again."],
              ],
            },
          },
          { h3: "Retries" },
          {
            list: [
              "A delivery that is not answered 2xx within 5 seconds is tried again: after 5 seconds, then twice as long each time, up to 5 minutes between tries. There is no last try.",
              "Events are sent in the order they happened. Nothing after a failed one is sent until it gets through, and then the waits start over.",
              "What is owed is read from the vault's events, not from a queue, so a restart of the service loses nothing. It can send an event you already took, which is why step 5 exists.",
              "The RPC serves about seven days of events. After a longer outage the service's own recording of the vault fills in. Ledgers that are not in it either show as a gap on the webhook's status, instead of being passed over in silence.",
            ],
          },
          {
            p: "The [recovery lab](/recovery/) replays an outage with two failed deliveries, a restart on both sides and repeats, recorded from the same engine.",
          },
        ],
      },
      {
        id: "verify",
        title: "Audit a vault",
        blocks: [
          {
            p: "`npm run verify -- --vault <vault ID>` replays the ledger and checks that every payment was attributed to the invoice it was addressed to, in the right asset, for the right amount. It needs no key and works on any vault. What the RPC no longer keeps and no recording holds, it cannot check, and the result says so.",
          },
          { p: "**Run verify** in the dashboard does the same thing in your browser." },
        ],
      },
      {
        id: "later",
        title: "Not available yet",
        blocks: [
          {
            list: [
              "A ready-made pay button or widget.",
              "The SDK on the npm registry. Until it is there, `npm run sdk:pack` makes a package from the clone that installs into your own project ([how](https://github.com/Adriankf59/waybill/blob/main/packages/sdk/README.md)).",
              "Tokens other than USDC and XLM in the web app. The contract itself already accepts any token.",
              "Mainnet. Everything here is on testnet and has not been audited.",
            ],
          },
        ],
      },
    ],
  },
  id: {
    title: "Integrasi Waybill",
    lede: "Terima pembayaran lewat vault Anda sendiri, mulai dari tautan yang ditempel di chat sampai alamat di halaman checkout Anda. Semua yang ada di sini berjalan di testnet Stellar.",
    contents: "Di halaman ini",
    copy: "Salin",
    sections: [
      {
        id: "start",
        title: "Sebelum mulai",
        blocks: [
          {
            p: "Untuk melihat alur lengkapnya sebelum lanjut membaca, buka [playground integrasi](#playground): satu pesanan dari invoice sampai terpenuhi, satu permintaan demi satu permintaan, tanpa wallet.",
          },
          {
            p: "Setelah itu Anda butuh sebuah vault. Deploy dari [dashboard](/dashboard/?new), dan catat ID-nya: diawali `C` dan panjangnya 56 karakter. Vault yang setelah sehari belum punya invoice, kunci checkout, maupun webhook tidak lagi dipantau; buka lagi di dashboard, dan vault itu kembali dipantau.",
          },
          {
            p: "Kode di halaman ini memakai SDK TypeScript milik Waybill. Setiap contoh yang berupa berkas ada di `examples/` di repositori dan berjalan apa adanya, jadi mulailah dengan clone. Baris terakhir di sini membaca sebuah invoice dari testnet:",
          },
          { code: "setup" },
          {
            note: "Jumlah ditulis sebagai bilangan bulat dalam satuan terkecil aset. XLM punya tujuh desimal, jadi 1 XLM adalah `10000000`.",
          },
        ],
      },
      {
        id: "link",
        title: "Tautan bayar, tanpa kode",
        blocks: [
          {
            p: "Buat invoice di dashboard dan pilih **Salin tautan bayar**. Kirim tautannya ke pelanggan, atau pasang di balik tombol di situs Anda:",
          },
          { code: "button" },
          {
            p: "Pelanggan membayar di halaman bayar Waybill dengan wallet atau dengan memindai QR. Invoice berubah menjadi Lunas di dashboard Anda dengan sendirinya.",
          },
          {
            table: {
              head: ["Parameter", "Arti"],
              rows: [
                ["`vault`", "ID kontrak vault."],
                ["`id`", "Nomor invoice."],
                [
                  "`d`",
                  "Nama usaha dan deskripsi, dalam bentuk terenkode. Opsional. Halaman bayar hanya menampilkannya jika cocok dengan hash yang tersimpan di vault, jadi tautan yang diubah tidak bisa menampilkan teks palsu. Nama paling panjang 80 karakter dan deskripsi paling panjang 200, dalam satu baris, tanpa karakter kontrol atau karakter pembalik arah teks. Kalau tidak, halaman menampilkan alamat pemilik vault sebagai ganti namanya.",
                ],
              ],
            },
          },
        ],
      },
      {
        id: "address",
        title: "Alamat deposit untuk checkout Anda sendiri",
        blocks: [
          {
            p: "Tiap invoice punya alamat deposit sendiri: ID vault yang memuat nomor invoice di dalamnya. Alamatnya diawali `W`. Alamat ini dihitung, bukan diambil dari jaringan, jadi bisa dibuat tanpa koneksi.",
          },
          { code: "address" },
          {
            p: "Tampilkan alamat itu, atau QR-nya, di halaman Anda sendiri. Pelanggan mengirim transfer biasa dari aset invoice ke alamat tersebut. Tidak ada memo yang perlu diisi dan tidak ada kontrak yang perlu dipanggil.",
          },
          {
            p: "Pelanggan juga boleh membayar dalam beberapa bagian. Bagian yang kurang dari sepersepuluh invoice tidak dihitung, kecuali jika menutup seluruh sisanya, jadi sampaikan ke pelanggan agar tidak mencoba alamatnya dulu dengan jumlah kecil. Halaman bayar Waybill sendiri menuliskannya di bawah alamat.",
          },
          {
            note: "Wallet atau exchange pelanggan harus mendukung pengiriman ke alamat kontrak `W`. Token yang masuk lewat `mint` atau `transfer_from` tidak membawa nomor invoice dan tertinggal di vault sebagai dana tanpa invoice.",
          },
        ],
      },
      {
        id: "status",
        title: "Cek sebuah invoice",
        blocks: [
          { p: "Membaca tidak butuh kunci maupun akun. Siapa pun bisa membaca vault mana pun." },
          { code: "status" },
          {
            table: {
              head: ["Status", "Arti"],
              rows: [
                ["`Open`", "Belum ada dana yang ditahan untuk invoice ini."],
                ["`Partial`", "Ada dana yang ditahan, kurang dari jumlah tagihan."],
                ["`Paid`", "Lunas, dan sudah dicairkan ke alamat payout."],
                ["`Cancelled`", "Ditutup oleh pemilik. Dana yang ditahan, jika ada, menunggu refund."],
                ["`Refunded`", "Dibatalkan, dan seluruh dana yang ditahan sudah dikembalikan."],
              ],
            },
          },
        ],
      },
      {
        id: "wait",
        title: "Tahu saat invoice lunas",
        blocks: [
          {
            p: "Pasang **webhook** dan layanan reconciler akan memberi tahu server Anda. Di dashboard, buka **Webhook** di bagian bawah halaman, isi alamat di server Anda, lalu simpan dengan wallet pemilik. Wallet Anda menandatangani permintaannya; tidak ada yang dikirim ke jaringan. Dashboard lalu menampilkan secret tanda tangan, satu kali.",
          },
          { p: "Setiap invoice yang lunas menjadi satu POST dengan body JSON:" },
          { code: "event" },
          {
            p: "Header `Waybill-Signature` berisi waktu dan HMAC-SHA256 dari waktu serta body, memakai secret Anda. Periksa dulu sebelum mempercayai body-nya: `verifyWebhook` mengembalikan event-nya, atau null kalau tidak bisa dipercaya. Server berikut memakainya, dan mengabaikan event yang sudah pernah ditangani:",
          },
          { code: "webhook" },
          {
            list: [
              "Pengiriman diulang sampai server Anda menjawab dengan status 2xx, dengan jeda yang makin panjang. Karena itu event yang sama bisa datang dua kali: kenali dari `id`-nya.",
              "Jumlah berupa teks, dalam satuan terkecil asetnya. `amount` adalah jumlah yang ditagih invoice; `net` masuk ke alamat payout Anda dan `fee` ke akun biaya.",
              "Alamatnya harus diawali `https://` dan bisa dijangkau dari internet. Server di atas memakai http dan hanya bisa dihubungi dari mesinnya sendiri (`WAYBILL_HOST` untuk alamat lain), jadi pasang proxy bersertifikat di depannya. Layanan yang Anda jalankan sendiri dengan `npm run dev` juga menerima alamat lokal.",
              "Hanya pemilik vault yang bisa memasang atau mencabut webhook. Pemiliknya harus akun biasa (alamat yang diawali `G`) yang cukup ditandatangani dengan kuncinya sendiri, tanpa penanda tangan kedua.",
            ],
          },
          { h3: "Menyusul setelah gangguan" },
          {
            p: "Webhook adalah event dari ledger sendiri yang diantarkan ke server Anda. Jadi toko yang sempat mati juga bisa membaca sendiri apa yang terlewat: `paidSince` bertanya ke RPC, invoice mana di vault Anda yang lunas setelah checkpoint terakhir. Tidak butuh kunci dan tidak butuh server Waybill, dan yang didapat adalah event yang sama, dengan `id` yang sama. Pakai RPC yang Anda percaya, karena jawabannya diterima begitu saja, baik soal event maupun soal isi vault. Toko berikut membacanya saat dinyalakan, lalu menerima webhook, dan keduanya menuju satu fungsi:",
          },
          { code: "recover" },
          {
            p: "RPC menyimpan event sekitar tujuh hari. Setelah gangguan yang lebih lama, `gap` menyebut ledger yang tidak bisa ditunjukkan siapa pun: tanyakan ke vault soal pesanan yang masih terbuka sejak saat itu. Di terminal, `npm run recover -- --vault <ID vault>` mencetak daftar yang sama untuk vault mana pun. Dengan `--after <checkpoint>`, yang dicetak hanya pesanan yang dibayar sesudahnya, dan perintah itu berakhir dengan exit code 1 kalau mungkin ada pesanan yang terlewat.",
          },
          { h3: "Tanpa server" },
          {
            p: "Tanpa server untuk menerima webhook, tanyakan ke vault tiap beberapa detik dan bertindak saat statusnya `Paid`.",
          },
          { code: "wait" },
          {
            p: "Invoice tampil Lunas beberapa detik setelah transfer, begitu reconciler melaporkannya. Vault mencairkan dananya pada langkah yang sama, jadi Lunas berarti uangnya sudah sampai di alamat payout Anda. Kalau alamat itu tidak bisa menerima asetnya, misalnya karena belum punya trustline, pembayaran itu menunggu, dan yang sesudahnya ikut menunggu, sampai alamatnya siap. Dashboard memberi tahu Anda.",
          },
        ],
      },
      {
        id: "create",
        title: "Buat invoice dari kode",
        blocks: [
          {
            p: "Pembuatan invoice ditandatangani oleh pemilik vault. Skrip ini menandatangani dengan kunci rahasia pemilik dan mencetak tautan bayar yang diterima halaman bayar.",
          },
          { code: "create" },
          {
            warn: true,
            note: "Jalankan ini hanya di tempat kunci pemilik aman, misalnya komputer Anda sendiri. Jangan taruh kunci pemilik di server web: kunci yang sama bisa me-refund dan menarik dana. Untuk checkout toko, pakai kunci checkout yang dijelaskan di bagian berikutnya.",
          },
        ],
      },
      {
        id: "checkout",
        title: "Invoice otomatis saat checkout",
        blocks: [
          {
            p: "Beri server toko Anda sebuah **kunci checkout**: alamat yang boleh membuat invoice untuk vault Anda dan tidak bisa melakukan hal lain. Ia tidak bisa me-refund, menarik dana, atau mengubah tujuan uang, dan tiap invoice yang dibuatnya tetap dicairkan ke alamat payout Anda. Jika kunci ini bocor, tidak ada dana yang bisa dipindahkan dengannya.",
          },
          {
            ordered: true,
            list: [
              "Buat akun Stellar baru khusus untuk ini, dan isi sedikit XLM untuk biaya transaksi.",
              "Di dashboard, buka **Kunci checkout** di bagian bawah halaman, tempel alamat akun itu, lalu simpan.",
              "Jalankan server di bawah ini dengan kunci rahasia akun tersebut.",
            ],
          },
          { code: "checkout" },
          { p: "Toko Anda membuat pesanan dan memeriksa statusnya lewat HTTP:" },
          { code: "orders" },
          {
            p: "Pesanan menyebut produk, bukan harga: harganya ada di server, jadi pemanggil tidak bisa memilih berapa yang dibayar. Server ini tidak punya login dan hanya bisa dihubungi dari mesinnya sendiri, di port 8792 (`WAYBILL_HOST` dan `PORT` untuk yang lain), jadi jalankan di belakang backend toko Anda sendiri, yang menyimpan nomor invoice bersama pesanannya.",
          },
          {
            p: "Pemilik bisa mengganti atau menghapus kunci checkout kapan saja dari dialog yang sama. Kunci yang dihapus langsung tidak berlaku.",
          },
          {
            note: "Invoice yang dibuat server tampil di dashboard tanpa deskripsi, karena teksnya tetap berada di pihak yang membuatnya. Vault yang di-deploy sebelum peran ini ada tidak memilikinya: deploy vault baru untuk memakai kunci checkout.",
          },
        ],
      },
      {
        id: "playground",
        title: "Playground integrasi",
        blocks: [
          {
            p: "Seluruh perjalanan dari pesanan sampai terpenuhi, dalam tujuh langkah. Tiap blok kode di bawah adalah berkas di `examples/integration/` yang dibaca saat situs ini dibangun, dan tes menjalankan berkas yang sama terhadap mesin pengiriman milik layanan. Jalankan ketujuhnya di komputer Anda:",
          },
          { code: "runIntegration" },
          {
            note: "Ini simulasi. Vault-nya terbuat dari fixture, jadi tidak butuh wallet, kunci, maupun jaringan, dan tidak ada pembayaran sungguhan di dalamnya. Yang nyata adalah kode di kedua sisi: tujuh berkas itu sebagai toko, serta mesin pengiriman dan tanda tangan layanan sebagai Waybill. Ketujuh berkas itu sudah dijalankan terhadap fixture ini, belum terhadap testnet.",
          },
          { h3: "Putar ulang: satu invoice lunas, empat permintaan" },
          {
            p: "Hasil perintah di atas, terekam. Kirim permintaannya satu per satu dan lihat apa jawaban server toko dan apa yang tersimpan di disk-nya. Putar ulang ini tidak mengirim permintaan apa pun dan tidak meminta secret.",
          },
          { replay: true },
          { h3: "1. Buat invoice" },
          {
            p: "Server toko membuka invoice dengan **kunci checkout**, kunci dari bagian [Invoice otomatis saat checkout](#checkout). `Vault.issueInvoice` adalah panggilan yang dilakukan toko demo di testnet; dalam simulasi, sebuah fixture yang menjawabnya.",
          },
          { code: "step1" },
          { h3: "2. Buat tautan checkout" },
          {
            p: "Beri pelanggan alamat deposit milik invoice itu, tautan ke halaman bayar, atau keduanya. Alamatnya dihitung dari ID vault dan nomor invoice, jadi langkah ini tidak membaca apa pun.",
          },
          { code: "step2" },
          { p: "Dalam rekaman, hasilnya:" },
          { code: "checkoutAnswer" },
          { h3: "3. Terima notifikasi pembayaran" },
          {
            p: "Saat invoice lunas, layanan mengirim satu event lewat POST ke alamat webhook Anda. Baca body sebagai teks, dengan batas panjang, dan simpan persis seperti saat datang. Urai isinya hanya setelah tanda tangan di langkah 4 cocok, dan periksa bentuk tiap field: sebagian akan masuk ke barang yang Anda kirim.",
          },
          { code: "step3" },
          { p: "Pengiriman yang sampai dalam rekaman:" },
          { code: "deliveryNormal" },
          {
            warn: true,
            note: "Payload ini sudah disanitasi dan tidak bisa dipakai untuk memeriksa tanda tangan asli. Tanda tangan dan secret tidak dipublikasikan, `payout` dan `tx` dikosongkan karena simulasi tidak punya nilai yang benar untuk keduanya, dan waktunya adalah jam simulasi. Untuk melihat tanda tangan yang cocok, jalankan perintah di atas: ia menandatangani dengan secret yang dibuat untuk sekali jalan itu.",
          },
          { h3: "4. Validasi webhook bertanda tangan" },
          {
            p: "Alamat server Anda bukan rahasia, jadi sebuah body tidak membuktikan apa-apa dengan sendirinya. Header `Waybill-Signature` berisi waktu dan HMAC-SHA256 dari waktu serta body, memakai secret tanda tangan Anda. Tolak apa pun yang tidak cocok atau lebih tua dari lima menit, sebelum membaca body-nya. Di sini ditulis lengkap supaya bisa dibaca, atau dipindahkan ke bahasa lain; di SDK namanya `verifyWebhook`.",
          },
          { code: "step4" },
          {
            list: [
              "Secret tanda tangan ditampilkan satu kali, di dashboard, saat webhook dipasang. Simpan di server. Secret tidak pernah boleh ada di browser.",
              "Dalam rekaman, salinan event yang ditandatangani dengan secret lain dijawab `401` dan tidak mengubah apa pun.",
            ],
          },
          { h3: "5. Deduplikasi pengiriman" },
          {
            p: "Event yang sama bisa datang lebih dari sekali: `id`-nya tidak pernah berubah. Putuskan arti sebuah kedatangan dari pesanan yang dimaksud, dalam satu fungsi murni. Pesanan yang sudah punya hak akses tidak mendapat apa-apa lagi, event mana pun yang memintanya.",
          },
          { code: "step5" },
          { p: "Event yang sama, dikirim lagi dalam rekaman. Body sama, waktu dan tanda tangan baru, dan jawabannya sama:" },
          { code: "deliveryDuplicate" },
          { h3: "6. Berikan hak akses" },
          {
            p: "Tulis hak akses ke dalam pesanan, dalam satu kali tulis seluruh berkas, sebelum siapa pun diberi tahu. Catatan itu juga yang dibaca langkah 5, jadi tidak ada daftar kedua berisi event yang sudah ditangani yang bisa berselisih dengannya setelah crash.",
          },
          { code: "step6" },
          { p: "Yang dibaca dari disk oleh server yang baru dinyalakan, setelah kedua pengiriman: satu hak akses, dan hitungan dua kedatangan." },
          { code: "storedOrder" },
          { h3: "7. Konfirmasi pemenuhan" },
          {
            p: "Jawaban Anda atas webhook adalah konfirmasinya. Jawab 2xx hanya setelah event tersimpan di disk, dan jawab dengan status lain bila belum: layanan akan membawanya lagi.",
          },
          { code: "step7" },
          {
            table: {
              head: ["Jawaban", "Arti"],
              rows: [
                ["`204`", "Tersimpan di disk: baru saja diberikan, pengulangan dari yang sudah diberikan, atau disisihkan untuk diperiksa orang."],
                ["`401`", "Bukan ditandatangani Waybill, atau lebih tua dari lima menit. Tidak ada yang dibaca dari body."],
                ["`413`", "Lebih panjang dari ukuran sebuah event."],
                ["`503`", "Event yang sah tetapi gagal ditulis. Tidak ada yang diberikan, dan event dikirim lagi."],
              ],
            },
          },
          { h3: "Pengiriman ulang" },
          {
            list: [
              "Pengiriman yang tidak dijawab 2xx dalam 5 detik dicoba lagi: setelah 5 detik, lalu dua kali lebih lama tiap kali, sampai jeda 5 menit antarpercobaan. Tidak ada percobaan terakhir.",
              "Event dikirim menurut urutan kejadiannya. Tidak ada event setelah yang gagal yang dikirim sampai yang gagal itu sampai, lalu jedanya mulai lagi dari awal.",
              "Yang masih terutang dibaca dari event vault, bukan dari antrean, jadi restart layanan tidak menghilangkan apa pun. Layanan bisa mengirim event yang sudah Anda terima, dan karena itulah langkah 5 ada.",
              "RPC menyimpan event sekitar tujuh hari. Setelah gangguan yang lebih lama, layanan memakai rekamannya sendiri atas vault itu. Ledger yang juga tidak ada di rekaman tampil sebagai celah pada status webhook, bukan dilewati diam-diam.",
            ],
          },
          {
            p: "[Recovery lab](/recovery/) memutar ulang sebuah gangguan dengan dua pengiriman gagal, restart di kedua sisi, dan pengulangan, direkam dari mesin yang sama.",
          },
        ],
      },
      {
        id: "verify",
        title: "Audit sebuah vault",
        blocks: [
          {
            p: "`npm run verify -- --vault <ID vault>` memutar ulang ledger dan memeriksa bahwa tiap pembayaran dicatat ke invoice yang dituju, dengan aset dan jumlah yang benar. Tidak butuh kunci dan bisa dipakai untuk vault mana pun. Yang sudah tidak disimpan RPC dan tidak ada di rekaman tidak bisa diperiksa, dan hasilnya menyebutkan hal itu.",
          },
          { p: "**Jalankan verify** di dashboard melakukan hal yang sama di browser Anda." },
        ],
      },
      {
        id: "later",
        title: "Belum tersedia",
        blocks: [
          {
            list: [
              "Tombol atau widget bayar siap pakai.",
              "SDK di registry npm. Sampai ada di sana, `npm run sdk:pack` membuat paket dari hasil clone yang bisa dipasang di proyek Anda sendiri ([caranya](https://github.com/Adriankf59/waybill/blob/main/packages/sdk/README.md)).",
              "Token selain USDC dan XLM di aplikasi web. Kontraknya sendiri sudah menerima token apa pun.",
              "Mainnet. Semua yang ada di sini berjalan di testnet dan belum diaudit.",
            ],
          },
        ],
      },
    ],
  },
};
