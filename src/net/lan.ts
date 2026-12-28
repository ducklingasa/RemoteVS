import * as os from "node:os";

const VIRTUAL = /virtual|vmware|virtualbox|vethernet|hyper-v|tailscale|zerotier|wsl|docker|loopback|tap-|tun\d|ppp/i;
const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

/** Private IPv4 addresses of physical-looking adapters, most likely first. */
export function findLanAddresses(): string[] {
  const found: string[] = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (!addrs || VIRTUAL.test(name)) continue;
    for (const a of addrs) {
      if (a.family === "IPv4" && !a.internal) found.push(a.address);
    }
  }
  return found.sort((a, b) => Number(PRIVATE.test(b)) - Number(PRIVATE.test(a)));
}
