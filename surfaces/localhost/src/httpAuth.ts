import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, lstat, mkdir, rename, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";

// The launch capability is delivered through a private file, never through an
// unauthenticated HTTP response. A client id selects a stream; it is not auth.
export function createLocalHttpAuth(port: number, stateDir: string) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid localhost port");
  const token = randomBytes(32).toString("hex");
  const directory = join(stateDir, "localhost-auth");
  const launchFile = join(directory, `${port}.url`);
  let ready = false;

  function handle(req: IncomingMessage, res: ServerResponse, path: string): boolean {
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-frame-options", "DENY");
    const host = req.headers.host;
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      res.writeHead(403).end("Untrusted host");
      return true;
    }
    if (req.headers.origin !== undefined && req.headers.origin !== `http://${host}`) {
      res.writeHead(403).end("Untrusted origin");
      return true;
    }
    if (!ready) { res.writeHead(503).end("Starting localhost session"); return true; }
    if (path !== "/session" && path !== "/events" && path !== "/rpc") return false;
    res.setHeader("cache-control", "no-store");
    const bearer = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
    // Cookies are shared across ports. Require the capability explicitly so it
    // cannot be sent to an unrelated local app through a browser cookie.
    if (!bearer || !timingSafeEqual(Buffer.from(bearer), Buffer.from(token))) {
      res.writeHead(401).end("Open the app using its private launch link");
      return true;
    }
    if (req.headers["sec-fetch-site"] === "cross-site") {
      res.writeHead(403).end("Cross-site requests are not allowed");
      return true;
    }
    if (path === "/session") {
      if (req.method !== "GET") {
        res.writeHead(405, { allow: "GET" }).end();
      } else {
        res.writeHead(204).end();
      }
      return true;
    }
    return false;
  }

  async function publishLaunchUrl(): Promise<void> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if ((await lstat(directory)).isSymbolicLink()) throw new Error("Local auth directory must not be a symlink");
    await chmod(directory, 0o700);
    const temporary = join(directory, `${port}.${randomBytes(8).toString("hex")}.tmp`);
    await writeFile(temporary, `http://127.0.0.1:${port}/#agentnet_session=${token}\n`, { mode: 0o600, flag: "wx" });
    await rename(temporary, launchFile);
    ready = true;
  }

  return { handle, publishLaunchUrl, launchFile };
}
