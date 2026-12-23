"use client";
// Pay page. One invoice, named by ?vault= and ?id= in the link, read from the
// vault on testnet. Paying is a plain token transfer to the invoice's deposit
// address; the page then waits for the reconciler to settle it.
import { Address, nativeToScVal, Networks, StrKey, type Transaction } from "@stellar/stellar-sdk";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { Vault, type Invoice, type Signer } from "../../packages/sdk/src/index.ts";
import { useAsk } from "../hooks/ask.ts";
import { useHydrated } from "../hooks/hydrated.ts";
import { useLanguage, useT } from "../hooks/language.tsx";
import { usePoll } from "../hooks/poll.ts";
import { assetOf, chain, explorerTx, vaultRecording } from "../lib/config.ts";
import { attentionOf, loadPaidRecord, metaFromLink, owesTheSame, qrWord, toView, type InvoiceView, type PaidRecord } from "../lib/data.ts";
import { money } from "../lib/format.ts";
import { qrPath } from "../lib/qr.ts";
import { addTrustline, buyWithXlm, describe, holding, type Holding } from "../lib/tokens.ts";
import { invoiceLabel, reason, shorten, when } from "../lib/ui.ts";
import { Declined, restoreWallet, type Wallet } from "../lib/wallet.ts";
import { AppHeader, ArrowIcon, CopyButton, Dialog, Message, Spinner, StatusChip } from "./ui.tsx";
import { useWalletPicker } from "./wallet-dialog.tsx";

const POLL_MS = 4000;
/** How often the ledger is asked again for a payment's record before the page says it cannot be read. */
const RECORD_TRIES = 4;
/** Left in the wallet for the account's minimum balance and the network fee, when paying in XLM. */
const XLM_RESERVE = 15_000_000n;

type Phase = "idle" | "connecting" | "connected" | "confirm" | "sending" | "sent" | "declined" | "failed";

interface Chain {
  loaded: boolean;
  offline: boolean;
  invoice: Invoice | null;
  owner: string | null;
}

/** What the link names: a vault, an invoice number and its unchecked details. */
function useLinkParams() {
  const params = useSearchParams();
  return useMemo(() => {
    const vault = params.get("vault");
    const vaultId = vault !== null && StrKey.isValidContract(vault) ? vault : null;
    const id = params.get("id") ?? "";
    const invoiceId = /^\d{1,20}$/.test(id) && BigInt(id) >= 1n ? BigInt(id) : null;
    return { vaultId, invoiceId, linkMeta: metaFromLink(params.get("d")) };
  }, [params]);
}

/** What the approval dialog shows for a transaction the demo wallet is about to sign. */
interface Approval {
  title: string;
  rows: [label: string, value: string][];
}

/** The invoice comes from the link, which the server does not have: until hydration only the header is drawn. */
export function PayPage() {
  return useHydrated() ? <Pay /> : <AppHeader nav={false} />;
}

/**
 * Paying one invoice, for any page that shows one: reads it from the vault,
 * keeps the payer's wallet, and takes the payment through its steps. The pay
 * page is built on it, and so is the demo shop's checkout.
 *
 * The state belongs to one invoice. A page that moves on to another invoice
 * mounts the component that calls this anew (a `key` does it).
 */
