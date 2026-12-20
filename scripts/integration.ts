/**
 * The integration example, run on this machine only:
 *
 *   npm run demo:integration      the seven steps, told one by one
 *   npm run trace:integration     records the run for the guide at /docs/
 *
 * SIMULATED. The vault is made of fixtures and the clock is moved by hand,
 * so nothing here is a payment and no time below was measured. What is real
 * is the code on both sides: the seven files in `examples/integration/` as
 * the shop, and the service's delivery engine and signature as Waybill.
 *
 * The run itself is `examples/integration/simulation.ts`, which throws when
 * a request ends another way than the example promises. This file tells the
 * run, or with `--write` records what of it may be public. Exits non-zero
 * if the run fails.
 */
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { simulate, type Arrival, type Report } from "../examples/integration/simulation.ts";
import { parseRun, recordingOf } from "../web/lib/integration.ts";

const answer = (arrival: Arrival) => (arrival.status === null ? "no answer" : `answered ${arrival.status}`);
const onDisk = (arrival: Arrival) => `entitlements on disk: ${arrival.entitlements}`;

function tell(report: Report) {
  const [unanswered, delivered, duplicate, forged] = report.arrivals as [Arrival, Arrival, Arrival, Arrival];
  const lines = [
    "Waybill integration, simulated on this machine: a vault made of fixtures, no wallet, no network.",
    "",
    `1  create invoice       invoice ${report.checkout.invoice} opened by the checkout key (simulated vault)`,
    `2  checkout link        ${report.checkout.address.slice(0, 6)}…${report.checkout.address.slice(-6)}`,
    `                        ${report.checkout.payLink.slice(0, 72)}…`,
    "   (the customer pays; the simulated vault marks the invoice paid)",
    `3  receive webhook      first try: ${answer(unanswered)}, the shop's server is down. ${onDisk(unanswered)}.`,
    `                        The engine waits ${unanswered.retryInSeconds} s on its clock, then: ${answer(delivered)}. ${onDisk(delivered)}.`,
    `4  verify signature     a copy signed with another secret: ${answer(forged)}. ${onDisk(forged)}.`,
    `5  deduplicate          the same event again: ${answer(duplicate)}. ${onDisk(duplicate)}, arrivals counted: ${duplicate.received}.`,
    `6  grant entitlement    one, for event ${report.stored.entitlement?.event}, granted at ${report.stored.entitlement?.grantedAt}`,
    `7  confirm fulfilment   a server started anew reads the same order from the file: ${report.stored.entitlement === null ? "not fulfilled" : "fulfilled"}`,
    "",
    "One paid invoice, four requests, one entitlement.",
  ];
  console.log(lines.join("\n"));
}

const { values } = parseArgs({ options: { write: { type: "string" } } });

const report = await simulate();
if (values.write === undefined) {
  tell(report);
} else {
  const recording = recordingOf(report);
  // What is written is what the page will read: if its own reader refuses it, nothing is written.
  const read = parseRun(JSON.parse(JSON.stringify(recording)));
  if (!read.ok) throw new Error(`The recording does not read back: ${read.problem}`);
  writeFileSync(values.write, `${JSON.stringify(read.run, null, 2)}\n`);
  console.log(`Recorded ${read.run.deliveries.length} requests of one event to ${values.write}`);
}
