/**
 * Pure parser for `/proc/net/tcp` and `/proc/net/tcp6`: listening sockets
 * (state 0A) with their local address, port, and socket inode, which the
 * linux adapter joins to pids through `/proc/<pid>/fd`.
 */

export interface ProcListening {
  inode: number;
  port: number;
  address: string;
}

function ipv4(hex: string): string {
  // Little-endian 32-bit word: "0100007F" is 127.0.0.1.
  const bytes = [6, 4, 2, 0].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return bytes.join(".");
}

function ipv6(hex: string): string {
  // Four little-endian 32-bit words.
  const groups: string[] = [];
  for (let word = 0; word < 4; word += 1) {
    const chunk = hex.slice(word * 8, word * 8 + 8);
    const bytes = [6, 4, 2, 0].map((i) => chunk.slice(i, i + 2));
    groups.push(bytes[0]! + bytes[1]!, bytes[2]! + bytes[3]!);
  }
  return groups.map((group) => group.replace(/^0+(?=.)/, "").toLowerCase()).join(":");
}

export function parseListening(text: string, family: 4 | 6): ProcListening[] {
  const out: ProcListening[] = [];
  for (const line of text.split(/\r?\n/).slice(1)) {
    const columns = line.trim().split(/\s+/);
    if (columns.length < 10) continue;
    const [address, portHex] = (columns[1] ?? "").split(":");
    if (columns[3] !== "0A" || address === undefined || portHex === undefined) continue;
    const port = parseInt(portHex, 16);
    const inode = Number(columns[9]);
    if (!Number.isSafeInteger(inode) || inode <= 0 || !(port > 0 && port <= 65_535)) continue;
    if (family === 4 && !/^[0-9A-Fa-f]{8}$/.test(address)) continue;
    if (family === 6 && !/^[0-9A-Fa-f]{32}$/.test(address)) continue;
    out.push({ inode, port, address: family === 4 ? ipv4(address) : ipv6(address) });
  }
  return out;
}
