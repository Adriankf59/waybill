/**
 * A replay of a receiver outage, on this machine only:
 *
 *   npm run demo:recovery                    the outage, told step by step
 *   npm run demo:recovery -- --scenario normal | duplicate
 *   npm run trace:recovery                   records every scenario for the page at /recovery/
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
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { recordTrace, runScenario } from "../packages/shop/src/lab.ts";
import { SCENARIOS, type Scenario, type ScenarioId, type Step } from "../packages/shop/src/trace.ts";

const seconds = (ms: number) => `t+${String(ms / 1000).padStart(2, " ")}s`;
/** Which stories are about an outage. The others are told under a plainer heading. */
const FAULTY: readonly ScenarioId[] = ["outage", "duplicate"];
/** Smallest units as a plain amount, for a line of text. */
const amount = (units: string) => (Number(BigInt(units)) / 1e7).toString();

const TRIES = { initial: "first try", retry: "retry", repeat: "repeat by the network" } as const;

function line(step: Step, scenario: Scenario): string {
  const { shop, sender } = step.after;
  const held = `Shop: ${shop.state}; deliveries received: ${shop.received}; rights to the file: ${shop.rights}`;
  if (step.kind === "order") return `the order is invoice ${scenario.order.invoice}; status at the shop: ${shop.state}`;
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
  return `request ${step.request} (${TRIES[step.try]}): ${door}.${next} ${held}`;
}

function tell(scenario: Scenario) {
  const heading = (step: Step, index: number): string | null => {
    if (index === 0) return "A customer orders, and pays the invoice in full";
    const first = scenario.steps.findIndex((one) => one.kind === "delivery");
    if (index === first) return "The sender tells the shop";
    if (step.kind === "restart") return "Processes are restarted. They know only what is on disk";
    if (index === scenario.recovered + 1) return "The same request arrives again";
    return null;
  };
  let section = 0;
  scenario.steps.forEach((step, index) => {
    const title = heading(step, index);
    if (title !== null) console.log(`${section === 0 ? "" : "\n"}${++section}. ${title}`);
    console.log(`  ${seconds(step.at)}  ${line(step, scenario)}`);
  });

  const deliveries = scenario.steps.filter((step) => step.kind === "delivery");
  const tries = deliveries.filter((step) => step.by === "sender").length;
  const repeats = deliveries.length - tries;
  const restarts = scenario.steps.filter((step) => step.kind === "restart" || step.kind === "reload").length;
  const end = scenario.steps[scenario.steps.length - 1]?.after;
  console.log(
    `\nDone: ${tries} ${tries === 1 ? "try" : "tries"} by the sender, ${restarts} ${restarts === 1 ? "restart" : "restarts"}, ${repeats} ${repeats === 1 ? "repeat" : "repeats"}, ` +
      `${end?.requests ?? 0} requests in all, and ${end?.shop.rights ?? 0} right to the file. (Simulated: the ledger part of this run is a fixture.)`,
  );
}

const { values } = parseArgs({ options: { write: { type: "string" }, scenario: { type: "string", default: "outage" } } });

try {
  if (values.write !== undefined) {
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