export function usePayFlow(vaultId: string | null, invoiceId: bigint | null, linkMeta: string | null) {
  const t = useT();
  const vault = useMemo(() => (vaultId === null ? null : new Vault(chain, vaultId)), [vaultId]);

  const [phase, setPhase] = useState<Phase>("idle");
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [held, setHeld] = useState<Holding>({ balance: 0n, canHold: true });
  /** A trustline or swap on its way, and the line to show meanwhile. */
  const [preparing, setPreparing] = useState<string | null>(null);
  const [prepareError, setPrepareError] = useState("");
  const [wrongNetwork, setWrongNetwork] = useState(false);
  const [tx, setTx] = useState<{ hash: string; ledger: number } | null>(null);
  const [error, setError] = useState("");
  const [data, setData] = useState<Chain>({ loaded: false, offline: false, invoice: null, owner: null });

  const invoice: InvoiceView | null =
    vaultId === null || invoiceId === null || data.invoice === null ? null : toView(vaultId, invoiceId, data.invoice, linkMeta);
  const invoiceRef = useRef(invoice);
  invoiceRef.current = invoice;
  /** The asset the invoice is in, when the app knows it (XLM or USDC). */
  const known = assetOf(data.invoice?.asset);
  const knownRef = useRef(known);
  knownRef.current = known;
  const code = known?.code ?? "";

  /* ----------------------------------------------------------- the chain */

  const refresh = useCallback(async () => {
    if (vault === null || invoiceId === null) return;
    try {
      const owner = data.owner ?? (await vault.config()).owner;
      const found = await vault.invoice(invoiceId);
      setData({ loaded: true, offline: false, invoice: found, owner });
      // Paid while we were waiting for it: the page is done.
      if (found?.status === "Paid") setPhase((now) => (now === "sent" ? "idle" : now));
    } catch {
      setData((now) => ({ ...now, offline: true })); // keep what was last read and try again on the next tick
    }
  }, [vault, invoiceId, data.owner]);
  usePoll(refresh, POLL_MS);

  // Once the invoice is paid, the page is its receipt: who paid, when, and in
  // which transactions, read from the ledger for anyone who opens the link.
  // Undefined until read; null when the ledger no longer serves the records.
  const [record, setRecord] = useState<PaidRecord | null | undefined>(undefined);
  const isPaid = data.invoice?.status === "Paid";
  useEffect(() => {
    if (!isPaid || vault === null || invoiceId === null) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async (triesLeft: number) => {
      // Right after a payment the events can be a moment behind the vault's
      // own state, and the network can fail: both are worth another try.
      const found = await loadPaidRecord(vault, invoiceId, () => vaultRecording(vault.id)).catch(() => null);
      if (!live) return;
      if (found === null && triesLeft > 1) timer = setTimeout(() => void read(triesLeft - 1), POLL_MS);
      else setRecord(found);
    };
    void read(RECORD_TRIES);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [isPaid, vault, invoiceId]);

  const inspectWallet = useCallback(async (target: Wallet) => {
    const asset = knownRef.current;
    const nothing: Holding = { balance: 0n, canHold: true };
    const [network, holds] = await Promise.all([
      target.networkPassphrase(),
      asset === undefined ? nothing : holding(asset, target.publicKey()).catch(() => nothing),
    ]);
    setWrongNetwork(network !== null && network !== chain.networkPassphrase);
    setHeld(holds);
  }, []);
  // The wallet may come back before the invoice, and with it the asset, has been read.
  useEffect(() => {
    if (wallet !== null && known !== undefined) void inspectWallet(wallet);
  }, [wallet, known, inspectWallet]);

  /* --------------------------------------------------------------- wallet */

  // The demo wallet has no prompt of its own; this dialog is it, and it says
  // what the transaction does: a trustline, a swap or the payment itself.
  const approval = useAsk<Approval>();
  const tRef = useRef(t);
  tRef.current = t;
  const approve = useCallback(
    async (transaction: Transaction) => {
      const say = tRef.current;
      const request = describe(transaction);
      let shown: Approval;
      if (request.kind === "trustline") {
        shown = {
          title: say("approve.trustTitle", { asset: request.code }),
          rows: [
            [say("approve.asset"), request.code],
            [say("approve.reserve"), "0.5 XLM"],
          ],
        };
      } else if (request.kind === "swap") {
        shown = {
          title: say("approve.swapTitle", { asset: request.code }),
          rows: [
            [say("approve.receive"), `${request.receive} ${request.code}`],
            [say("approve.payAtMost"), `${request.payAtMost} XLM`],
          ],
        };
      } else {
        const current = invoiceRef.current;
        if (current === null) return false;
        shown = {
          title: say("approve.title"),
          rows: [
            [say("approve.to"), current.address],
            [say("approve.amount"), `${money(current.due)} ${knownRef.current?.code ?? ""}`],
          ],
        };
      }
      return (await approval.ask(shown)) === "yes";
    },
    [approval.ask],
  );
  const picker = useWalletPicker("customer", approve);

  useEffect(() => {
    let live = true;
    void restoreWallet("customer", t("wallet.demo"), approve).then(async (restored) => {
      if (!live || restored === null) return;
      setWallet((now) => now ?? restored);
      await inspectWallet(restored);
      setPhase((now) => (now === "idle" ? "connected" : now));
    });
    return () => {
      live = false;
    };
    // Once, on arrival: the saved wallet comes back in whatever language the page opened in.
  }, []);

  const connect = async () => {
    let picked: Wallet | null;
    try {
      picked = await picker.pick(t("wallet.payHint"), () => setPhase("connecting"));
    } catch (failure) {
      setPhase("failed");
      setError(t("wallet.failed", { reason: reason(failure) }));
      return;
    }
    if (picked === null) return;
    setWallet(picked);
    await inspectWallet(picked);
    setPhase("connected");
  };

  const pay = async () => {
    const current = invoiceRef.current;
    const asset = knownRef.current;
    if (current === null || wallet === null || asset === undefined) return connect();
    if (vault === null || vaultId === null || invoiceId === null) return;
    setPhase("confirm");
    // What the page shows can be one poll old. Read the invoice again, so one
    // that was settled, closed or paid in part meanwhile is not paid a second
    // time: the page takes the new state and the payer decides from that.
    try {
      const found = await vault.invoice(invoiceId);
      if (found === null || !owesTheSame(current, toView(vaultId, invoiceId, found, linkMeta))) {
        setData((now) => ({ ...now, loaded: true, offline: false, invoice: found }));
        setPhase("connected");
        return;
      }
    } catch (failure) {
      setPhase("failed");
      setError(reason(failure));
      return;
    }
    // Tells the page when the wallet has signed, so it can say "sending".
    const signer: Signer = {
      publicKey: () => wallet.publicKey(),
      signTransaction: async (transaction, passphrase) => {
        const signed = await wallet.signTransaction(transaction, passphrase);
        setPhase("sending");
        return signed;
      },
    };
    try {
      const receipt = await chain.invoke(
        signer,
        asset.contract,
        "transfer",
        new Address(wallet.publicKey()).toScVal(),
        new Address(current.address).toScVal(),
        nativeToScVal(current.due, { type: "i128" }),
      );
      setTx({ hash: receipt.hash, ledger: receipt.ledger });
      setPhase("sent");
    } catch (failure) {
      setPhase(failure instanceof Declined ? "declined" : "failed");
      setError(reason(failure));
    }
    void refresh();
  };

  /** One classic step in the wallet before paying: open a trustline, or swap XLM for test funds. */
  const prepare = async (step: "trust" | "buy") => {
    const asset = knownRef.current;
    const current = invoiceRef.current;
    if (wallet === null || asset === undefined || current === null) return;
    setPrepareError("");
    setPreparing(step === "trust" ? t("pay.adding", { asset: asset.code }) : t("pay.buying", { asset: asset.code }));
    try {
      if (step === "trust") await addTrustline(wallet, asset);
      else await buyWithXlm(wallet, asset, current.due - held.balance);
    } catch (failure) {
      setPrepareError(failure instanceof Declined ? t("pay.declined") : t("pay.setupFailed", { reason: reason(failure) }));
    } finally {
      setPreparing(null);
      await inspectWallet(wallet);
    }
  };

  const isKnown = known !== undefined;
  const merchant =
    invoice === null
      ? ""
      : (invoice.meta?.merchant ?? t("pay.fromUnknown", { owner: data.owner === null ? "—" : shorten(data.owner, 4) }));
  const reserve = known?.needsTrustline === false ? XLM_RESERVE : 0n;
  const noTrust = !held.canHold;
  const poor = invoice !== null && held.balance < invoice.due + reserve;

  // The payment this browser sent, or else the last one the ledger shows.
  const recorded = record?.payments.filter((payment) => payment.txHash !== null).at(-1);
  const shownTx = tx ?? (recorded?.txHash ? { hash: recorded.txHash, ledger: recorded.ledger } : null);

  return {
    phase,
    wallet,
    held,
    preparing,
    prepareError,
    wrongNetwork,
    /** The payment's transaction: the one this browser sent, or else the last one the ledger shows. */
    tx: shownTx,
    error,
    data,
    invoice,
    known,
    code,
    isKnown,
    record,
    merchant,
    noTrust,
    poor,
    connect,
    pay,
    prepare,
    recheck: () => {
      if (wallet !== null) void inspectWallet(wallet);
    },
    picker,
    approval,
  };
}

export type PayFlow = ReturnType<typeof usePayFlow>;

/**
 * What the payer does next for the flow's invoice, and what came of it:
 * connect a wallet, get ready, pay, wait. `receipt` adds the paid invoice's
 * record from the ledger; a page that shows that record itself leaves it out.
 */
export function PayActions({ flow, receipt = true }: { flow: PayFlow; receipt?: boolean }) {
  if (flow.invoice === null) return null;
  return (
    <Actions
      invoice={flow.invoice}
      phase={flow.phase}
      isKnown={flow.isKnown}
      code={flow.code}
      canSwap={flow.known?.needsTrustline === true && chain.networkPassphrase === Networks.TESTNET}
      asset={flow.data.invoice?.asset ?? ""}
      merchant={flow.merchant}
      wallet={flow.wallet}
      balance={flow.held.balance}
      wrongNetwork={flow.wrongNetwork}
      noTrust={flow.noTrust}
      poor={flow.poor}
      preparing={flow.preparing}
      prepareError={flow.prepareError}
      onPrepare={(step) => void flow.prepare(step)}
      tx={flow.tx}
      record={flow.record}
      receipt={receipt}
      error={flow.error}
      onConnect={() => void flow.connect()}
      onPay={() => void flow.pay()}
      onRecheck={flow.recheck}
    />
  );
}

/** The wallet picker and the demo wallet's approval prompt. Render once on a page that holds a pay flow. */
export function PayDialogs({ flow }: { flow: PayFlow }) {
  const t = useT();
  const { approval } = flow;
  return (
    <>
      {flow.picker.dialog}
      <Dialog open={approval.open !== null} onClose={() => approval.answer("")} labelledBy="approve-title" className="approve">
        <form method="dialog" onSubmit={(event) => event.preventDefault()}>
          <h2 id="approve-title">{approval.open?.title}</h2>
          <dl>
            {approval.open?.rows.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd className="mono">{value}</dd>
              </div>
            ))}
          </dl>
          <div className="dialog__row">
            <button type="button" className="btn btn--ghost" onClick={() => approval.answer("no")}>
              {t("approve.no")}
            </button>
            <button type="button" className="btn btn--blue" onClick={() => approval.answer("yes")}>
              {t("approve.yes")}
            </button>
          </div>
          <p className="dialog__note">{t("approve.demo")}</p>
        </form>
      </Dialog>
    </>
  );
}

