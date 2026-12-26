"use client";
// The dashboard's forms: set up or open a vault, and the dialogs for a new
// invoice, a refund and the checkout key. Each validates on submit, shows the
// errors next to their fields and focuses the first one.
import { StrKey } from "@stellar/stellar-sdk";
import { useRef, useState, type FormEvent } from "react";

import { useT } from "../hooks/language.tsx";
import { isDescription, isName } from "../lib/data.ts";
import { toUnits } from "../lib/format.ts";
import { ArrowIcon, CopyButton, Dialog, DialogHead, Field, Message, RightIcon } from "./ui.tsx";

export const isAddress = (value: string) => StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value);

type Errors = Record<string, string>;

/** Sets `errors` and focuses the first field that has one. True when there was any. */
function useErrors() {
  const [errors, setErrors] = useState<Errors>({});
  const form = useRef<HTMLFormElement>(null);
  const check = (next: Errors) => {
    setErrors(next);
    const first = Object.entries(next).find(([, text]) => text);
    if (first === undefined) return false;
    form.current?.querySelector<HTMLInputElement>(`#${first[0]}`)?.focus();
    return true;
  };
  return { errors, check, form, reset: () => setErrors({}) };
}

const described = (id: string, hint = false) => (hint ? `${id}-hint ${id}-error` : `${id}-error`);

/* ----------------------------------------------------------------- setup */

export function SetupForms(props: {
  terms: string;
  canCreate: boolean;
  connected: boolean;
  missing: boolean;
  exampleHref: string;
  onCreate: (input: { name: string; payout: string }) => void;
  onOpen: (vault: string) => void;
}) {
  const t = useT();
  const create = useErrors();
  const open = useErrors();
  const [name, setName] = useState("");
  const [payout, setPayout] = useState("");
  const [vault, setVault] = useState("");

  const submitCreate = (event: FormEvent) => {
    event.preventDefault();
    const bad = create.check({
      "setup-name": isName(name.trim()) ? "" : t("setup.errName"),
      // An empty payout means the wallet's own address, checked once it is connected.
      "setup-payout": payout.trim() === "" || isAddress(payout.trim()) ? "" : t("setup.errPayout"),
    });
    if (!bad) props.onCreate({ name: name.trim(), payout: payout.trim() });
  };
  const submitOpen = (event: FormEvent) => {
    event.preventDefault();
    const id = vault.trim();
    if (!open.check({ "open-id": StrKey.isValidContract(id) ? "" : t("setup.errVault") })) props.onOpen(id);
  };

  return (
    <section className="setup">
      <div className="card setup__card">
        <h1>{t("setup.title")}</h1>
        <p className="setup__lede">{t("setup.lede")}</p>
        <form ref={create.form} noValidate onSubmit={submitCreate}>
          <Field id="setup-name" label={t("setup.name")} hint={t("setup.nameHint")} error={create.errors["setup-name"]}>
            <input
              id="setup-name"
              name="name"
              maxLength={40}
              autoComplete="organization"
              aria-describedby={described("setup-name", true)}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
          <Field id="setup-payout" label={t("setup.payout")} hint={t("setup.payoutHint")} error={create.errors["setup-payout"]}>
            <input
              id="setup-payout"
              name="payout"
              className="mono"
              maxLength={56}
              autoComplete="off"
              spellCheck={false}
              placeholder="G…"
              aria-describedby={described("setup-payout", true)}
              value={payout}
              onChange={(event) => setPayout(event.target.value)}
            />
          </Field>
          <p className="setup__terms">{props.terms}</p>
          <button type="submit" className="btn btn--blue" disabled={!props.canCreate}>
            <ArrowIcon />
            <span>{props.connected ? t("setup.create") : t("setup.connectFirst")}</span>
          </button>
        </form>
      </div>
      <div className="card setup__card">
        <h2>{t("setup.open")}</h2>
        <p className="setup__lede">{t("setup.openHint")}</p>
        <form ref={open.form} noValidate onSubmit={submitOpen}>
          <Field id="open-id" error={open.errors["open-id"] || (props.missing ? t("dash.notFound") : "")}>
            <input
              id="open-id"
              name="vault"
              className="mono"
              maxLength={56}
              autoComplete="off"
              spellCheck={false}
              placeholder="C…"
              aria-label={t("setup.openId")}
              aria-describedby={described("open-id")}
              value={vault}
              onChange={(event) => setVault(event.target.value)}
            />
          </Field>
          <button type="submit" className="btn btn--ghost">
            {t("setup.openGo")}
          </button>
        </form>
        {/* For whoever comes without a wallet and without an id: something real to look at. */}
        <div className="setup__example">
          <a className="btn btn--ghost" href={props.exampleHref}>
            <span>{t("setup.example")}</span>
            <RightIcon />
          </a>
          <p>{t("setup.exampleFine")}</p>
        </div>
      </div>
    </section>
  );
}

