import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import * as forge from "node-forge";

export interface TlsMaterial {
  key: string;
  cert: string;
  /** CA certificate in DER form, served to the phone for trust installation. */
  caDer: Buffer;
  leafRegenerated: boolean;
}

const DAY_MS = 86_400_000;
const CA_YEARS = 10;
const LEAF_DAYS = 365;
const RENEW_BEFORE_DAYS = 30;
const CA_NAME = "my-copilot-remote local CA";

const generateKeyPair = promisify(
  (opts: forge.pki.rsa.GenerateKeyPairOptions, cb: (err: Error | null, kp: forge.pki.rsa.KeyPair) => void) =>
    forge.pki.rsa.generateKeyPair(opts, cb),
);

function newKeyPair(): Promise<forge.pki.rsa.KeyPair> {
  return generateKeyPair({ bits: 2048, e: 0x10001 });
}

function serialNumber(): string {
  // Leading "01" keeps the integer positive.
  return "01" + forge.util.bytesToHex(forge.random.getBytesSync(15));
}

async function createCa(now: Date) {
  const keys = await newKeyPair();
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = serialNumber();
  cert.validity.notBefore = new Date(now.getTime() - DAY_MS);
  cert.validity.notAfter = new Date(now.getTime() + CA_YEARS * 365 * DAY_MS);
  const attrs = [
    { name: "commonName", value: CA_NAME },
    { name: "organizationName", value: "my-copilot-remote" },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: "basicConstraints", cA: true, critical: true },
    { name: "keyUsage", keyCertSign: true, cRLSign: true, critical: true },
    { name: "subjectKeyIdentifier" },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return { keys, cert };
}

async function createLeaf(
  ca: { keys: forge.pki.rsa.KeyPair; cert: forge.pki.Certificate },
  ips: string[],
  now: Date,
) {
  const keys = await newKeyPair();
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = serialNumber();
  cert.validity.notBefore = new Date(now.getTime() - DAY_MS);
  cert.validity.notAfter = new Date(now.getTime() + LEAF_DAYS * DAY_MS);
  cert.setSubject([{ name: "commonName", value: "my-copilot-remote" }]);
  cert.setIssuer(ca.cert.subject.attributes);
  cert.setExtensions([
    { name: "basicConstraints", cA: false },
    { name: "keyUsage", digitalSignature: true, keyEncipherment: true, critical: true },
    { name: "extKeyUsage", serverAuth: true },
    {
      name: "subjectAltName",
      altNames: [
        { type: 2, value: "localhost" },
        { type: 7, ip: "127.0.0.1" },
        ...ips.map((ip) => ({ type: 7, ip })),
      ],
    },
  ]);
  cert.sign(ca.keys.privateKey, forge.md.sha256.create());
  return { keys, cert };
}

interface LeafMeta {
  ips: string[];
  notAfter: number;
}

function readIfExists(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

export function leafNeedsRenewal(meta: LeafMeta | null, ips: string[], now: Date): boolean {
  if (!meta) return true;
  if (meta.notAfter - now.getTime() < RENEW_BEFORE_DAYS * DAY_MS) return true;
  return !ips.every((ip) => meta.ips.includes(ip));
}

/** Loads or creates the local CA and a leaf certificate covering the given LAN IPs. */
export async function ensureTls(dir: string, ips: string[], now: Date = new Date()): Promise<TlsMaterial> {
  fs.mkdirSync(dir, { recursive: true });
  const f = (n: string) => path.join(dir, n);

  let caKeyPem = readIfExists(f("ca.key.pem"));
  let caCertPem = readIfExists(f("ca.crt.pem"));
  let ca: { keys: forge.pki.rsa.KeyPair; cert: forge.pki.Certificate };

  if (caKeyPem && caCertPem) {
    const privateKey = forge.pki.privateKeyFromPem(caKeyPem);
    const cert = forge.pki.certificateFromPem(caCertPem);
    ca = { keys: { privateKey, publicKey: cert.publicKey as forge.pki.rsa.PublicKey }, cert };
  } else {
    ca = await createCa(now);
    caKeyPem = forge.pki.privateKeyToPem(ca.keys.privateKey);
    caCertPem = forge.pki.certificateToPem(ca.cert);
    fs.writeFileSync(f("ca.key.pem"), caKeyPem, { mode: 0o600 });
    fs.writeFileSync(f("ca.crt.pem"), caCertPem);
    for (const stale of ["leaf.key.pem", "leaf.crt.pem", "leaf.meta.json"]) fs.rmSync(f(stale), { force: true });
  }

  let meta: LeafMeta | null = null;
  try {
    meta = JSON.parse(readIfExists(f("leaf.meta.json")) ?? "null") as LeafMeta | null;
  } catch {
    meta = null;
  }
  let key = readIfExists(f("leaf.key.pem"));
  let cert = readIfExists(f("leaf.crt.pem"));
  let regenerated = false;

  if (!key || !cert || leafNeedsRenewal(meta, ips, now)) {
    const leaf = await createLeaf(ca, ips, now);
    key = forge.pki.privateKeyToPem(leaf.keys.privateKey);
    cert = forge.pki.certificateToPem(leaf.cert);
    fs.writeFileSync(f("leaf.key.pem"), key, { mode: 0o600 });
    fs.writeFileSync(f("leaf.crt.pem"), cert);
    fs.writeFileSync(
      f("leaf.meta.json"),
      JSON.stringify({ ips, notAfter: leaf.cert.validity.notAfter.getTime() } satisfies LeafMeta),
    );
    regenerated = true;
  }

  const caDer = Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(ca.cert)).getBytes(), "binary");
  return { key, cert, caDer, leafRegenerated: regenerated };
}