function Pay() {
  const t = useT();
  const { lang } = useLanguage();
  const { vaultId, invoiceId, linkMeta } = useLinkParams();
  const flow = usePayFlow(vaultId, invoiceId, linkMeta);
  const { phase, wallet, held, wrongNetwork, data, invoice, code, isKnown, merchant, noTrust, poor } = flow;
  const shownTx = flow.tx;

  /* --------------------------------------------------------------- render */

  let card: ReactNode;
  const qr = qrWord({ named: vaultId !== null && invoiceId !== null, loaded: data.loaded, status: invoice?.status ?? null, sent: phase === "sent" });
  let steps: Step[] = [];
  if (vaultId === null || invoiceId === null) card = <EmptyCard id={invoiceId} title={t("pay.noVault")} detail={t("pay.missingAsk")} />;
  else if (!data.loaded) card = <EmptyCard id={invoiceId} title={data.offline ? t("pay.offline") : t("pay.loading")} />;
  else if (invoice === null) card = <EmptyCard id={invoiceId} title={t("pay.missing")} detail={t("pay.missingAsk")} />;
  else {
    const closed = invoice.status === "expired" || invoice.status === "cancelled" || invoice.status === "refunded";
    const paid = invoice.status === "paid";
    const sent = phase === "sent" && !paid && !closed;

    let chip: ReactNode;
    if (paid) chip = <StatusChip kind="paid" label={t("status.paid")} />;
    else if (closed)
      chip = <StatusChip kind={invoice.status === "expired" ? "expired" : "cancelled"} label={t(`status.${invoice.status}`)} />;
    else if (sent) chip = <StatusChip kind="awaiting" label={t("status.sent")} />;
    else if (invoice.status === "partial") chip = <StatusChip kind="partial" label={t("status.partial")} />;
    else chip = <StatusChip kind="awaiting" label={t("status.awaitingPayment")} />;

    let timing = invoice.expires === null ? t("pay.noExpiry") : t("pay.expires", { date: when(lang, invoice.expires, true) });
    if (invoice.status === "expired") timing = t("pay.expired", { date: when(lang, invoice.expires ?? 0, true) });
    if (invoice.status === "cancelled" || invoice.status === "refunded") timing = t("pay.cancelledOn");
    const description = invoice.meta?.description ?? (linkMeta === null ? t("pay.noDesc") : t("pay.badDesc"));
    const unit = isKnown ? code : t("pay.amountOther", { token: shorten(data.invoice?.asset ?? "", 4) });

    card = (
      <section className={`card invoice${closed ? " is-closed" : ""}${paid ? " is-paid" : ""}`} aria-live="polite">
        <div className="invoice__head">
          <p className="invoice__no mono">
            {t("pay.invoice")} {invoiceLabel(invoice.id)}
          </p>
          {chip}
        </div>
        <p className="invoice__from">{t("pay.from")}</p>
        <p className="invoice__merchant">{merchant}</p>
        <p className="invoice__amount">
          {money(invoice.amount)} <small>{unit}</small>
        </p>
        <p className="invoice__meta">
          {description} · {timing}
        </p>
        {invoice.status === "partial" ? (
          <p className="invoice__part">{t("pay.partial", { received: money(invoice.held), due: money(invoice.due) })}</p>
        ) : null}
        <hr />
        <p className="invoice__label">{paid ? t("pay.sentTo") : closed ? t("pay.closed") : t("pay.sendTo")}</p>
        <div className="address">
          <code>{invoice.address}</code>
          <CopyButton className="copy" text={invoice.address} label={t("common.copy")} disabled={closed} />
        </div>
        {closed || paid ? null : <p className="invoice__note">{t("pay.note", { id: invoice.id })}</p>}
        <div className="invoice__actions">
          <PayActions flow={flow} />
        </div>
      </section>
    );
    steps = progress({ invoice, phase, merchant, tx: shownTx, wallet, balance: held.balance, code, wrongNetwork, noTrust, poor, t, lang });
  }

  return (
    <>
      <AppHeader nav={false} />
      <main className="pay">
        {card}
        <aside className="side">
          <section className={`card qr${qr === "qr" ? "" : " is-off"}`}>
            <Qr text={invoice?.address ?? null} />
            <p>{t(`pay.${qr}`)}</p>
            {invoice === null ? null : <small>{t("pay.qrNote")}</small>}
          </section>
          <section className="card progress">
            <h2>{t("prog.title")}</h2>
            <ol>
              {steps.map(([title, sub, state]) => (
                <li key={title} data-p={state}>
                  <span>{title}</span>
                  {sub ? <small>{sub}</small> : null}
                </li>
              ))}
            </ol>
          </section>
        </aside>
      </main>
      <footer className="foot">
        <span>{vaultId === null || invoiceId === null ? "" : t("pay.foot", { contract: shorten(vaultId, 4), id: invoiceId })}</span>
        <Link className="link" href={vaultId === null ? "/dashboard/" : `/dashboard/?vault=${vaultId}`}>
          {t("dash.title")}
        </Link>
      </footer>

      <PayDialogs flow={flow} />
    </>
  );
}

