// Amounts as text. Kept free of the DOM so it can be tested on its own.

const DECIMALS = 7;
const UNIT = 10n ** BigInt(DECIMALS);

/** Smallest units to text: at least two decimals, at most seven, grouped thousands. */
export function money(amount: bigint): string {
  const sign = amount < 0n ? "-" : "";
  const abs = amount < 0n ? -amount : amount;
  const whole = (abs / UNIT).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = (abs % UNIT).toString().padStart(DECIMALS, "0").replace(/0+$/, "").padEnd(2, "0");
  return `${sign}${whole}.${fraction}`;
}

/** "120.5" → 1205000000n. Null for anything that isn't a positive amount with up to seven decimals. */
export function toUnits(text: string): bigint | null {
  const match = /^(\d{1,12})(?:\.(\d{1,7}))?$/.exec(text.trim().replaceAll(",", ""));
  if (match?.[1] === undefined) return null;
  const units = BigInt(match[1]) * UNIT + BigInt((match[2] ?? "").padEnd(DECIMALS, "0"));
  return units > 0n ? units : null;
}

/**
 * Rows of cells as CSV text. A cell with a comma, a quote or a line break is
 * quoted. A cell that a spreadsheet would run as a formula (it starts with
 * `=`, `+`, `-` or `@`) gets a leading apostrophe: descriptions are free text,
 * and whoever opens the file did not write them all.
 */
export function toCsv(rows: string[][]): string {
  const cell = (text: string) => {
    const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
    return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
  };
  return rows.map((row) => `${row.map(cell).join(",")}\r\n`).join("");
}

/** Smallest units as the plain decimal text Stellar operations take: "12.5000000". */
export function toAmountText(units: bigint): string {
  if (units < 0n) throw new Error("Negative amount");
  return `${units / UNIT}.${(units % UNIT).toString().padStart(DECIMALS, "0")}`;
}
