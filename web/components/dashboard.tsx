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
  ContractError,
  ledgerOf,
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
  EXAMPLE_VAULT,
  vaultRecording,
  registerVault,
  saveWebhook,
  serviceInfo,
  vaultWatch,
  webhookNonce,
  webhookStatus,
  type ServiceInfo,
  type WaitingPayout,
  type WebhookStatus,
} from "../lib/config.ts";
import {
  encodeMeta,
  attentionOf,
  findStrays,
  History,
  loadInvoices,
  localMeta,
  metaHash,
  payLink,
  toView,
  vaultPrefs,
  withinFunds,
  type InvoiceView,
  type Stray,
  type ViewStatus,
} from "../lib/data.ts";
import { money, toAmountText, toCsv } from "../lib/format.ts";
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
const FILTERS = ["all", "awaiting", "partial", "paid", "attention"] as const;
type Filter = (typeof FILTERS)[number];
/** Whether `invoice` shows under `filter`. "attention" gathers what needs doing, whatever its status. */
const matches = (invoice: InvoiceView, filter: Filter) =>
  filter === "all" || (filter === "attention" ? attentionOf(invoice) !== null : invoice.status === filter);

const dashboardHref = (vault: string) => `/dashboard/?vault=${vault}`;
const chipKind = (status: ViewStatus) => (status === "refunded" ? "cancelled" : status);
/** Short name of an invoice's asset, or a shortened contract id for a token the app doesn't know. */
const codeOf = (contract: string) => assetOf(contract)?.code ?? shorten(contract, 4);

/** The vault named by the link, or the last one opened here when the link names none. */
function chosenVault(params: URLSearchParams): string | null {
  if (params.has("new")) return null;
  const vault = params.get("vault");
  if (vault === null) return vaultPrefs.last();
  return StrKey.isValidContract(vault) ? vault : null;
}

/**
 * A new dashboard for every vault, so nothing read from one is shown for
 * another. The vault comes from the link or this browser's storage, which the
 * server does not have, so until hydration only the header is drawn.
 */
export function DashboardPage() {
  const hydrated = useHydrated();
  const params = useSearchParams();
  const vaultId = useMemo(
    () => (hydrated ? chosenVault(new URLSearchParams(params.toString())) : null),
    [hydrated, params],
  );
  if (!hydrated) return <AppHeader current="dashboard" />;
  return <Dashboard key={vaultId ?? "none"} vaultId={vaultId} />;
}

interface Data {
  status: "none" | "loading" | "ready" | "missing";
  config: VaultConfig | null;
  invoices: Map<bigint, Invoice>;
  cursor: Position | null;
  /** The checkout key: null when none is set, undefined on vaults without the role. */
  invoicer: string | null | undefined;
  /** Per token: what the vault holds outside invoices. */
  outside: Map<string, bigint>;
  watched: boolean | null;
  /** A paid invoice that the service cannot settle until an account is put right. */
  waiting: WaitingPayout | null;
  /** The vault's webhook at the reconciler service, when that service watches the vault. */
  webhook: WebhookStatus | null;
  service: ServiceInfo | null;
  serviceChecked: boolean;
}