/** The card when there is no invoice to show: bad link, unknown number, still loading. */
function EmptyCard({ id, title, detail }: { id: bigint | null; title: string; detail?: string }) {
  const t = useT();
  return (
    <section className="card invoice is-closed" aria-live="polite">
      <div className="invoice__head">
        <p className="invoice__no mono">
          {t("pay.invoice")}
          {id === null ? "" : ` ${invoiceLabel(id)}`}
        </p>
      </div>
      <hr />
      <Message title={title} detail={detail} />
    </section>
  );
}

function Qr({ text }: { text: string | null }) {
  const art = useMemo(() => (text === null ? null : qrPath(text)), [text]);
  // No address yet: the place is kept, and nothing is announced as a code.
  if (art === null) return <svg viewBox="0 0 33 33" aria-hidden="true" />;
  return (
    <svg viewBox={`0 0 ${art.size} ${art.size}`} shapeRendering="crispEdges" role="img" aria-label="QR code of the deposit address">
      <path d={art.path} fill="currentColor" />
    </svg>
  );
}

const PayButton = ({ label, onClick, ghost = false, disabled = false }: { label: string; onClick?: () => void; ghost?: boolean; disabled?: boolean }) => (
  <button type="button" className={`btn ${ghost ? "btn--ghost" : "btn--blue"}`} disabled={disabled} onClick={onClick}>
    <ArrowIcon />
    <span>{label}</span>
  </button>
);

