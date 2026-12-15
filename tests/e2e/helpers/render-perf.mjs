// Loopback Telnet fixture and timing helpers for the render/throughput benchmark.
//
// The fixture is a plain TCP server (no protocol semantics beyond echoing the
// benchmark's ECHO-REQ token). The benchmark's real measurement path is:
//   Node fixture -> loopback socket -> TauTerm Rust Telnet client -> Tauri event
//   -> React/TerminalView -> xterm.write -> parse -> renderer -> paint
// and, for the echo probe, the reverse direction through the real SendBar UI.
//
// xterm answers a DSR query (`ESC[6n`) with `ESC[<row>;<col>R` on its onData
// channel, which TauTerm writes back to the Telnet peer. Receiving that reply on
// the fixture is an end-to-end proof that every byte before the query was
// parsed by the real terminal, independent of which renderer is active.

import net from "node:net";
import { once } from "node:events";
import { echoReplyFor } from "../perf/policy.mjs";

const DSR_REPLY = /\u001b\[(\d+);(\d+)R/g;

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function createRenderPerfFixture() {
  const sockets = new Set();
  const chunks = [];
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    let pending = "";
    socket.on("data", data => {
      const text = data.toString("latin1");
      chunks.push({ at: Date.now(), data: text });
      pending += text;
      let match;
      while ((match = /ECHO-REQ-([A-Za-z0-9-]+)/.exec(pending)) !== null) {
        const base = match[1];
        pending = pending.slice(match.index + match[0].length);
        socket.write(echoReplyFor(base));
      }
      // Negotiation bytes and tokens never need more than a few hundred bytes of carry.
      if (pending.length > 4096) pending = pending.slice(-1024);
    });
  });
  return {
    server,
    sockets,
    chunks,
    async listen() {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      return server.address().port;
    },
    currentSocket() {
      return [...sockets].at(-1) ?? null;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

/** Wait until the fixture has seen at least `expectedCount` DSR replies since `since` (wall clock ms). */
export async function waitForDsr(fixture, { since, expectedCount = 1, timeoutMs = 15_000, label = "DSR" }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const relevant = fixture.chunks.filter(chunk => chunk.at >= since);
    let data = "";
    for (const chunk of relevant) data += chunk.data;
    const matches = [...data.matchAll(DSR_REPLY)];
    if (matches.length >= expectedCount) {
      // Locate the chunk that delivered the expected reply to timestamp it accurately.
      let seen = 0;
      let at = null;
      for (const chunk of relevant) {
        for (const _ of chunk.data.matchAll(DSR_REPLY)) {
          seen += 1;
          if (seen === expectedCount) at = chunk.at;
        }
        if (seen >= expectedCount) break;
      }
      const match = matches[expectedCount - 1];
      return { at, row: Number(match[1]), col: Number(match[2]) };
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `timed out after ${timeoutMs}ms waiting for ${label}: the terminal never answered DSR `
        + `(received ${matches.length}/${expectedCount} replies; last bytes: ${JSON.stringify(data.slice(-120))})`,
      );
    }
    await delay(5);
  }
}

/** First fixture chunk at/after `since` whose data satisfies `predicate`. */
export function firstChunkAfter(fixture, since, predicate) {
  let text = "";
  for (const chunk of fixture.chunks) {
    if (chunk.at < since) continue;
    text += chunk.data;
    if (predicate(chunk.data, text)) return chunk;
  }
  return null;
}

/** All bytes the app wrote to the fixture at/after `since`. */
export function dataSince(fixture, since) {
  return fixture.chunks.filter(chunk => chunk.at >= since).map(chunk => chunk.data).join("");
}
