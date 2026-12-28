import { createServer } from "node:net";

/**
 * A port on the loopback interface that nothing holds now. A plane refuses port 0, and a
 * number picked in a test can already be the port of an outgoing connection of another.
 */
export async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const address = probe.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}
