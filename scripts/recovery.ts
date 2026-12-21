/**
 * A replay of a receiver outage, on this machine only:
 *
 *   npm run demo:recovery                    the outage, told step by step
 *   npm run demo:recovery -- --scenario normal | duplicate
 *   npm run trace:recovery                   records every scenario for the page at /recovery/
 *   npm run demo:recovery:testnet            the outage again, around a real payment from a recording
 *   npm run trace:recovery:testnet           records the scenarios of that payment for the page
 *
 * With `--recording <file>` the ledger part is not made up: it is one paid
 * invoice of testnet (`--invoice`, 1 unless given) read from a recording of
 * the vault the file is named after (or `--vault`), checked by
 * `packages/shop/src/recorded.ts` and held against the published proof of the
 * same invoice, if there is one. That is a check of the copy against itself:
 * it reads no network, and cannot tell a true copy from a consistent forgery. The shop, the sender, the outage and the
 * clock are still this machine's: RECORDED TESTNET PAYMENT, SIMULATED
 * MERCHANT OUTAGE. Nothing is sent to any network and no wallet is used.
 *
 * SIMULATED OUTAGE. Nothing here is on a ledger. The vault is made of
 * fixtures (`packages/shop/src/sim.ts`), the clock is moved by hand, and the
 * shop runs on a local port with its state in a temporary folder that is
 * removed at the end. What is real is the code under test: the service's
 * delivery engine and the shop's server, the same that run on testnet.
 *
 * The story of the outage: an order is paid; the shop's receiver answers 503
 * twice; in between, both the sender and the shop are restarted; the third
 * try gets through; the same request then arrives a few times more. At the
 * end the order must have exactly one right to its file.
 *
 * The run itself is in `packages/shop/src/lab.ts`, which checks every step
 * and throws on an unexpected result. This file only tells it, or writes the
 * trace. Exits non-zero if any step gives an unexpected result.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";

import { recordRecordedTrace, recordTrace, runRecordedScenario, runScenario } from "../packages/shop/src/lab.ts";
import { parseProofs } from "../packages/shop/src/proof.ts";
import { checkRecordedPayment, type CheckedPayment } from "../packages/shop/src/recorded.ts";
import { RECORDED_SCENARIOS, SCENARIOS, TESTNET, type RecordedPayment, type Scenario, type ScenarioId, type Step } from "../packages/shop/src/trace.ts";

const seconds = (ms: number) => `t+${String(ms / 1000).padStart(2, " ")}s`;
/** Which stories are about an outage. The others are told under a plainer heading. */
const FAULTY: readonly ScenarioId[] = ["outage", "duplicate"];
/** Smallest units as a plain amount, for a line of text. */
const amount = (units: string) => (Number(BigInt(units)) / 1e7).toString();

const TRIES = { initial: "first try", retry: "retry", repeat: "repeat by the network" } as const;

/** A hash or an id cut short for a line of text. The trace and the recording keep it whole. */
const short = (text: string) => `${text.slice(0, 8)}…`;

function line(step: Step, scenario: Scenario, recorded: RecordedPayment | null): string {
  const { shop, sender } = step.after;
  const held = `Shop: ${shop.state}; deliveries received: ${shop.received}; rights to the file: ${shop.rights}`;
  if (step.kind === "order") return `the order is invoice ${scenario.order.invoice}; status at the shop: ${shop.state}`;
  if (step.kind === "payment" && recorded !== null) {
    const index = scenario.steps.filter((one, at) => one.kind === "payment" && at <= scenario.steps.indexOf(step)).length - 1;
    const payment = recorded.payments[index];
    const paid = `the recorded payment of ${amount(step.amount)} ${scenario.order.currency} arrives (testnet tx ${short(payment?.tx ?? "")}, ledger ${payment?.ledger})`;
    if (step.net === null || step.fee === null) return `${paid}; the invoice is ${step.after.ledger.status}. ${held}`;
    return `${paid}; the vault settled it in tx ${short(recorded.settlement.tx)}: ${amount(step.net)} ${scenario.order.currency} out, ${amount(step.fee)} fee. ${held}`;
  }
  if (step.kind === "payment") {
    const paid = `a payment of ${amount(step.amount)} ${scenario.order.currency} arrives`;
    if (!step.counted) return `${paid} and is not counted (${step.reason}). Invoice at the simulated vault: ${step.after.ledger.status}. ${held}`;
    if (step.net === null || step.fee === null) return `${paid}; the simulated vault holds it, the invoice is ${step.after.ledger.status}. ${held}`;
    return `${paid}; the simulated vault marks the invoice paid: ${amount(step.net)} ${scenario.order.currency} out, ${amount(step.fee)} fee. ${held}`;
  }
  if (step.kind === "wait") return `time passes on the lab's clock${step.after.ledger.expired ? "; the invoice is past its expiry" : ""}. ${held}`;
  if (step.kind === "cancel") return `the vault's owner cancels the invoice. ${held}`;
  if (step.kind === "restart") return `${step.who.join(" and ")} restarted; they know only what is on disk. ${held}`;
  if (step.kind === "reload") return `the shop's server starts anew and reads its files. ${held}; shipped orders on disk: ${step.after.disk.shipped}`;
  const door =
    step.fault === "outage"
      ? "the receiver answers 503 (simulated outage)"
      : step.fault === "lost-answer"
        ? `the shop takes it and answers ${step.answer}, and the answer is lost on the way (simulated)`
        : `the shop takes it and answers ${step.answer}`;
  const next = sender.failing && sender.nextTryAt !== null ? ` Sender: ${sender.failures} failed in a row, next try at ${seconds(sender.nextTryAt).trim()}.` : "";
  // Around a recorded payment the repeats are the lab's own, brought on purpose: no network brought them.
  const kind = recorded !== null && step.try === "repeat" ? "repeat, brought by the lab" : TRIES[step.try];
  return `request ${step.request} (${kind}): ${door}.${next} ${held}`;
}

