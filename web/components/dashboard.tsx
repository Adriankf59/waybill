"use client";
// Merchant dashboard. Anyone can read a vault; creating, refunding and
// cancelling need the wallet that owns it. Everything shown comes from the
// vault and its events on testnet. Without a vault in the link, the page
// offers to deploy one or open an existing one.
import { StrKey } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { recordedOnly } from "../../packages/reconciler/src/report.ts";
import { verify } from "../../packages/reconciler/src/verify.ts";
import {
  CallRefused,
  ContractError,
  ledgerOf,
  PUBLISHED_WASM_HASH,
  Vault,
  VAULT_ERRORS,
  type Invoice,
  type Position,
  type Signer,
  type VaultConfig,
  webhookProof,
} from "../../packages/sdk/src/index.ts";
import { useHydrated } from "../hooks/hydrated.ts";
import { useLanguage, useT } from "../hooks/language.tsx";
import { usePoll } from "../hooks/poll.ts";
import {
  ASSETS,
  assetOf,
  chain,
  vaultRecording,
  registerVault,
  saveWebhook,
  serviceInfo,
  vaultWatch,
  webhookNonce,
  webhookStatus,
  type PutOff,
  type ServiceInfo,
  type WaitingPayout,
  type WebhookStatus,
} from "../lib/config.ts";
import {
  encodeMeta,
  attentionOf,
  findStrays,
  firstRead,
  History,
  loadInvoices,
  localMeta,
  matchingMeta,
  metaHash,
  MOST_INVOICES,
  onlyPayer,
  payLink,
  toView,
  vaultPrefs,
  withinFunds,
  type Activity,
  type InvoiceView,
  type Payers,
  type Stray,
  type ViewStatus,
} from "../lib/data.ts";
import { SHOP_VAULT } from "../lib/example.ts";
import { money, toAmountText, toCsv } from "../lib/format.ts";
import { loadCatalog, type Catalog } from "../lib/shop.ts";
import { rowsOf, withoutSentTogether, type SmallStrays } from "../lib/strays.ts";
import { addTrustline, canReceive } from "../lib/tokens.ts";
import { invoiceLabel, reason, shortDate, shorten, whatsappLink } from "../lib/ui.ts";
import { Declined, forgetWallet, restoreWallet, type Wallet } from "../lib/wallet.ts";
import {
  isAddress,
  KeyDialog,
  NewInvoiceDialog,
  SendDialog,
  SetupForms,
  WebhookDialog,
  type AssetProblem,
  type NewInvoice,
  type SendRequest,
  type WebhookSaved,
} from "./dashboard-forms.tsx";
import { AppHeader, ArrowIcon, CopyButton, Message, RightIcon, Spinner, StatusChip } from "./ui.tsx";
import { useWalletPicker } from "./wallet-dialog.tsx";

const POLL_MS = 5000;
/** How long the list of what happened to an invoice may say it is loading. After that it says that it is late; the reads go on. */
const ACTIVITY_LIMIT_MS = 15_000;
const FILTERS = ["all", "awaiting", "partial", "paid", "attention"] as const;
type Filter = (typeof FILTERS)[number];
/** Whether `invoice` shows under `filter`. "attention" gathers what needs doing, whatever its status. */
const matches = (invoice: InvoiceView, filter: Filter) =>
  filter === "all" || (filter === "attention" ? attentionOf(invoice) !== null : invoice.status === filter);

const dashboardHref = (vault: string) => `/dashboard/?vault=${vault}`;
const chipKind = (status: ViewStatus) => (status === "refunded" ? "cancelled" : status);
/** Short name of an invoice's asset, or a shortened contract id for a token the app doesn't know. */
const codeOf = (contract: string) => assetOf(contract)?.code ?? shorten(contract, 4);

/**
 * The code a new vault runs: the released one, whatever the service names. The
 * owner signs for it, and somebody who has taken over the service could name
 * code that keeps what customers pay. Only under `npm run dev` is the service
 * believed: it has just uploaded the contract built on this machine, if there
 * is one, so that it can be tried out here.
 */
export const vaultCode = (named: string, env: string | undefined = process.env.NODE_ENV): string => (env === "development" ? named : PUBLISHED_WASM_HASH);

/** So often a node that is behind a vault's deployment is asked again, once a poll: for half a minute. */
const BEHIND_LOOKS = 6;

/**
 * Whether what reading a vault's configuration failed with says that there is
 * no vault at the contract id. Network trouble does not. Nor does a node that
 * has not got to the ledger the vault was deployed in from this browser
 * (`fromLedger`): it says the same of a vault that is there. `behind` counts
 * how often one did, and after `BEHIND_LOOKS` its word is taken: a reset of
 * testnet takes the vault away, and every node is that far behind for months.
 */
export function saysNoVault(error: unknown, fromLedger: number, behind: { current: number }): boolean {
  if (!(error instanceof ContractError) && !/MissingValue|not found|non-existent/i.test(reason(error))) return false;
  const isBehind = error instanceof CallRefused && (error.ledger ?? 0) < fromLedger;
  return !isBehind || behind.current++ >= BEHIND_LOOKS;
}

/** The vault named by the link, or the last one that was deployed or opened by hand here when the link names none. */
function chosenVault(params: URLSearchParams): string | null {
  if (params.has("new")) return null;
  const vault = params.get("vault");
  if (vault === null) return vaultPrefs.last();
  return StrKey.isValidContract(vault) ? vault : null;
}

/**
 * The vault comes from the link or this browser's storage, which the server
 * does not have: until hydration only the header is drawn, and for a reader
 * without scripts what the page is.
 */
export function DashboardPage() {
  const t = useT();
  if (useHydrated()) return <Opened />;
  return (
    <>
      <AppHeader current="dashboard" />
      <noscript>
        <main className="dash">
          <h1>{t("dash.title")}</h1>
          <p>{t("dash.noscript")}</p>
        </main>
      </noscript>
    </>
  );
}

/** A new dashboard for every vault, so nothing read from one is shown for another. */
function Opened() {
  const params = useSearchParams();
  const vaultId = useMemo(() => chosenVault(new URLSearchParams(params.toString())), [params]);
  return <Dashboard key={vaultId ?? "none"} vaultId={vaultId} />;
}

interface Data {
  status: "none" | "loading" | "ready" | "missing";
  config: VaultConfig | null;
  invoices: Map<bigint, Invoice>;
  /** The number the next invoice gets. A vault can have more of them than a page reads. */
  next: bigint;
  /** The ledger as of which those are all there were, and the ledger's clock, in unix seconds. */
  asOf: number;
  now: number;
  cursor: Position | null;
  /** The checkout key: null when none is set, undefined on vaults without the role. */
  invoicer: string | null | undefined;
  /** Per token: what the vault holds outside invoices. */
  outside: Map<string, bigint>;
  watched: boolean | null;
  /** A paid invoice that the service cannot settle until an account is put right. */
  waiting: WaitingPayout | null;
  /** A payment that the service does not settle for now, because of what that costs. */
  putOff: PutOff | null;
  /** What ended the service's last pass over the vault, in its own words. */
  lastError: string | null;
  /** The vault's webhook at the reconciler service, when that service watches the vault. */
  webhook: WebhookStatus | null;
  service: ServiceInfo | null;
  serviceChecked: boolean;
}

