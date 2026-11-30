/**
 * Minimal reader for the RFC 822 messages nodemailer's stream transport
 * produces in tests: top-level headers (unfolded, lower-cased keys) and the
 * decoded text/plain and text/html parts. Enough for assertions; not a
 * general MIME parser.
 */
export type ParsedMail = {
  raw: string;
  headers: Record<string, string>;
  text: string;
  html: string;
};

/** RFC 2047 encoded words (=?UTF-8?Q?...?= / =?UTF-8?B?...?=), as nodemailer writes non-ASCII headers. */
function decodeWords(value: string): string {
  return value
    .replace(/\?=\s+=\?/g, "?==?")
    .replace(/=\?([^?]+)\?([QqBb])\?([^?]*)\?=/g, (_, _charset: string, enc: string, text: string) => {
      if (enc.toUpperCase() === "B") return Buffer.from(text, "base64").toString("utf8");
      const bytes = text.replace(/_/g, " ").replace(/=([0-9A-F]{2})/gi, (__, h: string) => String.fromCharCode(parseInt(h, 16)));
      return Buffer.from(bytes, "latin1").toString("utf8");
    });
}

function splitHead(block: string): [Record<string, string>, string] {
  const idx = block.indexOf("\n\n");
  const head = idx === -1 ? block : block.slice(0, idx);
  const body = idx === -1 ? "" : block.slice(idx + 2);
  const headers: Record<string, string> = {};
  for (const line of head.replace(/\n[ \t]+/g, " ").split("\n")) {
    const c = line.indexOf(":");
    if (c > 0) headers[line.slice(0, c).trim().toLowerCase()] = decodeWords(line.slice(c + 1).trim());
  }
  return [headers, body];
}

function decode(body: string, encoding: string | undefined): string {
  const enc = (encoding ?? "").toLowerCase();
  if (enc === "base64") return Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
  if (enc === "quoted-printable") {
    const bytes = body
      .replace(/=\n/g, "")
      .replace(/=([0-9A-F]{2})/gi, (_, h: string) => `%${h}`);
    try {
      return decodeURIComponent(bytes.replace(/%(?![0-9A-F]{2})/gi, "%25"));
    } catch {
      return bytes;
    }
  }
  return body;
}

export function parseMail(raw: string): ParsedMail {
  const [headers, body] = splitHead(raw.replace(/\r\n/g, "\n"));
  const out: ParsedMail = { raw, headers, text: "", html: "" };
  const boundary = /boundary="?([^";]+)"?/i.exec(headers["content-type"] ?? "")?.[1];
  const parts = boundary
    ? body.split(`--${boundary}`).slice(1, -1).map((p) => splitHead(p.replace(/^\n/, "")))
    : [[headers, body] as [Record<string, string>, string]];
  for (const [h, b] of parts) {
    const type = (h["content-type"] ?? "text/plain").toLowerCase();
    const value = decode(b.replace(/\n$/, ""), h["content-transfer-encoding"]);
    if (type.startsWith("text/html")) out.html = value;
    else if (type.startsWith("text/plain")) out.text = value;
  }
  return out;
}