/* ----------------------------------------------------------- new invoice */

const isoDay = (timestamp: number) => new Date(timestamp).toISOString().slice(0, 10);

export interface NewInvoice {
  /** Token contract the invoice is paid in. */
  asset: string;
  description: string;
  amount: bigint;
  /** Milliseconds. */
  expires: number;
}

/** Why an asset cannot be invoiced in yet, and, when the connected wallet can, a way to fix it. */
export interface AssetProblem {
  error: string;
  /** Resolves true once fixed. */
  fix?: () => Promise<boolean>;
}

interface NewInvoiceProps {
  assets: { code: string; contract: string }[];
  /** Where the vault pays out, when that is not the connected wallet. */
  payout: string | null;
  onClose: () => void;
  /** Whether a paid invoice in this asset could be released; null when it could. */
  onCheck: (asset: string) => Promise<AssetProblem | null>;
  onCreate: (input: NewInvoice) => void;
}

export function NewInvoiceDialog({ open, ...props }: NewInvoiceProps & { open: boolean }) {
  return (
    <Dialog open={open} onClose={props.onClose} labelledBy="new-title">
      {/* Mounted afresh each time it opens, so the form starts empty. */}
      <NewInvoiceForm {...props} />
    </Dialog>
  );
}

export function NewInvoiceForm({ assets, payout, onClose, onCheck, onCreate }: NewInvoiceProps) {
  const t = useT();
  const { errors, check, form } = useErrors();
  const [asset, setAsset] = useState(assets[0]?.contract ?? "");
  const [description, setDescription] = useState("");
  const [amount, setAmount] = useState("");
  const [now] = useState(() => Date.now());
  const [date, setDate] = useState(() => isoDay(now + 7 * 86_400_000));
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState<AssetProblem | null>(null);
  const code = assets.find((item) => item.contract === asset)?.code ?? "";

  const pick = (contract: string) => {
    setAsset(contract);
    setProblem(null);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const units = toUnits(amount);
    const expires = Date.parse(`${date}T17:00:00+07:00`);
    const bad = check({
      "new-desc": description.trim() && isDescription(description.trim()) ? "" : t("new.errDesc"),
      "new-amount": units === null ? t("new.errAmount") : "",
      "new-date": expires > Date.now() ? "" : t("new.errDate"),
    });
    if (bad || units === null) return;
    setChecking(true);
    const found = await onCheck(asset);
    setChecking(false);
    setProblem(found);
    if (found === null) onCreate({ asset, description: description.trim(), amount: units, expires });
  };

  const fix = async () => {
    if (problem?.fix === undefined) return;
    setChecking(true);
    const fixed = await problem.fix();
    setChecking(false);
    if (fixed) setProblem(null);
  };

  return (
    <form ref={form} noValidate onSubmit={(event) => void submit(event)}>
      <DialogHead id="new-title" title={t("new.title")} onClose={onClose} />
      <p />
      {payout === null ? null : (
        <div className="field">
          <Message kind="warn" title={t("new.payoutElsewhere")} />
          <div className="address">
            <code>{payout}</code>
          </div>
        </div>
      )}
      <div className="field">
        <span id="new-asset-label">{t("new.asset")}</span>
        <div className="filters" role="group" aria-labelledby="new-asset-label">
          {assets.map((item) => (
            <button key={item.contract} type="button" aria-pressed={asset === item.contract} onClick={() => pick(item.contract)}>
              {item.code}
            </button>
          ))}
        </div>
        <output role="alert">{problem?.error ?? ""}</output>
        {problem?.fix !== undefined ? (
          <button type="button" className="btn btn--ghost btn--small" disabled={checking} onClick={() => void fix()}>
            {t("new.fixTrust", { asset: code })}
          </button>
        ) : null}
      </div>
      <Field id="new-desc" label={t("new.desc")} hint={t("new.descHint")} error={errors["new-desc"]}>
        <input
          id="new-desc"
          name="description"
          maxLength={60}
          autoComplete="off"
          aria-describedby={described("new-desc", true)}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
        />
      </Field>
      <Field id="new-amount" label={t("new.amount", { asset: code })} error={errors["new-amount"]}>
        <input
          id="new-amount"
          name="amount"
          inputMode="decimal"
          placeholder="120.00"
          autoComplete="off"
          aria-describedby={described("new-amount")}
          value={amount}
          onChange={(event) => setAmount(event.target.value)}
        />
      </Field>
      <Field id="new-date" label={t("new.expires")} error={errors["new-date"]}>
        <input
          id="new-date"
          name="expires"
          type="date"
          min={isoDay(now + 86_400_000)}
          aria-describedby={described("new-date")}
          value={date}
          onChange={(event) => setDate(event.target.value)}
        />
      </Field>
      <div className="dialog__row">
        <button type="button" className="btn btn--ghost" onClick={onClose}>
          {t("common.cancel")}
        </button>
        <button type="submit" className="btn btn--blue" disabled={checking}>
          {checking ? t("new.checking") : t("new.create")}
        </button>
      </div>
    </form>
  );
}

