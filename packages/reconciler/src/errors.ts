/**
 * An error as a line of the log. The RPC client throws some errors as plain
 * objects with a code and a message, which `String` would turn into
 * "[object Object]"; those are said by their message and code, any other
 * object as its JSON, cut short. An Error with no message is said by its
 * name. Never throws.
 */
export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message !== "" ? error.message : error.name;
  if (typeof error !== "object" || error === null) return String(error);
  const { message, code } = error as { message?: unknown; code?: unknown };
  if (typeof message === "string" && message !== "") return typeof code === "number" || typeof code === "string" ? `${message} (code ${code})` : message;
  let json: string | undefined;
  try {
    json = JSON.stringify(error);
  } catch {
    json = undefined; // a loop, or a bigint
  }
  if (json === undefined || json === "{}") return "an error object without a message";
  return json.length > 300 ? `${json.slice(0, 300)}…` : json;
}
