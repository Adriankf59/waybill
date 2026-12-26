"use client";
// Integration guide. Static content in two languages; the code samples are
// the files in `examples/`, read when the site is built. The playground's
// payloads and its replay come from a recording of those files' own run.
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";

import { useLanguage, useT } from "../hooks/language.tsx";
import { payLink, PAY_PATH, vaultPrefs } from "../lib/data.ts";
import { EXAMPLE_FILES, GUIDE, type Block, type CodeKey, type ExampleKey } from "../lib/docs-content.ts";
import { SHOP_VAULT } from "../lib/example.ts";
import { REPO, SITE_URL } from "../lib/home.ts";
import { checkoutText, exchangeText, parseRun, storedText, type Run } from "../lib/integration.ts";
import recorded from "../lib/integration-run.json";
import { appText, copyText } from "../lib/ui.ts";
import { DeliveryReplay } from "./integration.tsx";
import { AppHeader } from "./ui.tsx";

export type ExampleFiles = Record<ExampleKey, string>;

export interface Sample {
  /** What the block is labelled with: a file to run, or the kind of snippet. */
  label: string;
  text: string;
}

/** The run of the integration example that ships with the site, or null when the file does not read as one. */
const RECORDED = parseRun(recorded);
export const RECORDED_RUN: Run | null = RECORDED.ok ? RECORDED.run : null;

/**
 * Every sample of the guide. A sample made from the recording is null when
 * there is no recording to make it from: it is then said to be missing,
 * never filled in by hand.
 */
export function samples(files: ExampleFiles, vault: string, origin: string, lang: "en" | "id", run: Run | null = RECORDED_RUN): Record<CodeKey, Sample | null> {
  const buttonLabel = lang === "id" ? "Bayar dengan Waybill" : "Pay with Waybill";
  const fromRun = (label: string, text: (run: Run) => string | null): Sample | null => {
    const made = run === null ? null : text(run);
    return made === null ? null : { label: appText(lang, label), text: made };
  };
  const step = (key: ExampleKey): Sample => ({ label: `examples/${EXAMPLE_FILES[key]}`, text: files[key] });
  return {
    setup: { label: "shell", text: `git clone ${REPO}.git\ncd waybill\nnpm install\nnpx tsx examples/check-invoice.ts ${vault} 1` },
    button: { label: "html", text: `<a href="${payLink(vault, 1n, null, origin)}">${buttonLabel}</a>` },
    address: { label: "examples/deposit-address.ts", text: files.address },
    status: { label: "examples/check-invoice.ts", text: files.status },
    wait: { label: "examples/wait-for-payment.ts", text: files.wait },
    webhook: { label: "examples/webhook-receiver.ts", text: files.webhook },
    recover: { label: "examples/recover-from-ledger.ts", text: files.recover },
    event: {
      label: "json",
      text: [
        "{",
        '  "id": "26944541755977728-1",',
        '  "type": "invoice.paid",',
        `  "vault": "${vault}",`,
        '  "invoice": "1042",',
        '  "asset": "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",',
        '  "amount": "125000000",',
        '  "net": "124375000",',
        '  "fee": "625000",',
        '  "payout": "G…",',
        '  "ledger": 6273515,',
        '  "tx": "f53934b5…",',
        '  "paidAt": "2026-12-16T15:23:00Z"',
        "}",
      ].join("\n"),
    },
    create: { label: "examples/create-invoice.ts", text: files.create },
    checkout: { label: "examples/checkout-server.ts", text: files.checkout },
    orders: {
      label: "shell",
      text: [
        "curl -X POST http://localhost:8792/orders \\",
        "  -H 'Content-Type: application/json' \\",
        `  -d '{"product": "icons"}'`,
        `# {"invoice":1,"address":"W…","payLink":"…${PAY_PATH}?vault=…&id=1&d=…"}`,
        "",
        "curl http://localhost:8792/orders/1",
        '# {"invoice":1,"status":"Paid","paid":true,"due":"125000000","held":"0"}',
      ].join("\n"),
    },
    runIntegration: { label: "shell", text: "npm install\nnpm run demo:integration" },
    step1: step("step1"),
    step2: step("step2"),
    step3: step("step3"),
    step4: step("step4"),
    step5: step("step5"),
    step6: step("step6"),
    step7: step("step7"),
    checkoutAnswer: fromRun("play.sample.checkout", checkoutText),
    deliveryNormal: fromRun("play.sample.request", (one) => exchangeText(one, "delivered")),
    deliveryDuplicate: fromRun("play.sample.request", (one) => exchangeText(one, "duplicate")),
    storedOrder: fromRun("play.sample.stored", storedText),
  };
}

const INLINE = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)\s]+)\)/g;