/* ---------------------------------------------------------------- refund */

/** What a send dialog says, and the address it starts with. */
export interface SendRequest {
  title: string;
  hint: string;
  button: string;
  /** Empty when nobody can say whose it is: the owner has to choose. */
  to: string;
  /** Whom the owner chooses between, and what each of them paid. */
  senders: { address: string; amount: string }[];
  /** Whether it is the service's recording that names them, and not the ledger. */
  recorded: boolean;
}

/** Asks where funds should go: a refund of what an invoice holds, or funds outside invoices. */
export function SendDialog({
  request,
  onClose,
  onSend,
}: {
  request: SendRequest | null;
  onClose: () => void;
  onSend: (to: string) => void;
}) {
  return (
    <Dialog open={request !== null} onClose={onClose} labelledBy="refund-title">
      {request === null ? null : <SendForm {...request} onClose={onClose} onSend={onSend} />}
    </Dialog>
  );
}

export function SendForm({ title, hint, button, to: start, senders, recorded, onClose, onSend }: SendRequest & { onClose: () => void; onSend: (to: string) => void }) {
  const t = useT();
  const { errors, check, form } = useErrors();
  const [to, setTo] = useState(start);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!check({ "refund-to": isAddress(to.trim()) ? "" : t("refund.errTo") })) onSend(to.trim());
  };
  return (
    <form ref={form} noValidate onSubmit={submit}>
      <DialogHead id="refund-title" title={title} onClose={onClose} />
      <p />
      {senders.length === 0 ? null : (
        <div className="field">
          <span id="refund-senders">{t(recorded ? "refund.paidByRecorded" : "refund.paidBy")}</span>
          {/* Several can have paid a part, so it scrolls. Each address in full: one with the same start and end is quickly made. */}
          <ul aria-labelledby="refund-senders" style={{ display: "grid", gap: 6, maxHeight: 220, overflowY: "auto" }}>
            {senders.map(({ address, amount }) => (
              <li key={address} className="address" style={{ padding: "10px 14px" }}>
                <code title={address}>{address}</code>
                <b>{amount}</b>
                <CopyButton className="copy" text={address} label={t("common.copy")} />
              </li>
            ))}
          </ul>
        </div>
      )}
      <Field id="refund-to" label={t("refund.to")} hint={hint} error={errors["refund-to"]}>
        <input
          id="refund-to"
          name="to"
          className="mono"
          maxLength={69}
          autoComplete="off"
          spellCheck={false}
          aria-describedby={described("refund-to", true)}
          value={to}
          onChange={(event) => setTo(event.target.value)}
        />
      </Field>
      <div className="dialog__row">
        <button type="button" className="btn btn--ghost" onClick={onClose}>
          {t("common.cancel")}
        </button>
        <button type="submit" className="btn btn--blue">
          {button}
        </button>
      </div>
    </form>
  );
}

/* ---------------------------------------------------------------- webhook */

/** What saving a webhook came to: the new signing secret (null after a removal), or why it failed. */
export type WebhookSaved = { secret: string | null } | { error: string };

/**
 * Where the reconciler service tells the shop's server about paid invoices.
 * Saving asks the owner's wallet for a signature and then shows the signing
 * secret, once.
 */
export function WebhookDialog(props: {
  open: boolean;
  /** Host the webhook goes to now, if one is set. */
  host: string | null;
  failing: boolean;
  owner: boolean;
  onClose: () => void;
  onSave: (url: string | null) => Promise<WebhookSaved>;
}) {
  return (
    <Dialog open={props.open} onClose={props.onClose} labelledBy="hook-title">
      <WebhookForm {...props} />
    </Dialog>
  );
}

