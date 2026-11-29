import net from "node:net";

/**
 * A stand-in for clamd that speaks the real INSTREAM protocol, so the client
 * in src/services/malware-scan.service.ts is tested end to end without
 * ClamAV. A payload containing MALWARE_MARKER is reported as infected. No real
 * malware or EICAR test string is used (some tools flag source files with it).
 */
export const MALWARE_MARKER = "FAKE-MALWARE-MARKER-FOR-TESTS";

type Mode = "normal" | "hang" | "size-limit";

export async function startFakeClamd(mode: Mode = "normal") {
  const received: Buffer[] = [];
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let commandRead = false;
    const chunks: Buffer[] = [];
    sock.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (!commandRead) {
        const end = buf.indexOf(0);
        if (end < 0) return;
        if (buf.subarray(0, end).toString() !== "zINSTREAM") {
          sock.end("UNKNOWN COMMAND\0");
          return;
        }
        commandRead = true;
        buf = buf.subarray(end + 1);
      }
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (len === 0) {
          const payload = Buffer.concat(chunks);
          received.push(payload);
          if (mode === "hang") return;
          if (mode === "size-limit") return void sock.end("INSTREAM size limit exceeded. ERROR\0");
          const infected = payload.includes(Buffer.from(MALWARE_MARKER));
          sock.end(infected ? "stream: Fake.Test.Signature FOUND\0" : "stream: OK\0");
          return;
        }
        if (buf.length < 4 + len) return;
        chunks.push(Buffer.from(buf.subarray(4, 4 + len)));
        buf = buf.subarray(4 + len);
      }
    });
    sock.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    received,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** A port with nothing listening on it. */
export async function closedPort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}