type Notice = { kind: "bad" | "good" | ""; text: string };
/** Funds outside invoices on their way out: a stray going back to its sender, or the rest to an address the owner types. */
export interface Outgoing {
  token: string;
  amount: bigint;
  to: string;
  /** Who sent them, when only the service's recording says so. The owner is told, and types the address. */
  recorded: string | null;
  /** Everyone who sent some, when it is several transfers and no one address can be filled in for them. */
  payers?: Payers;
}
/** A refund keeps who had paid when it was opened: what its dialog says of them has to fit the address it started with. */
type Open = null | "new" | "key" | "hook" | { refund: InvoiceView; payers: Payers } | { outgoing: Outgoing };

function Dashboard({ vaultId }: { vaultId: string | null }) {
  const t = useT();
  const { lang } = useLanguage();
  const router = useRouter();

  const vault = useMemo(() => (vaultId === null ? null : new Vault(chain, vaultId)), [vaultId]);
  const prefs = useMemo(() => (vaultId === null ? {} : vaultPrefs.get(vaultId)), [vaultId]);
  const history = useMemo(() => (vault === null ? null : new History(vault, prefs.fromLedger ?? 0)), [vault, prefs]);

  const [data, setData] = useState<Data>({
    status: vault === null ? "none" : "loading",
    config: null,
    invoices: new Map(),
    next: 1n,
    asOf: 0,
    now: 0,
    cursor: null,
    invoicer: undefined,
    outside: new Map(),
    watched: null,
    waiting: null,
    putOff: null,
    lastError: null,
    webhook: null,
    service: null,
    serviceChecked: false,
  });
  const dataRef = useRef(data);
  dataRef.current = data;
  /** The vault's own events, which say what happened to each invoice: still on their way, read, or late and asked for again. */
  const [events, setEvents] = useState<"reading" | "read" | "late">("reading");
  /** Whether every transfer into the vault was read as well. That takes the RPC far longer, and only the funds outside invoices need it. */
  const [transfersRead, setTransfersRead] = useState(false);
  /** Bumped whenever the history has read something new. */
  const [historyVersion, setHistoryVersion] = useState(0);

  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<bigint | null>(null);
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const [notice, setNotice] = useState<Notice | null>(null);
  const [open, setOpen] = useState<Open>(null);
  const [verifyOut, setVerifyOut] = useState("");

  /** The demo shop, once its server has answered: the vault it names is the example to open, and its catalogue says what that vault's invoices are about. */
  const [shop, setShop] = useState<Catalog | null>(null);
  useEffect(() => {
    let live = true;
    void loadCatalog().then((found) => {
      if (live) setShop(found);
    });
    return () => {
      live = false;
    };
  }, []);
  const shopHere = shop !== null && shop.vault === vaultId ? shop : null;

  const isOwner = wallet !== null && wallet.publicKey() === data.config?.owner;
  const merchantName = prefs.name ?? shopHere?.merchant ?? (data.config === null ? "" : shorten(data.config.owner, 4));

  const views = useMemo(() => {
    if (vaultId === null) return [];
    const sold = shopHere === null ? [] : shopHere.products.map((product) => encodeMeta({ merchant: shopHere.merchant, description: product.name }));
    return [...data.invoices].map(([id, invoice]) => toView(vaultId, id, invoice, localMeta.get(vaultId, id) ?? matchingMeta(invoice, sold)));
  }, [vaultId, data.invoices, shopHere]);
  const selectedView = views.find((invoice) => invoice.id === selected) ?? null;

  // Transfers that reached the vault and no invoice took, as far as the vault can still send them back.
  const strays = useMemo(() => {
    if (history === null || !transfersRead) return { shown: [] as Stray[], other: new Map<string, bigint>() };
    const found = findStrays({
      transfers: history.incoming(),
      ownEvents: history.events(),
      invoices: data.invoices,
      from: firstRead(data.next),
      isRecorded: (position) => history.isRecorded(position),
      cursor: data.cursor,
      now: data.now,
      asOf: data.asOf,
      tokens: new Set(data.outside.keys()),
    });
    const strays = withoutSentTogether(found.strays, history.incoming(), history.events());
    return withinFunds({ ...found, strays }, data.outside);
    // `historyVersion` stands for the history's contents, which change in place.
  }, [history, transfersRead, historyVersion, data.invoices, data.next, data.asOf, data.now, data.cursor, data.outside]);

  /* ------------------------------------------------------------ the chain */

  const refreshService = useCallback(
    async (config: VaultConfig | null) => {
      const service = dataRef.current.service ?? (await serviceInfo());
      let { watched, waiting, putOff, lastError } = dataRef.current;
      if (vaultId !== null && service !== null && config?.reconciler === service.reconciler) {
        const watch = await vaultWatch(vaultId);
        watched = watch?.watched ?? null;
        waiting = watch?.waiting ?? null;
        putOff = watch?.putOff ?? null;
        lastError = watch?.lastError ?? null;
        // A vault that names this reconciler but isn't on its list yet: add it.
        if (watched === false) watched = await registerVault(vaultId);
      }
      const webhook = vaultId !== null && watched === true ? await webhookStatus(vaultId) : null;
      setData((now) => ({ ...now, service, watched, waiting, putOff, lastError, webhook, serviceChecked: true }));
    },
    [vaultId],
  );

  const refreshing = useRef(false);
  /** How often a node that is behind the vault's deployment has said that there is no such vault. */
  const behind = useRef(0);
  /** Reads the vault again. Resolves true once the vault has been read. */
  const refresh = useCallback(async (): Promise<boolean> => {
    if (vault === null || vaultId === null || refreshing.current || dataRef.current.status === "missing") return false;
    refreshing.current = true;
    let config = dataRef.current.config;
    try {
      if (config === null) {
        try {
          config = await vault.config();
          vaultPrefs.opened(vaultId, true);
        } catch (error) {
          // A contract id with no vault behind it. Anything else is asked again on the next tick.
          if (saysNoVault(error, prefs.fromLedger ?? 0, behind)) {
            setData((now) => ({ ...now, status: "missing" }));
            vaultPrefs.opened(vaultId, false);
            return false;
          }
          throw error;
        }
      }
      const [numbered, clock] = await Promise.all([vault.numbering(), chain.now()]);
      const [invoices, cursor, invoicer] = await Promise.all([loadInvoices(vault, numbered), vault.cursor(), vault.invoicer()]);
      // Only the tokens the app knows and the ones this vault bills in: anyone
      // can point a made-up token's events at a vault.
      const tokens = new Set([...ASSETS.map((asset) => asset.contract), ...[...invoices.values()].map((invoice) => invoice.asset)]);
      const amounts = await Promise.all([...tokens].map((token) => vault.unallocated(token).catch(() => 0n)));
      const outside = new Map([...tokens].map((token, index) => [token, amounts[index] ?? 0n]));
      setData((now) => ({ ...now, status: "ready", config, invoices, next: numbered.next, asOf: numbered.ledger, now: clock, cursor, invoicer, outside }));
      setSelected((now) => now ?? [...invoices.keys()].at(-1) ?? null);
      return true;
    } catch {
      return false; // offline: keep what was last read and try again on the next tick
    } finally {
      refreshing.current = false;
      void refreshService(config);
    }
  }, [vault, vaultId, prefs, refreshService]);

  const transfersRunning = useRef(false);
  const refreshTransfers = useCallback(async () => {
    if (history === null || transfersRunning.current) return;
    transfersRunning.current = true;
    try {
      if (await history.refreshTransfers()) setHistoryVersion((version) => version + 1);
      setTransfersRead(true);
    } catch {
      /* the next tick tries again */
    } finally {
      transfersRunning.current = false;
    }
  }, [history]);

  const eventsRunning = useRef(false);
  const recordingAsked = useRef<History | null>(null);
  const refreshHistory = useCallback(async () => {
    if (history === null || vaultId === null || eventsRunning.current) return;
    eventsRunning.current = true;
    try {
      // Once per vault: what the RPC no longer serves comes from the service's recording, if it has one.
      if (recordingAsked.current !== history) {
        recordingAsked.current = history;
        history.useRecording(await vaultRecording(vaultId));
      }
      if (await history.refreshEvents()) setHistoryVersion((version) => version + 1);
      setEvents("read");
      // On its own from here: what happened to an invoice does not wait for it.
      void refreshTransfers();
    } catch {
      // The next tick tries again. What was read before stays on the page.
      setEvents((now) => (now === "read" ? now : "late"));
    } finally {
      eventsRunning.current = false;
    }
  }, [history, vaultId, refreshTransfers]);

  // The events are asked for once the vault itself has been read. A first answer that takes too long is said to be late.
  const waiting = events === "reading" && data.status === "ready";
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setEvents((now) => (now === "reading" ? "late" : now)), ACTIVITY_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [waiting]);

  usePoll(async () => {
    if (vault === null) return refreshService(null);
    if (await refresh()) await refreshHistory();
  }, POLL_MS);

  /* --------------------------------------------------------------- wallet */

  const picker = useWalletPicker("merchant");

  useEffect(() => {
    let live = true;
    void restoreWallet("merchant", t("wallet.demo")).then((restored) => {
      if (live && restored !== null) setWallet((now) => now ?? restored);
    });
    return () => {
      live = false;
    };
    // Once, on arrival.
  }, []);

  const connect = async (hint = "wallet.dashHint"): Promise<Wallet | null> => {
    try {
      const picked = await picker.pick(t(hint));
      if (picked === null) return null;
      setWallet(picked);
      setNotice(null);
      return picked;
    } catch (error) {
      setNotice({ kind: "bad", text: t("wallet.failed", { reason: reason(error) }) });
      return null;
    }
  };

  const disconnect = () => {
    setWallet(null);
    forgetWallet("merchant");
  };

  /**
   * Runs one signed action: shows that the wallet is being asked, then that
   * the transaction is on its way, and turns a failure into a line of text.
   */
  const send = async <T,>(action: (signer: Signer) => Promise<T>, signer = wallet): Promise<T | null> => {
    if (signer === null || busyRef.current !== null) return null;
    setBusy(t("dash.sign"));
    setNotice(null);
    const signing: Signer = {
      publicKey: () => signer.publicKey(),
      signTransaction: async (tx, passphrase) => {
        const signed = await signer.signTransaction(tx, passphrase);
        setBusy(t("dash.sending"));
        return signed;
      },
    };
    try {
      return await action(signing);
    } catch (error) {
      let text = t("dash.failed", { reason: reason(error) });
      if (error instanceof Declined) text = t("dash.declined");
      else if (error instanceof ContractError) text = t("dash.failed", { reason: VAULT_ERRORS[error.code] ?? reason(error) });
      setNotice({ kind: "bad", text });
      return null;
    } finally {
      setBusy(null);
      if (await refresh()) void refreshHistory();
    }
  };

  /* -------------------------------------------------------------- actions */

  const createInvoice = (input: NewInvoice) => {
    if (vault === null || vaultId === null) return;
    setOpen(null);
    const json = encodeMeta({ merchant: merchantName, description: input.description });
    void send(async (signer) => {
      const { invoiceId } = await vault.createInvoice(signer, {
        asset: input.asset,
        amount: input.amount,
        expiresAt: BigInt(Math.floor(input.expires / 1000)),
        metaHash: metaHash(json),
      });
      localMeta.set(vaultId, invoiceId, json);
      setSelected(invoiceId);
      setFilter("all");
      setQuery("");
    });
  };

  /**
   * A paid invoice is released to the payout address and the fee account in
   * its own asset; without a trustline there, `settle` fails and the payment
   * waits. Which of the two has none, with a fix for the payout address when
   * that is the connected wallet. Null when both can receive the asset, or it
   * is one the app does not know.
   */
  const whoCannotReceive = async (contract: string): Promise<{ who: "payout" | "fee"; fix?: () => Promise<boolean> } | null> => {
    const asset = assetOf(contract);
    const config = data.config;
    if (asset === undefined || !asset.needsTrustline || config === null) return null;
    if (!(await canReceive(asset, config.payout))) {
      const payoutWallet = wallet !== null && wallet.publicKey() === config.payout;
      return { who: "payout", fix: payoutWallet ? async () => (await send((signer) => addTrustline(signer, asset))) !== null : undefined };
    }
    return (await canReceive(asset, config.feeRecipient)) ? null : { who: "fee" };
  };

  /** The same, asked before an invoice is made. */
  const checkAsset = async (contract: string): Promise<AssetProblem | null> => {
    const vars = { payout: shorten(data.config?.payout ?? "", 4), asset: codeOf(contract) };
    try {
      const found = await whoCannotReceive(contract);
      return found === null ? null : { error: t(found.who === "payout" ? "new.noPayoutTrust" : "new.noFeeTrust", vars), fix: found.fix };
    } catch (error) {
      return { error: t("dash.failed", { reason: reason(error) }) };
    }
  };

  const refund = (invoice: InvoiceView, to: string) => {
    if (vault === null) return;
    setOpen(null);
    void send((signer) => vault.refund(signer, invoice.id, to, invoice.held));
  };

  const cancel = (invoice: InvoiceView) => {
    if (vault !== null && isOwner) void send((signer) => vault.cancel(signer, invoice.id));
  };

  /**
   * Sets or removes (`null`) where the reconciler service sends this vault's
   * webhooks. The owner's wallet signs a request the service can check; that
   * request is a transaction that cannot be submitted, and it is not.
   */
  const saveHook = async (url: string | null): Promise<WebhookSaved> => {
    if (vaultId === null || wallet === null || !isOwner) return { error: t("dash.ownerOnly") };
    try {
      const nonce = await webhookNonce(vaultId);
      if (nonce === null) return { error: t("setup.noService") };
      const request = webhookProof(wallet.publicKey(), chain.networkPassphrase, { vaultId, url: url ?? "", nonce });
      const signed = await wallet.signTransaction(request, chain.networkPassphrase);
      const saved = await saveWebhook(vaultId, url, nonce, signed.toXDR());
      if (!("error" in saved)) {
        const webhook = await webhookStatus(vaultId);
        setData((now) => ({ ...now, webhook }));
      }
      return saved;
    } catch (error) {
      return { error: error instanceof Declined ? t("dash.declined") : reason(error) };
    }
  };

  const sendOut = (outgoing: Outgoing, to: string) => {
    if (vault === null) return;
    setOpen(null);
    void send((signer) => vault.withdrawUnallocated(signer, outgoing.token, to, outgoing.amount));
  };

  // Every invoice as a spreadsheet file, for the books. Made in the browser; nothing is uploaded.
  const exportCsv = () => {
    if (vaultId === null) return;
    const head = ["invoice", "description", "asset", "amount", "received", "status", "note", "expires", "address", "link"].map((name) => t(`csv.${name}`));
    const rows = [...views]
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((invoice) => [
        invoiceLabel(invoice.id),
        invoice.meta?.description ?? "",
        codeOf(invoice.asset),
        toAmountText(invoice.amount),
        toAmountText(invoice.received),
        t(`status.${invoice.status}`),
        ((attention) => (attention === null ? "" : t(`dash.note.${attention.kind}`, { amount: toAmountText(attention.amount) })))(attentionOf(invoice)),
        invoice.expires === null ? "" : new Date(invoice.expires).toISOString(),
        invoice.address,
        payLink(vaultId, invoice.id, invoice.metaJson),
      ]);
    // The mark at the start tells spreadsheets the file is UTF-8.
    const file = new Blob(["﻿", toCsv([head, ...rows])], { type: "text/csv;charset=utf-8" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(file);
    link.download = `waybill-${vaultId.slice(0, 8)}.csv`;
    link.click();
    // Not at once: the download has only just been handed to the browser.
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };

  let request: SendRequest | null = null;
  if (open !== null && typeof open === "object") {
    if ("refund" in open) request = refundRequest(t, open.refund, open.payers);
    else request = outgoingRequest(t, open.outgoing);
  }

  const saveKey = (address: string | null) => {
    if (vault === null || !isOwner) return;
    setOpen(null);
    void send((signer) => vault.setInvoicer(signer, address));
  };

  // Verify: replay the ledger in this browser and audit the vault's books.
  const runVerify = async () => {
    if (vault === null) return;
    setVerifyOut(t("dash.verifyRunning"));
    try {
      const report = await verify(vault, prefs.fromLedger ?? 0, await vaultRecording(vault.id));
      const mismatches = report.findings.filter((finding) => finding.level === "mismatch");
      const counts = { settlements: report.settlements, transfers: report.transfers, old: recordedOnly(report) };
      if (mismatches.length > 0) {
        setVerifyOut(`${t("dash.verifyBad", { n: mismatches.length })} ${mismatches.map((finding) => finding.message).join(" ")}`);
      } else if (!report.complete) setVerifyOut(t("dash.verifyPartial"));
      else setVerifyOut(t(counts.old > 0 ? "dash.verifyOkRecorded" : "dash.verifyOk", counts));
    } catch (error) {
      setVerifyOut(t("dash.verifyFailed", { reason: reason(error) }));
    }
  };

  // Set up: deploy a vault owned by the connected wallet.
  const deploy = async (input: { name: string; payout: string }) => {
    const owner = wallet ?? (await connect("wallet.setupHint"));
    const service = data.service;
    if (owner === null || service === null) return;
    const payout = input.payout || owner.publicKey();
    if (!isAddress(payout)) return;
    const deployed = await send(async (signer) => {
      setBusy(t("setup.deploying"));
      return Vault.deploy(chain, signer, Buffer.from(vaultCode(service.wasmHash), "hex"), {
        owner: owner.publicKey(),
        payout,
        reconciler: service.reconciler,
        feeRecipient: service.feeRecipient,
        feeBps: service.feeBps,
      });
    }, owner);
    if (deployed === null) return;
    vaultPrefs.set(deployed.vault.id, { name: input.name, fromLedger: deployed.receipt.ledger });
    vaultPrefs.setLast(deployed.vault.id);
    await registerVault(deployed.vault.id);
    router.push(dashboardHref(deployed.vault.id));
  };

  /* --------------------------------------------------------------- render */

  const waitingFor = views.find((invoice) => invoice.id.toString() === data.waiting?.invoice) ?? null;
  // A vault can have more invoices than the page reads: this one is named all the same, and then has no row to show.
  const putOffFor = views.find((invoice) => invoice.id.toString() === data.putOff?.invoice) ?? null;
  const showInvoice = (id: bigint) => {
    setFilter("all");
    setQuery("");
    setSelected(id);
  };
  const board = data.status === "ready" || data.status === "loading";
  const setup = data.status === "none" || data.status === "missing";
  const config = data.config;

  let terms = data.serviceChecked ? t("setup.noService") : t("common.loading");
  if (data.service !== null) {
    const { reconciler, feeBps, wasmHash } = data.service;
    terms = t("setup.terms", { reconciler: shorten(reconciler, 4), fee: feeBps / 100, code: vaultCode(wasmHash).slice(0, 8) });
  }

  const walletSlot =
    wallet === null ? (
      <button type="button" className="btn btn--blue" onClick={() => void connect()}>
        {t("wallet.connect")}
      </button>
    ) : (
      <p className="wallet mono" data-role={isOwner || config === null ? "owner" : "other"}>
        <span title={wallet.publicKey()}>{shorten(wallet.publicKey(), 4)}</span>
        {config === null ? null : <b>{t(isOwner ? "wallet.ownerTag" : "wallet.notOwner")}</b>}
        <button type="button" onClick={disconnect}>
          {t("wallet.disconnect")}
        </button>
      </p>
    );

  return (
    <>
      <AppHeader
        current="dashboard"
        right={
          <>
            {vaultId === null ? null : (
              <p className="contract mono">
                <small>VAULT</small>
                <span>{shorten(vaultId, 4)}</span>
                <span className="chip">{t("common.testnet")}</span>
              </p>
            )}
            <span>{walletSlot}</span>
          </>
        }
      />

      <main className="dash">
        <Banner status={data.status} config={config} wallet={wallet} isOwner={isOwner} onConnect={() => void connect()} />
        {waitingFor === null || data.waiting === null || config === null ? null : (
          <WaitingBanner
            invoice={waitingFor}
            code={data.waiting.code}
            payout={config.payout}
            // Another invoice or another wallet starts with a question of its own.
            key={`${waitingFor.id} ${wallet?.publicKey() ?? ""}`}
            look={whoCannotReceive}
            off={busy !== null}
            onShow={() => showInvoice(waitingFor.id)}
          />
        )}
        {data.putOff === null ? null : (
          <PutOffBanner putOff={data.putOff} words={data.lastError} onShow={putOffFor === null ? null : () => showInvoice(putOffFor.id)} />
        )}
        <div aria-live="polite">
          {busy !== null ? (
            <div className="msg">
              <span>
                <b>
                  <Spinner /> {busy}
                </b>
              </span>
            </div>
          ) : notice !== null ? (
            <div className={`msg${notice.kind ? ` msg--${notice.kind}` : ""}`}>
              <span>{notice.text}</span>
            </div>
          ) : null}
        </div>

        {setup ? (
          <SetupForms
            terms={terms}
            canCreate={data.service !== null && busy === null}
            connected={wallet !== null}
            missing={data.status === "missing" && notice === null}
            exampleHref={dashboardHref(shop?.vault ?? SHOP_VAULT)}
            onCreate={(input) => void deploy(input)}
            onOpen={(id) => {
              vaultPrefs.typed(id);
              router.push(dashboardHref(id));
            }}
          />
        ) : null}

        {board && vaultId !== null ? (
          <div>
            <div className="dash__head">
              <h1>
                <span style={{ margin: 0, color: "inherit" }}>{t("dash.title")}</span>
                <span>{merchantName}</span>
              </h1>
              <button type="button" className="btn btn--blue" disabled={!isOwner || busy !== null} onClick={() => setOpen("new")}>
                <ArrowIcon />
                <span>{t("dash.new")}</span>
              </button>
            </div>

            <Summary all={views} />

            <div className="work">
              <div className="work__main">
                <InvoiceTable
                  all={views}
                  loading={data.status === "loading"}
                  filter={filter}
                  query={query}
                  selected={selected}
                  onFilter={setFilter}
                  onQuery={setQuery}
                  onSelect={setSelected}
                  onExport={exportCsv}
                  fromCatalogue={shopHere !== null}
                  unread={firstRead(data.next) - 1n}
                />
                <Outside
                  strays={strays.shown}
                  other={[...strays.other]}
                  off={!isOwner || busy !== null}
                  isOwner={isOwner}
                  onSend={(outgoing) => setOpen({ outgoing })}
                />
                <section className="card recon">
                  <strong>{t("dash.recon")}</strong>
                  <span>{reconLine(data, t)}</span>
                  <button type="button" className="link" onClick={() => void runVerify()}>
                    <span>{t("dash.verify")}</span>
                    <RightIcon />
                  </button>
                  <output>{verifyOut}</output>
                </section>
              </div>

              <aside className="card detail" aria-live="polite">
                {selectedView === null ? (
                  <p className="detail__empty">{t("dash.pick")}</p>
                ) : (
                  <Detail
                    vaultId={vaultId}
                    merchant={merchantName}
                    invoice={selectedView}
                    activity={events === "read" ? (history?.of(selectedView.id) ?? []) : events}
                    recordedBefore={history?.recordedBefore ?? null}
                    isOwner={isOwner}
                    busy={busy !== null}
                    lang={lang}
                    onRefund={() => {
                      const invoice = data.invoices.get(selectedView.id);
                      if (history !== null && invoice !== undefined) setOpen({ refund: selectedView, payers: history.payers(selectedView.id, invoice) });
                    }}
                    onCancel={() => cancel(selectedView)}
                  />
                )}
              </aside>
            </div>
          </div>
        ) : null}
      </main>

      <footer className="foot" style={{ maxWidth: "none" }}>
        <span>
          {config === null
            ? ""
            : t("dash.vaultInfo", { owner: shorten(config.owner, 4), payout: shorten(config.payout, 4), fee: config.feeBps / 100 })}
        </span>
        <span className="foot__links">
          {board && data.invoicer !== undefined ? (
            <button type="button" className="link" onClick={() => setOpen("key")}>
              {t("key.footer", { value: data.invoicer ? shorten(data.invoicer, 4) : t("key.none") })}
            </button>
          ) : null}
          {board && data.webhook !== null ? (
            <button type="button" className="link" onClick={() => setOpen("hook")}>
              {t("hook.footer", { value: data.webhook.host ?? t("key.none") })}
            </button>
          ) : null}
          {/* With no vault open the ways to open one are the page itself. */}
          {board ? (
            <Link className="link" href="/dashboard/?new">
              {t("dash.switch")}
            </Link>
          ) : null}
        </span>
      </footer>

      {picker.dialog}
      <NewInvoiceDialog
        open={open === "new"}
        assets={ASSETS.map(({ code, contract }) => ({ code, contract }))}
        payout={config !== null && config.payout !== wallet?.publicKey() ? config.payout : null}
        onClose={() => setOpen(null)}
        onCheck={checkAsset}
        onCreate={createInvoice}
      />
      <SendDialog
        request={request}
        onClose={() => setOpen(null)}
        onSend={(to) => {
          if (open === null || typeof open !== "object") return;
          if ("refund" in open) refund(open.refund, to);
          else sendOut(open.outgoing, to);
        }}
      />
      <KeyDialog open={open === "key"} current={data.invoicer ?? null} owner={isOwner} onClose={() => setOpen(null)} onSave={saveKey} />
      <WebhookDialog
        open={open === "hook"}
        host={data.webhook?.host ?? null}
        failing={data.webhook?.failing ?? false}
        owner={isOwner}
        onClose={() => setOpen(null)}
        onSave={saveHook}
      />
    </>
  );
}

/**
 * What the refund dialog says and starts with. A refund sends everything held
 * for the invoice to one address, so it is filled in only when that one paid
 * all of it. Otherwise the owner chooses, and sees who paid what. Nor is it
 * filled in from the service's recording: the owner signs this, and the
 * recording is the word of a server.
 */
export function refundRequest(t: ReturnType<typeof useT>, invoice: InvoiceView, payers: Payers): SendRequest {
  const payer = onlyPayer(payers);
  const vars = { amount: money(invoice.held), asset: codeOf(invoice.asset), n: payers.from.length };
  return {
    title: t("refund.title", vars),
    hint: t(payer !== null ? "refund.toHint" : payers.recorded ? "refund.toRecorded" : payers.unknown === 0n ? "refund.toMany" : "refund.toUnknown", vars),
    button: t("refund.send"),
    to: payer ?? "",
    senders: payer !== null ? [] : payers.from.map(({ address, amount }) => ({ address, amount: `${money(amount)} ${vars.asset}` })),
    recorded: payers.recorded,
  };
}

/** The same for funds outside invoices: a transfer that goes back, or what the owner takes out. */
export function outgoingRequest(t: ReturnType<typeof useT>, { token, amount, to, recorded, payers }: Outgoing): SendRequest {
  const from = payers?.from ?? (recorded ? [{ address: recorded, amount }] : []);
  const vars = { amount: money(amount), asset: codeOf(token), n: from.length };
  return {
    title: t(to || from.length > 0 ? "stray.backTitle" : "stray.withdrawTitle", vars),
    hint: t(from.length > 1 ? "stray.backMany" : from.length === 1 ? "stray.backRecorded" : to ? "stray.backHint" : "stray.withdrawHint", vars),
    button: t("stray.send"),
    to,
    senders: from.map((sender) => ({ address: sender.address, amount: `${money(sender.amount)} ${vars.asset}` })),
    recorded: recorded !== null || payers?.recorded === true,
  };
}

function reconLine(data: Data, t: ReturnType<typeof useT>): string {
  let watching = t("dash.reconUnknown");
  if (data.service !== null && data.config !== null) {
    if (data.config.reconciler !== data.service.reconciler) watching = t("dash.reconOther");
    else if (data.watched !== null) watching = t(data.watched ? "dash.reconWatching" : "dash.reconNotWatching");
  }
  const cursor = data.cursor === null ? t("dash.reconNone") : t("dash.reconSub", { ledger: ledgerOf(data.cursor) });
  return `${watching} · ${cursor}`;
}

function Banner(props: { status: Data["status"]; config: VaultConfig | null; wallet: Wallet | null; isOwner: boolean; onConnect: () => void }) {
  const t = useT();
  if (props.status !== "ready" || props.config === null || props.isOwner) return null;
  const readOnly = props.wallet === null;
  return (
    <div className={`msg${readOnly ? "" : " msg--warn"} banner`}>
      <span>{readOnly ? t("dash.readonly") : t("dash.wrong", { owner: shorten(props.config.owner, 4) })}</span>
      <button type="button" className="link" onClick={props.onConnect}>
        {readOnly ? t("wallet.connect") : t("wallet.switch")}
        <RightIcon />
      </button>
    </div>
  );
}

/**
 * A paid invoice whose token refuses to pay it out, and what to do about it.
 * The service says that one waits; whose account is the trouble is read here.
 */
function WaitingBanner(props: {
  invoice: InvoiceView;
  code: number;
  payout: string;
  look: (asset: string) => Promise<{ who: "payout" | "fee"; fix?: () => Promise<boolean> } | null>;
  off: boolean;
  onShow: () => void;
}) {
  const t = useT();
  const [found, setFound] = useState<Awaited<ReturnType<typeof props.look>>>(null);
  const { asset, id } = props.invoice;
  // Asked again and again: the first question can fail, and once one account
  // is put right the other can be the trouble. Without an answer the token's
  // own error is shown, which is always known.
  usePoll(() => props.look(asset).then(setFound, () => undefined), POLL_MS);

  const vars = { asset: codeOf(asset), payout: shorten(props.payout, 4), code: props.code };
  return (
    <div className="msg msg--warn banner" role="status">
      <span>
        <b>{t("wait.title", { n: invoiceLabel(id) })}</b>
        {t(found === null ? "wait.other" : `wait.${found.who}`, vars)} {t("wait.rest")}
      </span>
      {found?.fix === undefined ? (
        <button type="button" className="link" onClick={props.onShow}>
          {t("wait.show")}
          <RightIcon />
        </button>
      ) : (
        <button type="button" className="link" disabled={props.off} onClick={() => void found.fix?.()}>
          {t("new.fixTrust", vars)}
          <RightIcon />
        </button>
      )}
    </div>
  );
}

/**
 * A payment that has arrived and that the service does not settle for now,
 * and why: what settling it costs. There is nothing for the owner to put
 * right, only to know, and that every payment after it waits as well.
 */
export function PutOffBanner({ putOff, words, onShow }: { putOff: PutOff; words: string | null; onShow: (() => void) | null }) {
  const t = useT();
  return (
    <div className="msg msg--warn banner" role="status">
      <span>
        <b>{t("putOff.title", { n: invoiceLabel(Number(putOff.invoice)) })}</b>
        {t(`putOff.${putOff.by}`)} {t("putOff.rest")}
        {words === null ? null : (
          <details>
            <summary>{t("putOff.words")}</summary>
            <span lang="en">{words}</span>
          </details>
        )}
      </span>
      {onShow === null ? null : (
        <button type="button" className="link" onClick={onShow}>
          {t("wait.show")}
          <RightIcon />
        </button>
      )}
    </div>
  );
}

/** Totals per asset: amounts in different assets are never added together. */
function Summary({ all }: { all: InvoiceView[] }) {
  const t = useT();
  const assets = [...new Set(all.map((invoice) => invoice.asset))];
  if (assets.length === 0) assets.push(ASSETS[0]?.contract ?? "");
  const cells: [label: string, keep: (invoice: InvoiceView) => boolean, pick: (invoice: InvoiceView) => bigint][] = [
    ["dash.sumAwaiting", (invoice) => invoice.status === "awaiting" || invoice.status === "partial", (invoice) => invoice.due],
    ["dash.sumHeld", (invoice) => invoice.held > 0n, (invoice) => invoice.held],
    ["dash.sumPaid", (invoice) => invoice.status === "paid", (invoice) => invoice.paidOut],
  ];
  return (
    <dl className="card summary">
      {cells.map(([label, keep, pick]) => (
        <div key={label}>
          <dt>{t(label)}</dt>
          {assets.map((asset) => {
            const list = all.filter((invoice) => invoice.asset === asset && keep(invoice));
            const amount = list.reduce((sum, invoice) => sum + pick(invoice), 0n);
            const vars = { asset: codeOf(asset), n: list.length };
            return (
              <dd key={asset}>
                {money(amount)} <small>{list.length === 1 ? t("dash.countOne", vars) : t("dash.count", vars)}</small>
              </dd>
            );
          })}
        </div>
      ))}
    </dl>
  );
}

export function InvoiceTable(props: {
  all: InvoiceView[];
  loading: boolean;
  filter: Filter;
  query: string;
  selected: bigint | null;
  onFilter: (filter: Filter) => void;
  onQuery: (query: string) => void;
  onSelect: (id: bigint) => void;
  onExport: () => void;
  /** This is the demo shop's vault, and what its invoices are about was told apart with the shop's public catalogue. */
  fromCatalogue: boolean;
  /** How many older invoices the vault has that were not read. */
  unread: bigint;
}) {
  const t = useT();
  const { lang } = useLanguage();
  const { all } = props;
  const query = props.query.trim().toLowerCase();
  const visible = all
    .filter((invoice) => matches(invoice, props.filter))
    .filter(
      (invoice) =>
        !query || invoiceLabel(invoice.id).includes(query) || (invoice.meta?.description.toLowerCase().includes(query) ?? false),
    )
    .sort((a, b) => (a.id < b.id ? 1 : -1));
  const empty = props.loading ? t("dash.loading") : all.length === 0 ? t("dash.empty") : t("dash.none");
  // What a dash stands for, said once under the table rather than in every row.
  const note = visible.some((invoice) => invoice.meta === null) ? "dash.noDescNote" : props.fromCatalogue && visible.length > 0 ? "dash.catalogueNote" : null;

  return (
    <section className="card">
      <div className="table__tools">
        <div className="filters" role="group" aria-label={t("dash.thStatus")}>
          {FILTERS.map((filter) => {
            const count = all.filter((invoice) => matches(invoice, filter)).length;
            const label = filter === "all" ? t("dash.all") : filter === "attention" ? t("dash.attention") : t(`status.${filter}`);
            return (
              <button key={filter} type="button" aria-pressed={props.filter === filter} onClick={() => props.onFilter(filter)}>
                {label} <small>{count}</small>
              </button>
            );
          })}
        </div>
        <input
          className="search"
          type="search"
          placeholder={t("dash.search")}
          aria-label={t("dash.searchName")}
          value={props.query}
          onChange={(event) => props.onQuery(event.target.value)}
        />
      </div>
      <table>
        <thead>
          <tr>
            <th>{t("dash.thInvoice")}</th>
            <th>{t("dash.thDesc")}</th>
            <th className="num">{t("dash.thAmount")}</th>
            <th className="num">{t("dash.thReceived")}</th>
            <th>{t("dash.thStatus")}</th>
            <th className="num">{t("dash.thExpires")}</th>
          </tr>
        </thead>
        <tbody>
          {visible.length === 0 ? (
            <tr>
              <td className="table__empty" colSpan={6}>
                {empty}
              </td>
            </tr>
          ) : (
            visible.map((invoice) => {
              const date = invoice.status === "paid" ? t("status.paid") : invoice.expires === null ? "—" : shortDate(lang, invoice.expires);
              const description = invoice.meta?.description;
              const attention = attentionOf(invoice);
              return (
                <tr
                  key={invoice.id.toString()}
                  tabIndex={0}
                  aria-selected={invoice.id === props.selected}
                  onClick={() => props.onSelect(invoice.id)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      props.onSelect(invoice.id);
                    }
                  }}
                >
                  <td className="no">{invoiceLabel(invoice.id)}</td>
                  <td className={`desc${description === undefined ? " is-missing" : ""}`}>{description ?? <span title={t("dash.noDesc")}>—</span>}</td>
                  <td className="num amount">
                    {money(invoice.amount)} <small>{codeOf(invoice.asset)}</small>
                  </td>
                  <td className={`num rec${invoice.received > 0n ? "" : " zero"}`}>{money(invoice.received)}</td>
                  <td className="st">
                    <StatusChip kind={chipKind(invoice.status)} label={t(`status.${invoice.status}`)} />
                    {attention === null ? null : (
                      <small className="st__note">{t(`dash.note.${attention.kind}`, { amount: money(attention.amount) })}</small>
                    )}
                  </td>
                  <td className="num date">{date}</td>
                </tr>
              );
            })
          )}
        </tbody>
      </table>
      {note === null ? null : <p className="table__note">{t(note)}</p>}
      {props.unread > 0n ? <p className="table__note">{t("dash.unreadNote", { most: MOST_INVOICES, n: props.unread })}</p> : null}
      <p className="table__foot">
        <span>{t("dash.total", { n: all.length })}</span>
        <button type="button" className="link" disabled={all.length === 0} onClick={props.onExport}>
          {t("dash.export")}
        </button>
      </p>
    </section>
  );
}