function WebhookForm({
  host,
  failing,
  owner,
  onClose,
  onSave,
}: {
  host: string | null;
  failing: boolean;
  owner: boolean;
  onClose: () => void;
  onSave: (url: string | null) => Promise<WebhookSaved>;
}) {
  const t = useT();
  const { errors, check, form } = useErrors();
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState("");
  const [secret, setSecret] = useState<string | null>(null);

  const save = async (next: string | null) => {
    setBusy(true);
    setFailed("");
    const saved = await onSave(next);
    setBusy(false);
    if ("error" in saved) setFailed(t("hook.refused", { reason: saved.error }));
    else if (saved.secret === null) onClose();
    else setSecret(saved.secret);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const text = url.trim();
    let valid = false;
    try {
      valid = ["https:", "http:"].includes(new URL(text).protocol);
    } catch {
      /* not a URL */
    }
    if (!check({ "hook-url": valid ? "" : t("hook.errUrl") }) && owner && !busy) void save(text);
  };

  if (secret !== null) {
    return (
      <form method="dialog" onSubmit={(event) => event.preventDefault()}>
        <DialogHead id="hook-title" title={t("hook.secretTitle")} onClose={onClose} />
        <p>{t("hook.secretNote")}</p>
        <div className="address secret">
          <code>{secret}</code>
          <CopyButton className="copy" text={secret} label={t("common.copy")} />
        </div>
        <div className="dialog__row">
          <button type="button" className="btn btn--blue" onClick={onClose}>
            {t("hook.done")}
          </button>
        </div>
      </form>
    );
  }
  return (
    <form ref={form} noValidate onSubmit={submit}>
      <DialogHead id="hook-title" title={t("hook.title")} onClose={onClose} />
      <p>{t("hook.lede")}</p>
      {host === null ? null : (
        <p className={`dialog__state${failing ? " is-failing" : ""}`}>
          {t("hook.current", { host })}
          {failing ? ` ${t("hook.failing")}` : ""}
        </p>
      )}
      <Field id="hook-url" label={t("hook.url")} hint={t("hook.hint")} error={errors["hook-url"] || failed}>
        <input
          id="hook-url"
          name="url"
          type="url"
          className="mono"
          maxLength={300}
          autoComplete="off"
          spellCheck={false}
          placeholder="https://"
          aria-describedby={described("hook-url", true)}
          disabled={!owner || busy}
          value={url}
          onChange={(event) => setUrl(event.target.value)}
        />
      </Field>
      <div className="dialog__row">
        {host === null ? null : (
          <button type="button" className="btn btn--danger" disabled={!owner || busy} onClick={() => void save(null)}>
            {t("hook.remove")}
          </button>
        )}
        <button type="submit" className="btn btn--blue" disabled={!owner || busy}>
          {busy ? t("dash.sign") : t("common.save")}
        </button>
      </div>
      {owner ? null : <p className="dialog__note">{t("dash.ownerOnly")}</p>}
    </form>
  );
}

/* ---------------------------------------------------------- checkout key */

/** The one address besides the owner that may open invoices. */
export function KeyDialog({
  open,
  current,
  owner,
  onClose,
  onSave,
}: {
  open: boolean;
  current: string | null;
  owner: boolean;
  onClose: () => void;
  onSave: (address: string | null) => void;
}) {
  return (
    <Dialog open={open} onClose={onClose} labelledBy="key-title">
      <KeyForm current={current} owner={owner} onClose={onClose} onSave={onSave} />
    </Dialog>
  );
}

function KeyForm({ current, owner, onClose, onSave }: { current: string | null; owner: boolean; onClose: () => void; onSave: (address: string | null) => void }) {
  const t = useT();
  const { errors, check, form } = useErrors();
  const [address, setAddress] = useState(current ?? "");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!check({ "key-address": isAddress(address.trim()) ? "" : t("key.errAddress") }) && owner) onSave(address.trim());
  };
  return (
    <form ref={form} noValidate onSubmit={submit}>
      <DialogHead id="key-title" title={t("key.title")} onClose={onClose} />
      <p>{t("key.lede")}</p>
      <Field id="key-address" label={t("key.address")} hint={t("key.hint")} error={errors["key-address"]}>
        <input
          id="key-address"
          name="address"
          className="mono"
          maxLength={56}
          autoComplete="off"
          spellCheck={false}
          placeholder="G…"
          aria-describedby={described("key-address", true)}
          disabled={!owner}
          value={address}
          onChange={(event) => setAddress(event.target.value)}
        />
      </Field>
      <div className="dialog__row">
        {current ? (
          <button type="button" className="btn btn--danger" disabled={!owner} onClick={() => onSave(null)}>
            {t("key.remove")}
          </button>
        ) : null}
        <button type="submit" className="btn btn--blue" disabled={!owner}>
          {t("common.save")}
        </button>
      </div>
      {owner ? null : <p className="dialog__note">{t("dash.ownerOnly")}</p>}
    </form>
  );
}