const Waiting = ({ label }: { label: string }) => (
  <div className="invoice__row">
    <span className="btn btn--wait">
      <Spinner />
      {label}
    </span>
  </div>
);

function Actions(props: {
  invoice: InvoiceView;
  phase: Phase;
  isKnown: boolean;
  /** Short name of the invoice's asset. */
  code: string;
  /** Whether test funds of the asset can be had by swapping XLM. */
  canSwap: boolean;
  asset: string;
  merchant: string;
  wallet: Wallet | null;
  balance: bigint;
  wrongNetwork: boolean;
  noTrust: boolean;
  poor: boolean;
  preparing: string | null;
  prepareError: string;
  tx: { hash: string; ledger: number } | null;
  /** The ledger's record of the payment, once the invoice is paid. */
  record: PaidRecord | null | undefined;
  /** Whether a paid invoice shows that record here. */
  receipt: boolean;
  error: string;
  onPrepare: (step: "trust" | "buy") => void;
  onConnect: () => void;
  onPay: () => void;
  onRecheck: () => void;
}) {
  const t = useT();
  const { lang } = useLanguage();
  const { invoice, phase, merchant, wallet, tx } = props;

  const txLink = (hash: string) => (
    <a className="link" href={explorerTx(hash)} target="_blank" rel="noopener">
      {t("pay.viewTx")}
    </a>
  );

  if (invoice.status === "paid") {
    const over = attentionOf(invoice);
    return (
      <>
        <Message kind="good" title={t("pay.paidFull")} detail={`${money(invoice.amount)} ${props.code}`} />
        {over?.kind === "over" ? (
          <Message
            kind="warn"
            title={t("pay.paidOver", { amount: money(over.amount), asset: props.code })}
            detail={t("pay.paidOverAsk", { merchant })}
          />
        ) : null}
        {props.receipt ? (
          <>
            <ReceiptBlock record={props.record} code={props.code} />
            <p className="invoice__fine">
              {t("pay.paidFine")} {tx === null || props.record ? null : txLink(tx.hash)}
            </p>
          </>
        ) : null}
      </>
    );
  }
  if (invoice.status === "expired" || invoice.status === "cancelled" || invoice.status === "refunded") {
    const expired = invoice.status === "expired";
    return (
      <>
        <Message
          title={expired ? t("pay.expiredMsg", { date: when(lang, invoice.expires ?? 0, true) }) : t("pay.cancelledMsg", { merchant })}
          detail={expired ? t("pay.expiredAsk", { merchant }) : t("pay.cancelledAsk")}
        />
        <p className="invoice__fine">{t("pay.lateFine", { merchant })}</p>
      </>
    );
  }

  const copyButton = (
    <CopyButton className="btn btn--ghost" text={invoice.address} label={t("common.copyAddress")}>
      <ArrowIcon />
    </CopyButton>
  );
  if (!props.isKnown) {
    return (
      <>
        <Message title={t("pay.otherAsset", { token: shorten(props.asset, 4) })} />
        <div className="invoice__row">{copyButton}</div>
      </>
    );
  }

  const payLabel = t("pay.amountCta", { amount: money(invoice.due), asset: props.code });
  const walletLine =
    wallet === null ? null : (
      <p className="walletline">
        <code className="mono">{shorten(wallet.publicKey(), 4)}</code>
        <span>{t("pay.available", { amount: money(props.balance), asset: props.code })}</span>
        <button type="button" onClick={props.onConnect}>
          {t("pay.change")}
        </button>
      </p>
    );
  const txLine = tx === null ? "" : `tx ${shorten(tx.hash, 4)} · ledger ${tx.ledger}`;

  switch (phase) {
    case "connecting":
      return <Waiting label={t("wallet.connecting")} />;
    case "connected":
      if (props.preparing !== null) {
        return (
          <>
            {walletLine}
            <Waiting label={props.preparing} />
          </>
        );
      }
      if (props.wrongNetwork) {
        return (
          <>
            {walletLine}
            <Message kind="warn" title={t("pay.wrongNet")} />
            <div className="invoice__row">
              <PayButton label={payLabel} disabled />
              <PayButton label={t("pay.recheck")} ghost onClick={props.onRecheck} />
            </div>
          </>
        );
      }
      if (props.noTrust) {
        return (
          <>
            {walletLine}
            {props.prepareError ? <Message kind="bad" title={props.prepareError} /> : null}
            <Message kind="warn" title={t("pay.noTrust", { asset: props.code })} />
            <div className="invoice__row">
              <PayButton label={t("pay.addTrust", { asset: props.code })} onClick={() => props.onPrepare("trust")} />
              <PayButton label={t("pay.changeWallet")} ghost onClick={props.onConnect} />
            </div>
          </>
        );
      }
      if (props.poor) {
        const missing = invoice.due - props.balance;
        return (
          <>
            {walletLine}
            {props.prepareError ? <Message kind="bad" title={props.prepareError} /> : null}
            <Message kind="warn" title={t("pay.poor", { have: money(props.balance), need: money(invoice.due), asset: props.code })} />
            <div className="invoice__row">
              {props.canSwap ? (
                <PayButton label={t("pay.getTest", { amount: money(missing), asset: props.code })} onClick={() => props.onPrepare("buy")} />
              ) : (
                <PayButton label={payLabel} disabled />
              )}
              <PayButton label={t("pay.changeWallet")} ghost onClick={props.onConnect} />
            </div>
            {props.canSwap ? <p className="invoice__fine">{t("pay.getTestFine", { asset: props.code })}</p> : null}
          </>
        );
      }
      return (
        <>
          {walletLine}
          <div className="invoice__row">
            <PayButton label={payLabel} onClick={props.onPay} />
            {copyButton}
          </div>
          <p className="invoice__fine">{t("pay.fine")}</p>
        </>
      );
    case "confirm":
      return (
        <>
          {walletLine}
          <Waiting label={t("pay.confirm")} />
          <p className="invoice__fine">{t("pay.confirmFine")}</p>
        </>
      );
    case "sending":
      return (
        <>
          {walletLine}
          <Waiting label={t("pay.sending")} />
        </>
      );
    case "sent":
      return (
        <>
          <Message title={t("pay.sent")} detail={txLine} />
          <p className="invoice__fine">
            {t("pay.sentFine")} {tx === null ? null : txLink(tx.hash)}
          </p>
        </>
      );
    case "declined":
    case "failed":
      return (
        <>
          {phase === "declined" ? <Message kind="bad" title={t("pay.declined")} /> : <Message kind="bad" title={t("pay.failed")} detail={props.error} />}
          <div className="invoice__row">
            <PayButton label={t("pay.tryAgain")} onClick={props.onPay} />
            {copyButton}
          </div>
        </>
      );
    default:
      return (
        <>
          <div className="invoice__row">
            <PayButton label={t("pay.withWallet")} onClick={props.onConnect} />
            {copyButton}
          </div>
          <p className="invoice__fine">
            {t("pay.fine")} {t("pay.exchangeWarn")}
          </p>
        </>
      );
  }
}