const STRAY_KEYS: Record<Stray["reason"], string> = {
  "no invoice number": "stray.noNumber",
  "unknown invoice": "stray.unknown",
  "wrong asset": "stray.wrongAsset",
  "invoice closed": "stray.closed",
  "invoice expired": "stray.expired",
  "too small to count": "stray.small",
  "sent before the invoice": "stray.early",
  "passed over": "stray.passed",
};

/** What goes out when a stray is sent back. The address stays empty when only the recording says whose it is. */
export const sendBack = ({ token, amount, from, recorded }: Stray): Outgoing => ({ token, amount, to: recorded ? "" : from, recorded: recorded ? from : null });

/** The same for the small ones of an invoice, which go out in one transfer. When several sent them, the owner chooses where to. */
export function sendBackSmall({ token, amount, payers }: SmallStrays): Outgoing {
  const payer = onlyPayer(payers);
  return payer !== null ? { token, amount, to: payer, recorded: null } : { token, amount, to: "", recorded: null, payers };
}

function OutsideRow(props: { what: string; from: string; address?: string; amount: bigint; token: string; action: string; off: boolean; onSend: () => void }) {
  return (
    <li>
      <span>
        {props.what}
        <small title={props.address}>{props.from}</small>
      </span>
      <b>
        {money(props.amount)} <small>{codeOf(props.token)}</small>
      </b>
      <button type="button" className="btn btn--ghost btn--small" disabled={props.off} onClick={props.onSend}>
        {props.action}
      </button>
    </li>
  );
}

