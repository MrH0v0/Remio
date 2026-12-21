import { randomInt } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";

// Windows can assign a Fetch-restricted port to listen(0). Bind the actual
// fixture server in the private port range so there is no probe/rebind race.
export async function listenForFetch(server: Server, signal?: AbortSignal): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const port = randomInt(49152, 65536);
    server.listen(port, "127.0.0.1");
    try {
      await once(server, "listening", { signal });
      return "http://127.0.0.1:" + port;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const unavailable = code === "EADDRINUSE" || (process.platform === "win32" && code === "EACCES");
      if (!unavailable || attempt === 8) throw error;
    }
  }
}
