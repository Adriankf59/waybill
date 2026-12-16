"use client";
// Integration guide. Static content in two languages; the code samples are
// the files in `examples/`, read when the site is built.
import { Fragment, useEffect, useState, type ReactNode } from "react";

import { useLanguage, useT } from "../hooks/language.tsx";
import { EXAMPLE_VAULT } from "../lib/config.ts";
import { payLink, PAY_PATH, vaultPrefs } from "../lib/data.ts";
import { GUIDE, type Block, type CodeKey } from "../lib/docs-content.ts";
import { AppHeader, CopyButton } from "./ui.tsx";

export type ExampleFiles = Record<"address" | "status" | "wait" | "webhook" | "create" | "checkout", string>;

interface Sample {
  /** What the block is labelled with: a file to run, or the kind of snippet. */
  label: string;
  text: string;
}

function samples(files: ExampleFiles, vault: string, origin: string, lang: "en" | "id"): Record<CodeKey, Sample> {
  const buttonLabel = lang === "id" ? "Bayar dengan Waybill" : "Pay with Waybill";
  return {
    setup: { label: "shell", text: `npm install\nnpx tsx examples/check-invoice.ts ${vault} 1` },
    button: { label: "html", text: `<a href="${payLink(vault, 1n, null, origin)}">${buttonLabel}</a>` },
    address: { label: "examples/deposit-address.ts", text: files.address },
    status: { label: "examples/check-invoice.ts", text: files.status },
    wait: { label: "examples/wait-for-payment.ts", text: files.wait },
    webhook: { label: "examples/webhook-receiver.ts", text: files.webhook },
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
        "curl -X POST http://localhost:8790/orders \\",
        "  -H 'Content-Type: application/json' \\",
        `  -d '{"amount": "12.5", "description": "Order 1042"}'`,
        `# {"invoice":1,"address":"W…","payLink":"…${PAY_PATH}?vault=…&id=1&d=…"}`,
        "",
        "curl http://localhost:8790/orders/1",
        '# {"invoice":1,"status":"Paid","paid":true,"due":"125000000","held":"0"}',
      ].join("\n"),
    },
    verify: { label: "shell", text: `npm run verify -- --vault ${vault}` },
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

function GuideBlock({ item, code, copyLabel }: { item: Block; code: Record<CodeKey, Sample>; copyLabel: string }) {
  if ("p" in item) return <p>{inline(item.p)}</p>;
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
  return (
    <figure className="code">
      <figcaption className="code__bar">
        <span>{sample.label}</span>
        <CopyButton text={sample.text} label={copyLabel} />
      </figcaption>
      <pre tabIndex={0}>
        <code>{highlight(sample.text, sample.label)}</code>
      </pre>
    </figure>
  );
}

export function Docs({ files }: { files: ExampleFiles }) {
  const { lang } = useLanguage();
  const t = useT();
  const guide = GUIDE[lang];

  // The reader's own vault when this browser has one, so samples can be pasted as they are.
  const [site, setSite] = useState({ vault: EXAMPLE_VAULT, origin: "http://localhost:5173" });
  useEffect(() => {
    setSite({ vault: vaultPrefs.last() ?? EXAMPLE_VAULT, origin: location.origin });
  }, []);
  const code = samples(files, site.vault, site.origin, lang);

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
                  <GuideBlock item={item} code={code} copyLabel={guide.copy} />
                </Fragment>
              ))}
            </section>
          ))}
        </article>
      </main>
    </>
  );
}