/**
 * Funds the vault holds that belong to no invoice: each transfer that was
 * not counted, with why, and a way to send it back. Those too small to count
 * are one row for each invoice, with what they come to. Drawn only when there
 * is something to show.
 */
export function Outside(props: {
  strays: Stray[];
  /** Per token: funds outside invoices that no listed transfer explains. */
  other: [token: string, amount: bigint][];
  off: boolean;
  isOwner: boolean;
  onSend: (outgoing: Outgoing) => void;
}) {
  const t = useT();
  if (props.strays.length === 0 && props.other.length === 0) return null;
  return (
    <section className="card outside" aria-labelledby="outside-title">
      <div className="outside__head">
        <h2 id="outside-title">{t("stray.title")}</h2>
        <p>{t("stray.lede")}</p>
      </div>
      <ul>
        {rowsOf(props.strays).map((row) => {
          const id = row.muxId === null ? "" : invoiceLabel(row.muxId);
          const shared = { amount: row.amount, token: row.token, action: t("stray.sendBack"), off: props.off };
          if (!("payers" in row)) {
            const from = t(row.recorded ? "stray.fromRecorded" : "stray.from", { who: shorten(row.from, 4), ledger: row.ledger });
            return <OutsideRow key={row.key} what={t(STRAY_KEYS[row.reason], { id })} from={from} address={row.from} onSend={() => props.onSend(sendBack(row))} {...shared} />;
          }
          const { from: senders, recorded } = row.payers;
          const only = senders.length === 1 ? senders[0]?.address : undefined;
          const who = only === undefined ? t("stray.addresses", { n: senders.length }) : shorten(only, 4);
          const from = t(recorded ? "stray.fromRecorded" : "stray.from", { who, ledger: row.ledgers });
          return <OutsideRow key={row.key} what={t("stray.smalls", { n: row.count, id })} from={from} address={only} onSend={() => props.onSend(sendBackSmall(row))} {...shared} />;
        })}
        {props.other.map(([token, amount]) => (
          <OutsideRow
            key={token}
            what={t("stray.other")}
            from={t("stray.otherSub")}
            amount={amount}
            token={token}
            action={t("stray.withdraw")}
            off={props.off}
            onSend={() => props.onSend({ token, amount, to: "", recorded: null })}
          />
        ))}
      </ul>
      {props.isOwner ? null : <p className="outside__foot">{t("dash.ownerOnly")}</p>}
    </section>
  );
}

