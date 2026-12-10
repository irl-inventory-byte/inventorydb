/**
 * The Google service account's private key (GOOGLE_PRIVATE_KEY) as a proper PEM. A key pasted into a
 * secrets box often loses its line breaks (they become spaces, or literal "\n"), which Google's client
 * can't read ("DECODER routines::unsupported"). This rebuilds the standard 64-character lines, so the key
 * works however it was pasted.
 */
export function googlePrivateKey(): string {
  const raw = (process.env.GOOGLE_PRIVATE_KEY ?? "").trim().replace(/^"|"$/g, "");
  const m = raw.match(/-----BEGIN ([A-Z ]*PRIVATE KEY)-----([\s\S]*?)-----END \1-----/);
  if (!m) return raw.replace(/\\n/g, "\n");
  const body = m[2].replace(/\\n|\s+/g, "");
  return `-----BEGIN ${m[1]}-----\n${(body.match(/.{1,64}/g) ?? []).join("\n")}\n-----END ${m[1]}-----\n`;
}