/**
 * The paid invoice as a receipt: when it was paid, by whom, and the
 * transactions that show it, each one a link anyone can follow.
 */
function ReceiptBlock({ record, code }: { record: PaidRecord | null | undefined; code: string }) {
  const t = useT();
  const { lang } = useLanguage();
  if (record === undefined) return <p className="invoice__fine">{t("receipt.loading")}</p>;
  if (record === null) return <p className="invoice__fine">{t("receipt.old")}</p>;

  const txLink = (hash: string) => (
    <a className="mono" href={explorerTx(hash)} target="_blank" rel="noopener" title={hash}>
      {shorten(hash, 8)}
    </a>
  );
  const payers = [...new Set(record.payments.flatMap((payment) => (payment.from === null ? [] : [payment.from])))];
  return (
    <section className="receipt" aria-labelledby="receipt-title">
      <h3 id="receipt-title">{t("receipt.title")}</h3>
      <dl>
        <div>
          <dt>{t("receipt.paidOn")}</dt>
          <dd>{when(lang, record.paidAt, true)}</dd>
        </div>
        {payers.map((payer) => (
          <div key={payer}>
            <dt>{t("receipt.paidBy")}</dt>
            <dd className="mono">{payer}</dd>
          </div>
        ))}
        {record.payments.map((payment) => (
          <div key={`${payment.ledger}-${payment.txHash ?? payment.amount}`}>
            <dt>
              {record.payments.length === 1
                ? t("receipt.payment")
                : t("receipt.paymentOf", { amount: money(payment.amount), asset: code })}
            </dt>
            <dd>{payment.txHash === null ? <span className="mono">ledger {payment.ledger}</span> : txLink(payment.txHash)}</dd>
          </div>
        ))}
        <div>
          <dt>{t("receipt.settlement")}</dt>
          <dd>{txLink(record.settleTx)}</dd>
        </div>
      </dl>
      <p className="invoice__fine receipt__note">{record.recorded ? t("receipt.recorded") : t("receipt.note")}</p>
      <button type="button" className="btn btn--ghost btn--small" onClick={() => window.print()}>
        {t("receipt.print")}
      </button>
    </section>
  );
}