type Notice = { kind: "bad" | "good" | ""; text: string };
/** Funds outside invoices on their way out: a stray going back to its sender, or the rest to an address the owner types. */
interface Outgoing {
  token: string;
  amount: bigint;
  to: string;
}
type Open = null | "new" | "key" | "hook" | { refund: InvoiceView; payer: string } | { outgoing: Outgoing };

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
    cursor: null,
    invoicer: undefined,
    outside: new Map(),
    watched: null,
    waiting: null,
    webhook: null,
    service: null,
    serviceChecked: false,
  });
  const dataRef = useRef(data);
  dataRef.current = data;
  /** Bumped whenever the history has read something new. */
  const [historyReady, setHistoryReady] = useState(false);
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

  const isOwner = wallet !== null && wallet.publicKey() === data.config?.owner;
  const merchantName = prefs.name ?? (data.config === null ? "" : shorten(data.config.owner, 4));

  const views = useMemo(
    () =>
      vaultId === null
        ? []
        : [...data.invoices].map(([id, invoice]) => toView(vaultId, id, invoice, localMeta.get(vaultId, id))),
    [vaultId, data.invoices],
  );
  const selectedView = views.find((invoice) => invoice.id === selected) ?? null;

  // Transfers that reached the vault and no invoice took, as far as the vault can still send them back.
  const strays = useMemo(() => {
    if (history === null || !historyReady) return { shown: [] as Stray[], other: new Map<string, bigint>() };
    const found = findStrays({
      transfers: history.incoming(),
      ownEvents: history.events(),
      invoices: data.invoices,
      cursor: data.cursor,
      now: Math.floor(Date.now() / 1000),
      tokens: new Set(data.outside.keys()),
    });
    return withinFunds(found, data.outside);
    // `historyVersion` stands for the history's contents, which change in place.
  }, [history, historyReady, historyVersion, data.invoices, data.cursor, data.outside]);

  /* ------------------------------------------------------------ the chain */

  const refreshService = useCallback(
    async (config: VaultConfig | null) => {
      const service = dataRef.current.service ?? (await serviceInfo());
      let { watched, waiting } = dataRef.current;
      if (vaultId !== null && service !== null && config?.reconciler === service.reconciler) {
        const watch = await vaultWatch(vaultId);
        watched = watch?.watched ?? null;
        waiting = watch?.waiting ?? null;
        // A vault that names this reconciler but isn't on its list yet: add it.
        if (watched === false) watched = await registerVault(vaultId);
      }
      const webhook = vaultId !== null && watched === true ? await webhookStatus(vaultId) : null;
      setData((now) => ({ ...now, service, watched, waiting, webhook, serviceChecked: true }));
    },
    [vaultId],
  );

  const refreshing = useRef(false);
  /** Reads the vault again. Resolves true once the vault has been read. */
  const refresh = useCallback(async (): Promise<boolean> => {
    if (vault === null || vaultId === null || refreshing.current || dataRef.current.status === "missing") return false;
    refreshing.current = true;
    let config = dataRef.current.config;
    try {
      if (config === null) {
        try {
          config = await vault.config();
          vaultPrefs.setLast(vaultId);
        } catch (error) {
          // A contract id with no vault behind it. Network trouble just retries.
          if (/MissingValue|not found|non-existent/i.test(reason(error)) || error instanceof ContractError) {
            setData((now) => ({ ...now, status: "missing" }));
            vaultPrefs.setLast(null);
            return false;
          }
          throw error;
        }
      }
      const [invoices, cursor, invoicer] = await Promise.all([loadInvoices(vault), vault.cursor(), vault.invoicer()]);
      // Only the tokens the app knows and the ones this vault bills in: anyone
      // can point a made-up token's events at a vault.
      const tokens = new Set([...ASSETS.map((asset) => asset.contract), ...[...invoices.values()].map((invoice) => invoice.asset)]);
      const amounts = await Promise.all([...tokens].map((token) => vault.unallocated(token).catch(() => 0n)));
      const outside = new Map([...tokens].map((token, index) => [token, amounts[index] ?? 0n]));
      setData((now) => ({ ...now, status: "ready", config, invoices, cursor, invoicer, outside }));
      setSelected((now) => now ?? [...invoices.keys()].at(-1) ?? null);
      return true;
    } catch {
      return false; // offline: keep what was last read and try again on the next tick
    } finally {
      refreshing.current = false;
      void refreshService(config);
    }
  }, [vault, vaultId, refreshService]);

  const historyRunning = useRef(false);
  const recordingAsked = useRef<History | null>(null);
  const refreshHistory = useCallback(async () => {
    if (history === null || vaultId === null || historyRunning.current) return;
    historyRunning.current = true;
    try {
      // Once per vault: what the RPC no longer serves comes from the service's recording, if it has one.
      if (recordingAsked.current !== history) {
        recordingAsked.current = history;
        history.useRecording(await vaultRecording(vaultId));
      }
      if (await history.refresh()) setHistoryVersion((version) => version + 1);
      setHistoryReady(true);
    } catch {
      /* the next tick tries again */
    } finally {
      historyRunning.current = false;
    }
  }, [history, vaultId]);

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
    if ("refund" in open) {
      request = {
        title: t("refund.title", { amount: money(open.refund.held), asset: codeOf(open.refund.asset) }),
        hint: t("refund.toHint"),
        button: t("refund.send"),
        to: open.payer,
      };
    } else {
      const { token, amount, to } = open.outgoing;
      const vars = { amount: money(amount), asset: codeOf(token) };
      request = {
        title: t(to ? "stray.backTitle" : "stray.withdrawTitle", vars),
        hint: t(to ? "stray.backHint" : "stray.withdrawHint"),
        button: t("stray.send"),
        to,
      };
    }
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
      return Vault.deploy(chain, signer, Buffer.from(service.wasmHash, "hex"), {
        owner: owner.publicKey(),
        payout,
        reconciler: service.reconciler,
        feeRecipient: service.feeRecipient,
        feeBps: service.feeBps,
      });
    }, owner);
    if (deployed === null) return;
    vaultPrefs.set(deployed.vault.id, { name: input.name, fromLedger: deployed.receipt.ledger });
    await registerVault(deployed.vault.id);
    router.push(dashboardHref(deployed.vault.id));
  };

  /* --------------------------------------------------------------- render */

  const waitingFor = views.find((invoice) => invoice.id.toString() === data.waiting?.invoice) ?? null;
  const board = data.status === "ready" || data.status === "loading";
  const setup = data.status === "none" || data.status === "missing";
  const config = data.config;

  let terms = data.serviceChecked ? t("setup.noService") : t("common.loading");
  if (data.service !== null) {
    terms = t("setup.terms", { reconciler: shorten(data.service.reconciler, 4), fee: data.service.feeBps / 100 });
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
            onShow={() => {
              setFilter("all");
              setQuery("");
              setSelected(waitingFor.id);
            }}
          />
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
            exampleHref={dashboardHref(EXAMPLE_VAULT)}
            onCreate={(input) => void deploy(input)}
            onOpen={(id) => router.push(dashboardHref(id))}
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
                    activity={historyReady ? (history?.of(selectedView.id) ?? []) : null}
                    recordedBefore={history?.recordedBefore ?? null}
                    isOwner={isOwner}
                    busy={busy !== null}
                    lang={lang}
                    onRefund={() => setOpen({ refund: selectedView, payer: history?.lastPayer(selectedView.id) ?? "" })}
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
          <Link className="link" href="/dashboard/?new">
            {t("dash.switch")}
          </Link>
        </span>
      </footer>

      {picker.dialog}
      <NewInvoiceDialog
        open={open === "new"}
        assets={ASSETS.map(({ code, contract }) => ({ code, contract }))}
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

function InvoiceTable(props: {
  all: InvoiceView[];
  loading: boolean;
  filter: Filter;
  query: string;
  selected: bigint | null;
  onFilter: (filter: Filter) => void;
  onQuery: (query: string) => void;
  onSelect: (id: bigint) => void;
  onExport: () => void;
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

  return (
    <section className="card">
      <div className="table__tools">
        <div className="filters" role="group" aria-label="Status">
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
          aria-label="Search invoices"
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
                  <td className={`desc${description === undefined ? " is-missing" : ""}`}>{description ?? t("dash.noDesc")}</td>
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
  "passed over": "stray.passed",
};

/**
 * Funds the vault holds that belong to no invoice: each transfer that was
 * not counted, with why, and a way to send it back. Drawn only when there is
 * something to show.
 */
function Outside(props: {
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
        {props.strays.map((stray) => (
          <li key={stray.key}>
            <span>
              {t(STRAY_KEYS[stray.reason], { id: stray.muxId === null ? "" : invoiceLabel(stray.muxId) })}
              <small title={stray.from}>{t("stray.from", { who: shorten(stray.from, 4), ledger: stray.ledger })}</small>
            </span>
            <b>
              {money(stray.amount)} <small>{codeOf(stray.token)}</small>
            </b>
            <button
              type="button"
              className="btn btn--ghost btn--small"
              disabled={props.off}
              onClick={() => props.onSend({ token: stray.token, amount: stray.amount, to: stray.from })}
            >
              {t("stray.sendBack")}
            </button>
          </li>
        ))}
        {props.other.map(([token, amount]) => (
          <li key={token}>
            <span>
              {t("stray.other")}
              <small>{t("stray.otherSub")}</small>
            </span>
            <b>
              {money(amount)} <small>{codeOf(token)}</small>
            </b>
            <button type="button" className="btn btn--ghost btn--small" disabled={props.off} onClick={() => props.onSend({ token, amount, to: "" })}>
              {t("stray.withdraw")}
            </button>
          </li>
        ))}
      </ul>
      {props.isOwner ? null : <p className="outside__foot">{t("dash.ownerOnly")}</p>}
    </section>
  );
}

function Detail(props: {
  vaultId: string;
  /** The business name, for the message that goes with a shared pay link. */
  merchant: string;
  invoice: InvoiceView;
  /** Null while the history is still being read. */
  activity: ReturnType<History["of"]> | null;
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
  const share = Number((invoice.received * 100n) / invoice.amount);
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
      <h2>{invoice.meta?.description ?? t("dash.noDesc")}</h2>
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
      <ol className="activity">
        {props.activity === null ? (
          <li>{t("common.loading")}</li>
        ) : (
          [...props.activity].reverse().map((entry, index) => {
            let title = t("dash.actCreated");
            let extra = "";
            if (entry.type === "received") {
              title = t("dash.actReceived", { amount: money(entry.amount), asset: codeOf(invoice.asset) });
              if (entry.from !== null) extra = ` · ${t("dash.from", { who: shorten(entry.from, 4) })}`;
            } else if (entry.type === "paid") {
              title = t("dash.actPaid", { amount: money(entry.net), asset: codeOf(invoice.asset) });
              extra = ` · ${t("dash.fee", { amount: money(entry.fee) })}`;
            } else if (entry.type === "refunded") {
              title = t("dash.actRefunded", { amount: money(entry.amount), asset: codeOf(invoice.asset) });
              extra = ` · ${shorten(entry.to, 4)}`;
            } else if (entry.type === "cancelled") title = t("dash.actCancelled");
            return (
              <li key={`${entry.ledger}-${entry.type}-${index}`}>
                {title}
                <small>
                  ledger {entry.ledger}
                  {extra}
                </small>
              </li>
            );
          })
        )}
      </ol>
      {props.recordedBefore !== null && props.activity?.some((entry) => entry.ledger < (props.recordedBefore ?? 0)) ? (
        <p className="detail__recorded">{t("dash.activityRecorded")}</p>
      ) : null}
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
