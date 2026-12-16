// The integration guide, in English and Indonesian.
//
// Prose only. Code samples are named here and loaded from `examples/`, the
// same files that are run against testnet, so the page cannot drift from code
// that works. In text, `x` is code, **x** is strong, [label](href) is a link.
import type { Language } from "./strings.ts";

export type CodeKey =
  | "setup"
  | "button"
  | "address"
  | "status"
  | "wait"
  | "webhook"
  | "event"
  | "create"
  | "checkout"
  | "orders"
  | "verify";

export type Block =
  | { p: string }
  | { code: CodeKey }
  | { note: string; warn?: boolean }
  | { list: string[]; ordered?: boolean }
  | { table: { head: [string, string]; rows: [string, string][] } };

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
            p: "You need a vault. Deploy one from the [dashboard](/dashboard/?new), then note its ID: it starts with `C` and is 56 characters long.",
          },
          {
            p: "The code on this page uses the TypeScript SDK that lives in the Waybill repository. It is not on npm yet, so run the examples from a clone of the repository:",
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
                  "Your business name and the description, encoded. Optional. The pay page shows them only when they match the hash stored in the vault, so an edited link cannot show false text.",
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
            p: "The `Waybill-Signature` header holds a time and an HMAC-SHA256 of the time and the body under your secret. Check it before believing the body. This server does, and ignores an event it has already handled:",
          },
          { code: "webhook" },
          {
            list: [
              "A delivery is repeated until your server answers with a 2xx status, waiting longer each time. The same event can therefore arrive twice: tell by its `id`.",
              "Amounts are text, in the asset's smallest unit. `amount` is what the invoice asked for; `net` went to your payout address and `fee` to the fee account.",
              "The address must start with `https://` and be reachable from the internet. A service you run yourself with `npm run dev` also accepts a local address.",
              "Only the vault's owner can set or remove the webhook, and the owner has to be a plain account (an address starting with `G`).",
            ],
          },
          {
            p: "Without a server to receive webhooks, ask the vault every few seconds and act when the status is `Paid`.",
          },
          { code: "wait" },
          {
            p: "An invoice shows as Paid a few seconds after the transfer, once the reconciler has reported it. The vault releases the funds in that same step, so Paid means the money is already at your payout address.",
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
            p: "The owner can replace or remove the checkout key at any time from the same dialog. A removed key stops working at once.",
          },
          {
            note: "Invoices opened by the server show in the dashboard without a description, because the text stays with whoever created it. Vaults deployed before this role existed do not have it: deploy a new vault to use a checkout key.",
          },
        ],
      },
      {
        id: "verify",
        title: "Audit a vault",
        blocks: [
          {
            p: "`verify` replays the ledger and checks that every payment was attributed to the invoice it was addressed to, in the right asset, for the right amount. It needs no key and works on any vault.",
          },
          { code: "verify" },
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
              "An npm package for the SDK.",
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
            p: "Anda butuh sebuah vault. Deploy dari [dashboard](/dashboard/?new), lalu catat ID-nya: diawali `C` dan panjangnya 56 karakter.",
          },
          {
            p: "Kode di halaman ini memakai SDK TypeScript yang ada di repositori Waybill. SDK belum terbit di npm, jadi jalankan contohnya dari hasil clone repositori:",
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
                  "Nama usaha dan deskripsi, dalam bentuk terenkode. Opsional. Halaman bayar hanya menampilkannya jika cocok dengan hash yang tersimpan di vault, jadi tautan yang diubah tidak bisa menampilkan teks palsu.",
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
            p: "Header `Waybill-Signature` berisi waktu dan HMAC-SHA256 dari waktu serta body, memakai secret Anda. Periksa dulu sebelum mempercayai body-nya. Server berikut melakukannya, dan mengabaikan event yang sudah pernah ditangani:",
          },
          { code: "webhook" },
          {
            list: [
              "Pengiriman diulang sampai server Anda menjawab dengan status 2xx, dengan jeda yang makin panjang. Karena itu event yang sama bisa datang dua kali: kenali dari `id`-nya.",
              "Jumlah berupa teks, dalam satuan terkecil asetnya. `amount` adalah jumlah yang ditagih invoice; `net` masuk ke alamat payout Anda dan `fee` ke akun biaya.",
              "Alamatnya harus diawali `https://` dan bisa dijangkau dari internet. Layanan yang Anda jalankan sendiri dengan `npm run dev` juga menerima alamat lokal.",
              "Hanya pemilik vault yang bisa memasang atau mencabut webhook, dan pemiliknya harus akun biasa (alamat yang diawali `G`).",
            ],
          },
          {
            p: "Tanpa server untuk menerima webhook, tanyakan ke vault tiap beberapa detik dan bertindak saat statusnya `Paid`.",
          },
          { code: "wait" },
          {
            p: "Invoice tampil Lunas beberapa detik setelah transfer, begitu reconciler melaporkannya. Vault mencairkan dananya pada langkah yang sama, jadi Lunas berarti uangnya sudah sampai di alamat payout Anda.",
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
            p: "Pemilik bisa mengganti atau menghapus kunci checkout kapan saja dari dialog yang sama. Kunci yang dihapus langsung tidak berlaku.",
          },
          {
            note: "Invoice yang dibuat server tampil di dashboard tanpa deskripsi, karena teksnya tetap berada di pihak yang membuatnya. Vault yang di-deploy sebelum peran ini ada tidak memilikinya: deploy vault baru untuk memakai kunci checkout.",
          },
        ],
      },
      {
        id: "verify",
        title: "Audit sebuah vault",
        blocks: [
          {
            p: "`verify` memutar ulang ledger dan memeriksa bahwa tiap pembayaran dicatat ke invoice yang dituju, dengan aset dan jumlah yang benar. Tidak butuh kunci dan bisa dipakai untuk vault mana pun.",
          },
          { code: "verify" },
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
              "Paket npm untuk SDK.",
              "Token selain USDC dan XLM di aplikasi web. Kontraknya sendiri sudah menerima token apa pun.",
              "Mainnet. Semua yang ada di sini berjalan di testnet dan belum diaudit.",
            ],
          },
        ],
      },
    ],
  },
};