function tell(scenario: Scenario, recorded: RecordedPayment | null = null) {
  const heading = (step: Step, index: number): string | null => {
    if (index === 0) return recorded === null ? "A customer orders, and pays the invoice in full" : "A new shop on this machine takes an order for the recorded invoice, and the recorded payment arrives";
    const first = scenario.steps.findIndex((one) => one.kind === "delivery");
    if (index === first) return "The sender tells the shop";
    if (step.kind === "restart") return "Shop and sender are restarted. They know only what is on disk";
    if (index === scenario.recovered + 1) return "The same request arrives again";
    return null;
  };
  let section = 0;
  scenario.steps.forEach((step, index) => {
    const title = heading(step, index);
    if (title !== null) console.log(`${section === 0 ? "" : "\n"}${++section}. ${title}`);
    console.log(`  ${seconds(step.at)}  ${line(step, scenario, recorded)}`);
  });

  const deliveries = scenario.steps.filter((step) => step.kind === "delivery");
  const tries = deliveries.filter((step) => step.by === "sender").length;
  const repeats = deliveries.length - tries;
  const restarts = scenario.steps.filter((step) => step.kind === "restart" || step.kind === "reload").length;
  const end = scenario.steps[scenario.steps.length - 1]?.after;
  if (scenario.reopened !== undefined) {
    const kept = scenario.reopened;
    console.log(`\n  After that, the shop's server starts once more and reads its files: ${kept.shop.state}; deliveries received: ${kept.shop.received}; rights to the file: ${kept.shop.rights}; shipped orders on disk: ${kept.disk.shipped}.`);
  }
  console.log(
    `\nDone: ${tries} ${tries === 1 ? "try" : "tries"} by the sender, ${restarts} ${restarts === 1 ? "restart" : "restarts"}, ${repeats} ${repeats === 1 ? "repeat" : "repeats"}, ` +
      `${end?.requests ?? 0} requests in all, and ${end?.shop.rights ?? 0} right to the file. ` +
      (recorded === null ? "(Simulated: the ledger part of this run is a fixture.)" : `(Recorded: the payment is testnet's; ${faultOf(scenario)} was simulated on this machine.)`),
  );
}

/** The fault a scenario is about, in words. */
const faultOf = (scenario: Scenario) =>
  scenario.steps.some((step) => step.kind === "delivery" && step.fault === "lost-answer") ? "the lost answer" : "the outage";

/** What was read from the recording, and where it ends. */
function source(recorded: RecordedPayment) {
  const [range] = recorded.recording.ranges.filter(([from, to]) => from <= recorded.opened.ledger && to >= recorded.settlement.ledger);
  console.log(`The payment, from the recording (sha256 ${recorded.recording.sha256}, ledgers ${range?.[0]}–${range?.[1]} read in full, recorded ${recorded.recording.recordedAt}):`);
  console.log(`  invoice ${recorded.invoice} of vault ${recorded.vault}, asking ${amount(recorded.opened.asked)} ${recorded.currency} (asset ${recorded.asset})`);
  console.log(`  opened   ledger ${recorded.opened.ledger}  tx ${recorded.opened.tx}  ${recorded.opened.at}`);
  for (const payment of recorded.payments) {
    console.log(`  paid     ledger ${payment.ledger}  tx ${payment.tx}  ${payment.at}  transfer ${payment.event} to mux id ${payment.muxId}: ${amount(payment.amount)} ${recorded.currency}`);
  }
  const { settlement } = recorded;
  console.log(`  settled  ledger ${settlement.ledger}  tx ${settlement.tx}  ${settlement.at}  paid event ${settlement.paid}: ${amount(settlement.net)} ${recorded.currency} out, ${amount(settlement.fee)} fee`);
  console.log(
    recorded.proof === null
      ? "  No published proof names this paid event."
      : `  The published proof ${recorded.proof} names the same paid event. Its merchant record is the real shop's; the shop below is not that shop.`,
  );
  // What "checked" means here, said where the payment is told: the copy against itself, and no network.
  console.log("  The recording was checked for consistency, not against the network: this run reads none. Each transaction above can be looked up in an explorer.");
}