export function Detail(props: {
  vaultId: string;
  /** The business name, for the message that goes with a shared pay link. */
  merchant: string;
  invoice: InvoiceView;
  /** What happened to it, oldest first; or that this is still being read, or late. */
  activity: Activity[] | "reading" | "late";
  /** Entries from ledgers before this one come from the service's recording. Null when none do. */
  recordedBefore: number | null;
  isOwner: boolean;
  busy: boolean;
  lang: "en" | "id";
  onRefund: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  const { invoice } = props;
  // The released contract takes no invoice of nothing. Another one can say that it has one, and dividing by it throws.
  const share = invoice.amount > 0n ? Number((invoice.received * 100n) / invoice.amount) : 0;
  const open = invoice.status === "awaiting" || invoice.status === "partial";
  const right = !open
    ? t(`status.${invoice.status}`)
    : t("dash.toGo", { amount: money(invoice.due), date: invoice.expires === null ? "—" : shortDate(props.lang, invoice.expires) });
  const link = payLink(props.vaultId, invoice.id, invoice.metaJson);
  const description = invoice.meta?.description;
  // The bill as a chat message: who it is from, what is still due, and the link.
  const message = t("share.text", {
    id: invoiceLabel(invoice.id),
    merchant: props.merchant,
    what: description ? ` (${description})` : "",
    amount: money(invoice.due),
    asset: codeOf(invoice.asset),
    link,
  });
  const canRefund = invoice.held > 0n;
  const off = !props.isOwner || props.busy;
  const attention = attentionOf(invoice);

  return (
    <>
      <div className="detail__head">
        <p className="invoice__no mono">
          {t("pay.invoice")} {invoiceLabel(invoice.id)}
        </p>
        <StatusChip
          kind={chipKind(invoice.status)}
          label={invoice.status === "awaiting" ? t("status.awaitingPayment") : t(`status.${invoice.status}`)}
        />
      </div>
      {/* Without a description the invoice is its number, which stands above. */}
      {description === undefined ? null : <h2>{description}</h2>}
      <p className="detail__amount">
        {money(invoice.amount)} <small>{codeOf(invoice.asset)}</small>
      </p>
      <div className="bar" role="img" aria-label={`${share}%`}>
        <i style={{ width: `${Math.min(100, share)}%` }} />
      </div>
      <p className="detail__split">
        <span>{t("dash.received", { amount: money(invoice.received) })}</span>
        <span>{right}</span>
      </p>
      {attention === null ? null : (
        <Message
          kind={attention.kind === "short" ? "" : "warn"}
          className="detail__attention"
          title={t(`dash.attn.${attention.kind}`, { amount: money(attention.amount), asset: codeOf(invoice.asset) })}
        />
      )}
      <hr />
      <h3>{t("dash.deposit")}</h3>
      <div className="address">
        <code title={invoice.address}>{shorten(invoice.address, 14)}</code>
        <CopyButton className="copy" text={invoice.address} label={t("common.copy")} />
      </div>
      <div className="detail__actions">
        <a className="link" href={link} target="_blank" rel="noopener">
          {t("dash.openPay")}
          <RightIcon />
        </a>
        <CopyButton className="link" text={link} label={t("dash.copyLink")} />
        {open ? (
          <a className="link" href={whatsappLink(message)} target="_blank" rel="noopener">
            {t("dash.whatsapp")}
            <RightIcon />
          </a>
        ) : null}
      </div>
      <hr />
      <h3>{t("dash.activity")}</h3>
      <ActivityList activity={props.activity} asset={codeOf(invoice.asset)} recordedBefore={props.recordedBefore} />
      {canRefund || open ? (
        <>
          <hr />
          <div className="detail__actions">
            {canRefund ? (
              <button type="button" className="btn btn--ghost btn--small" disabled={off} onClick={props.onRefund}>
                {t("dash.refund", { amount: money(invoice.held) })}
              </button>
            ) : null}
            {open ? (
              <button type="button" className="btn btn--danger btn--small" disabled={off} onClick={props.onCancel}>
                {t("dash.cancelInvoice")}
              </button>
            ) : null}
            {props.isOwner ? null : <small>{t("dash.ownerOnly")}</small>}
          </div>
        </>
      ) : null}
    </>
  );
}

/**
 * What happened to one invoice, newest first. It never just goes on loading:
 * a read that is late, and an invoice whose events nobody serves any more, are
 * each said in a sentence.
 */
export function ActivityList({ activity, asset, recordedBefore }: { activity: Activity[] | "reading" | "late"; asset: string; recordedBefore: number | null }) {
  const t = useT();
  if (typeof activity === "string") return <p className="detail__empty">{t(activity === "reading" ? "common.loading" : "dash.activityLate")}</p>;
  if (activity.length === 0) return <p className="detail__empty">{t("dash.activityNone")}</p>;
  const line = (entry: Activity): [title: string, extra: string] => {
    switch (entry.type) {
      case "created":
        return [t("dash.actCreated"), ""];
      case "received":
        return [t("dash.actReceived", { amount: money(entry.amount), asset }), entry.from === null ? "" : t("dash.from", { who: shorten(entry.from, 4) })];
      case "paid":
        return [t("dash.actPaid", { amount: money(entry.net), asset }), t("dash.fee", { amount: money(entry.fee) })];
      case "refunded":
        return [t("dash.actRefunded", { amount: money(entry.amount), asset }), shorten(entry.to, 4)];
      case "cancelled":
        return [t("dash.actCancelled"), ""];
    }
  };
  return (
    <>
      <ol className="activity">
        {[...activity].reverse().map((entry, index) => {
          const [title, extra] = line(entry);
          return (
            <li key={`${entry.ledger}-${entry.type}-${index}`}>
              {title}
              <small>
                ledger {entry.ledger}
                {extra === "" ? null : ` · ${extra}`}
              </small>
            </li>
          );
        })}
      </ol>
      {activity.some((entry) => entry.ledger < (recordedBefore ?? 0)) ? <p className="detail__recorded">{t("dash.activityRecorded")}</p> : null}
    </>
  );
}
