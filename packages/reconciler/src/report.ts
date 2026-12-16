import { held, positionKey } from "../../sdk/src/index.ts";
import type { ReconcileReport } from "./reconcile.ts";
import type { VerifyReport } from "./verify.ts";

/** Stellar assets have 7 decimals. */
const DECIMALS = 7n;

/** `250000000n` → `"25"`, `1250000n` → `"0.125"`. */
export function formatUnits(amount: bigint): string {
  const sign = amount < 0n ? "-" : "";
  const abs = amount < 0n ? -amount : amount;
  const base = 10n ** DECIMALS;
  const fraction = (abs % base).toString().padStart(Number(DECIMALS), "0").replace(/0+$/, "");
  return `${sign}${abs / base}${fraction === "" ? "" : `.${fraction}`}`;
}

export function reconcileLines(report: ReconcileReport): string[] {
  if (report.scannedTo === 0) return ["The vault has no invoices yet, so there is nothing to settle."];
  const lines = [`Read ledgers ${report.scannedFrom}–${report.scannedTo}.`];
  if (report.gap) {
    lines.push(
      "Warning: the vault's cursor is older than what this RPC still serves. Transfers in between were not seen.",
    );
  }
  if (report.outcomes.length === 0) lines.push("No new transfers.");
  for (const outcome of report.outcomes) {
    const { transfer } = outcome;
    const what = `${formatUnits(transfer.amount)} at ${positionKey(transfer.position)}`;
    lines.push(
      outcome.kind === "settled"
        ? `  settled  ${what} → invoice ${outcome.invoiceId} is ${outcome.status}  (tx ${outcome.hash})`
        : `  skipped  ${what}: ${outcome.reason}`,
    );
  }
  return lines;
}

export function verifyLines(report: VerifyReport): string[] {
  const lines = [
    `Read ledgers ${report.scannedFrom}–${report.scannedTo}: ${report.transfers} transfers in, ${report.settlements} settlements.`,
  ];
  for (const [id, invoice] of report.invoices) {
    lines.push(
      `  invoice ${id}: ${invoice.status.padEnd(9)} due ${formatUnits(invoice.amount)}, received ${formatUnits(invoice.received)}, held ${formatUnits(held(invoice))}`,
    );
  }
  for (const finding of report.findings) {
    lines.push(`  ${finding.level === "mismatch" ? "MISMATCH" : "note"}: ${finding.message}`);
  }
  const mismatches = report.findings.filter((finding) => finding.level === "mismatch").length;
  if (mismatches > 0) {
    lines.push(`${mismatches} mismatch${mismatches === 1 ? "" : "es"} found.`);
  } else if (report.complete) {
    lines.push("No mismatches: every settlement matches a transfer, and the totals add up.");
  } else {
    lines.push("No mismatches in the settlements that could be checked.");
  }
  return lines;
}