/** The recording named on the command line, checked. Exits with the reason when it cannot stand for a payment. */
function checked(file: string, vault: string | undefined, invoice: string): CheckedPayment {
  const id = vault ?? basename(file).replace(/\.json$/, "");
  if (!/^\d{1,20}$/.test(invoice)) throw new Error(`Not an invoice number: ${invoice}`);
  const proofs = parseProofs(JSON.parse(readFileSync("web/lib/proofs.json", "utf8"))).proofs;
  return checkRecordedPayment(readFileSync(file), { network: TESTNET, vault: id, invoice: BigInt(invoice) }, proofs);
}

const { values } = parseArgs({
  options: {
    write: { type: "string" },
    scenario: { type: "string", default: "outage" },
    recording: { type: "string" },
    vault: { type: "string" },
    invoice: { type: "string", default: "1" },
  },
});

try {
  if (values.recording !== undefined) {
    const payment = checked(values.recording, values.vault, values.invoice);
    if (values.write !== undefined) {
      const trace = await recordRecordedTrace(payment, (scenario, run) => console.log(`${scenario}: local run ${run}, in a state folder of its own, removed at the end`));
      writeFileSync(values.write, `${JSON.stringify(trace, null, 2)}\n`);
      for (const scenario of trace.scenarios) {
        const end = scenario.steps[scenario.steps.length - 1]?.after;
        console.log(`${scenario.id}: ${scenario.steps.length} steps, ${end?.requests ?? 0} requests, ${end?.shop.received ?? 0} received by the shop, ${end?.shop.rights ?? 0} right to the file`);
      }
      console.log(`Wrote ${values.write}. The payment is testnet's, read from ${values.recording} (sha256 ${payment.sha256}); the shop, its order, the sender and the faults ran on this machine: no wallet, no network.`);
    } else {
      if (!(RECORDED_SCENARIOS as readonly string[]).includes(values.scenario)) throw new Error(`No such scenario for a recorded payment: ${values.scenario}. There are ${RECORDED_SCENARIOS.join(", ")}.`);
      const fault = values.scenario === "duplicate" ? " (the shop's answer is lost after it stored the event)" : "";
      console.log(
        `RECORDED TESTNET PAYMENT · SIMULATED MERCHANT OUTAGE${fault}: the payment is read from a recording of testnet; the shop, its order, the sender and the fault run on this machine. No wallet, no network.\n`,
      );
      source(payment.facts);
      console.log("");
      const scenario = await runRecordedScenario(values.scenario as ScenarioId, payment, (run) =>
        console.log(`Local run ${run}: a state folder of its own, removed at the end; a clock that starts at the settlement and is moved by hand.\n`),
      );
      tell(scenario, payment.facts);
    }
  } else if (values.write !== undefined) {
    const trace = await recordTrace();
    writeFileSync(values.write, `${JSON.stringify(trace, null, 2)}\n`);
    for (const scenario of trace.scenarios) {
      const end = scenario.steps[scenario.steps.length - 1]?.after;
      console.log(`${scenario.id}: ${scenario.steps.length} steps, ${end?.requests ?? 0} requests, ${end?.shop.received ?? 0} received by the shop, ${end?.shop.rights ?? 0} right to the file`);
    }
    console.log(`Wrote ${values.write}. Recorded on this machine: no ledger, no wallet, no network.`);
  } else {
    if (!(SCENARIOS as readonly string[]).includes(values.scenario)) throw new Error(`No such scenario: ${values.scenario}. There are ${SCENARIOS.join(", ")}.`);
    const id = values.scenario as ScenarioId;
    console.log(`${FAULTY.includes(id) ? "SIMULATED OUTAGE" : "SIMULATION"}: a local replay. No ledger, no wallet, no network.\n`);
    tell(await runScenario(id));
  }
} catch (error) {
  console.error(`\n${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
