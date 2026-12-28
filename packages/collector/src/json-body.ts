/** The body of a JSON answer, in a buffer of its own that can move between threads. */
export function jsonBody(value: unknown): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(value)}\n`);
}