type Step = [title: string, sub: string, state: "done" | "now" | "todo" | "ended" | "fail"];

/** The progress list beside the invoice. */
function progress(input: {
  invoice: InvoiceView;
  phase: Phase;
  merchant: string;
  tx: { hash: string; ledger: number } | null;
  wallet: Wallet | null;
  balance: bigint;
  code: string;
  wrongNetwork: boolean;
  noTrust: boolean;
  poor: boolean;
  t: (key: string, vars?: Record<string, string | number | bigint>) => string;
  lang: "en" | "id";
}): Step[] {
  const { invoice, phase, merchant, tx, t } = input;
  const steps: Step[] = [[t("prog.created"), "", "done"]];
  const rest = (second: Step) => {
    steps.push(second, [t("prog.seen"), "", "todo"], [t("prog.paidOut", { merchant }), "", "todo"]);
  };
  if (invoice.status === "paid") {
    steps.push(
      [t("prog.sent"), tx ? `tx ${shorten(tx.hash, 4)}` : "", "done"],
      [t("prog.seen"), tx ? `ledger ${tx.ledger}` : "", "done"],
      [t("prog.paidOut", { merchant }), "", "done"],
    );
  } else if (invoice.status === "expired") rest([t("prog.expired"), when(input.lang, invoice.expires ?? 0, true), "ended"]);
  else if (invoice.status === "cancelled" || invoice.status === "refunded") rest([t("prog.cancelled", { merchant }), "", "ended"]);
  else if (phase === "sent") {
    steps.push(
      [t("prog.sent"), `tx ${shorten(tx?.hash ?? "", 4)}`, "done"],
      [t("prog.seen"), `ledger ${tx?.ledger ?? "—"}`, "done"],
      [t("prog.paying", { merchant }), t("prog.payingSub"), "now"],
    );
  } else if (phase === "confirm" || phase === "sending") rest([t("prog.sign"), t("prog.signSub"), "now"]);
  else if (phase === "declined") rest([t("prog.declined"), t("prog.declinedSub"), "fail"]);
  else if (phase === "failed") rest([t("pay.failed"), "", "fail"]);
  else if (phase === "connected" && input.wrongNetwork) rest([t("prog.wrongNet"), t("prog.wrongNetSub"), "now"]);
  else if (phase === "connected" && input.noTrust) rest([t("prog.trust", { asset: input.code }), t("prog.trustSub"), "now"]);
  else if (phase === "connected" && input.poor) {
    rest([t("prog.poor", { asset: input.code }), `${shorten(input.wallet?.publicKey() ?? "", 4)} · ${money(input.balance)}`, "now"]);
  } else if (phase === "connected") rest([t("prog.ready"), t("prog.readySub"), "now"]);
  else rest([t("prog.waiting"), t("prog.waitingSub"), "now"]);
  return steps;
}