/** `code`, **strong** and [label](href) in otherwise plain text. */
function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const index = match.index ?? 0;
    if (index > last) out.push(text.slice(last, index));
    const [, code, strong, label, href] = match;
    if (code !== undefined) out.push(<code key={index}>{code}</code>);
    else if (strong !== undefined) out.push(<strong key={index}>{strong}</strong>);
    else out.push(<a key={index} href={href}>{label}</a>);
    last = index + match[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Source with its comments marked, so they can sit back a little. */
function highlight(source: string, label: string): ReactNode {
  const comment = label === "shell" ? /^(#[^\n]*)$/gm : label.endsWith(".ts") ? /(?<=^|\s)(\/\/[^\n]*)/g : null;
  if (comment === null) return source;
  const out: ReactNode[] = [];
  let last = 0;
  for (const match of source.matchAll(comment)) {
    const index = match.index ?? 0;
    out.push(source.slice(last, index), <span key={index} className="c">{match[0]}</span>);
    last = index + match[0].length;
  }
  out.push(source.slice(last));
  return out;
}

/** Selects what `node` shows and copies it the old way, which still works where the clipboard is refused. True when it did. */
function selectAndCopy(node: HTMLElement | null): boolean {
  if (node === null) return false;
  const range = document.createRange();
  range.selectNodeContents(node);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  return document.execCommand("copy");
}

/**
 * One sample with its copy button. When the clipboard is refused the code
 * is selected instead, and the reader is told to copy it by hand: the
 * button never fails in silence.
 */
function CodeFigure({ sample, copyLabel }: { sample: Sample; copyLabel: string }) {
  const t = useT();
  const shown = useRef<HTMLPreElement>(null);
  const [state, setState] = useState<"idle" | "copied" | "manual">("idle");
  useEffect(() => {
    if (state !== "copied") return;
    const timer = setTimeout(() => setState("idle"), 1500);
    return () => clearTimeout(timer);
  }, [state]);
  const copy = async () => setState(await copyText(sample.text, navigator.clipboard, () => selectAndCopy(shown.current)));
  return (
    <figure className="code">
      <figcaption className="code__bar">
        <span>{sample.label}</span>
        <button type="button" onClick={() => void copy()}>
          {state === "copied" ? t("common.copied") : copyLabel}
        </button>
      </figcaption>
      <p className="code__manual" role="status">
        {state === "manual" ? t("docs.copy.manual") : ""}
      </p>
      <pre tabIndex={0} ref={shown}>
        <code>{highlight(sample.text, sample.label)}</code>
      </pre>
    </figure>
  );
}

function GuideBlock({ item, code, copyLabel, run }: { item: Block; code: Record<CodeKey, Sample | null>; copyLabel: string; run: Run | null }) {
  const t = useT();
  if ("p" in item) return <p>{inline(item.p)}</p>;
  if ("h3" in item) return <h3>{item.h3}</h3>;
  if ("replay" in item) return run === null ? <p className="note note--warn">{inline(t("play.unreadable"))}</p> : <DeliveryReplay run={run} />;
  if ("note" in item) return <p className={`note${item.warn ? " note--warn" : ""}`}>{inline(item.note)}</p>;
  if ("list" in item) {
    const items = item.list.map((entry, index) => <li key={index}>{inline(entry)}</li>);
    return item.ordered ? <ol>{items}</ol> : <ul>{items}</ul>;
  }
  if ("table" in item) {
    return (
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              {item.table.head.map((cell) => (
                <th key={cell} scope="col">
                  {cell}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {item.table.rows.map(([first, second]) => (
              <tr key={first}>
                <td>{inline(first)}</td>
                <td>{inline(second)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  const sample = code[item.code];
  if (sample === null) return <p className="note note--warn">{inline(t("play.unreadable"))}</p>;
  return <CodeFigure sample={sample} copyLabel={copyLabel} />;
}

export function Docs({ files, run = RECORDED_RUN }: { files: ExampleFiles; run?: Run | null }) {
  const { lang } = useLanguage();
  const t = useT();
  const guide = GUIDE[lang];

  // The reader's own vault when this browser has one, so samples can be pasted as they are. Before the page runs, and for
  // whoever reads it without scripts, it is the demo shop's vault on the live site.
  const [site, setSite] = useState({ vault: SHOP_VAULT, origin: SITE_URL });
  useEffect(() => {
    setSite({ vault: vaultPrefs.last() ?? SHOP_VAULT, origin: location.origin });
  }, []);
  const code = samples(files, site.vault, site.origin, lang, run);

  // Mark the section being read in the contents list. Until the reader scrolls, they are at the top.
  const [reading, setReading] = useState(guide.sections[0]?.id ?? "");
  useEffect(() => {
    const watcher = new IntersectionObserver(
      (entries) => {
        const visible = entries.find((entry) => entry.isIntersecting);
        if (visible !== undefined) setReading(visible.target.id);
      },
      { rootMargin: "0px 0px -70% 0px" },
    );
    for (const section of document.querySelectorAll("#doc section")) watcher.observe(section);
    if (location.hash !== "") setReading(location.hash.slice(1));
    return () => watcher.disconnect();
  }, [lang]);

  return (
    <>
      <AppHeader current="docs" right={<span className="chip">{t("common.testnet")}</span>} />
      <main className="docs">
        <nav className="toc" aria-labelledby="toc-title">
          <p id="toc-title">{guide.contents}</p>
          {guide.sections.map((section) => (
            <a key={section.id} href={`#${section.id}`} aria-current={reading === section.id ? "true" : undefined}>
              {section.title}
            </a>
          ))}
        </nav>
        <article className="doc" id="doc">
          <h1>{guide.title}</h1>
          <p className="doc__lede">{guide.lede}</p>
          {guide.sections.map((section) => (
            <section key={section.id} id={section.id} aria-labelledby={`${section.id}-title`}>
              <h2 id={`${section.id}-title`}>{section.title}</h2>
              {section.blocks.map((item, index) => (
                <Fragment key={index}>
                  <GuideBlock item={item} code={code} copyLabel={guide.copy} run={run} />
                </Fragment>
              ))}
            </section>
          ))}
        </article>
      </main>
    </>
  );
}
