import { held, positionKey } from "../../sdk/src/index.ts";
import { errorText } from "./errors.ts";
import type { Outcome, ReconcileReport } from "./reconcile.ts";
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

/** Tells outcomes apart for whoever prints each one once: a transfer that was skipped can still be settled later. */
export const outcomeKey = (outcome: Outcome): string => `${positionKey(outcome.transfer.position)} ${outcome.kind}`;

export function reconcileLines(report: ReconcileReport): string[] {
  if (report.scannedTo === 0) return ["The vault has no invoices yet, so there is nothing to settle."];
  const lines = [`Read ledgers ${report.scannedFrom}–${report.scannedTo}.`];
  if (report.gap) {
    lines.push(
      "Warning: the vault's cursor is older than what this RPC still serves. Transfers in between were not seen.",
    );
  }
  if (report.outcomes.length === 0 && report.stopped === null) lines.push("No new transfers.");
  for (const outcome of report.outcomes) {
    const { transfer } = outcome;
    const what = `${formatUnits(transfer.amount)} at ${positionKey(transfer.position)}`;
    lines.push(
      outcome.kind === "settled"
        ? `  settled  ${what} → invoice ${outcome.invoiceId} is ${outcome.status}  (tx ${outcome.hash})`
        : `  skipped  ${what}: ${outcome.reason}`,
    );
  }
  if (report.stopped !== null) {
    const { transfer, error } = report.stopped;
    const what = transfer === null ? "" : `${formatUnits(transfer.amount)} at ${positionKey(transfer.position)}: `;
    lines.push(`  waiting  ${what}${errorText(error)}`);
  }
  return lines;
}

/** How many of a report's transfers and settlements only the recording vouches for. */
export const recordedOnly = (report: VerifyReport): number =>
  report.recorded === null ? 0 : report.recorded.transfers + report.recorded.settlements;

export function verifyLines(report: VerifyReport): string[] {
  const counts = `${report.transfers} transfers in, ${report.settlements} settlements.`;
  const lines: string[] = [];
  if (report.recorded === null) lines.push(`Read ledgers ${report.scannedFrom}–${report.scannedTo}: ${counts}`);
  else {
    const ranges = report.recorded.ranges.map(([from, to]) => `${from}–${to}`).join(", ");
    lines.push(`Read ledgers ${report.live[0]}–${report.live[1]} from the RPC: ${counts}`);
    lines.push(`Recording of ledgers ${ranges || "(none)"}, last added to ${report.recorded.recordedAt}.`);
    lines.push(
      recordedOnly(report) === 0
        ? "  The RPC still serves everything in it, so nothing here rests on the recording."
        : `  ${report.recorded.transfers} transfers and ${report.recorded.settlements} settlements are older than the RPC serves and come from the recording alone.\n` +
            "  Each names its transaction, which an explorer or an archive node can confirm.",
    );
  }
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
    lines.push(
      recordedOnly(report) === 0
        ? "No mismatches: every settlement matches a transfer, and the totals add up."
        : "No mismatches: every settlement matches a transfer, and the totals add up, as far as the recording is true.",
    );
  } else {
    lines.push("No mismatches in the settlements that could be checked.");
  }
  return lines;
}
