import { createBlogReads } from "@iqlabs-official/agent-sdk/chat/blogReads";
// AgentNet localhost surface — the HTTP form of vscode's extension host.
// NOT a remote server: this is a LOCAL node process on the user's own machine (and,
// on Android, inside their own phone). It serves the webview to a browser / WebView
// over 127.0.0.1 and nothing leaves the device.
//
// Transport = HTTP-RPC + SSE (the pattern OpenGUI/codex-mobile/anyclaw converged on,
// over a single WebSocket): commands go UI→server as POST /rpc; events go server→UI as
// an SSE stream on GET /events. This is steadier than WS inside an Android WebView
// (no upgrade/firewall issues) and SSE's cursor lets a dropped stream replay missed
// events. The chat dispatcher is unchanged — its ChatTransport.send() feeds the SSE
// writer and ChatTransport.onRecv() is fed by the POST handler, so approvals and every
// other message work exactly as over WS (CODE-RULES: one dispatcher, swap the pipe).
//
// One SSE connection = one chat (one browser tab / one Android WebView). The server
// hands the client an id on connect; the client tags every POST with it, so a POST is
// routed to the matching chat's onRecv. vscode plugs the dispatcher into a panel;
// here it plugs into {SSE writer, POST fan-in} — same shape.
//
// Wallet: unlike vscode/cli (which load a local keypair from disk), the browser
// connects a wallet (Phantom/Solflare/…). So this host boots with NO wallet — the
// runtime is built lazily the first time a client POSTs {connectWallet, address,
// signature} from the onboarding page. One host = one user, so the first connect wins
// and every later client (e.g. the chat page after onboarding) shares that runtime.

import { createServer, type ServerResponse } from "node:http";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, normalize, extname } from "node:path";
import { homedir } from "node:os";
import {
  connect,
  createChatSession,
  listClaudeModelOptions,
  listCodexModelOptions,
  TransportApprovalChannel,
  withTimeout,
  webWallet,
  getStorageInfo,
  STORAGE_OPTIONS,
  detectCli,
  startClaudeLogin,
  markClaudeConnected,
  startCodexLogin,
  markCodexConnected,
  saveCodexApiKey,
  saveCustomEngineConfig,
  loadCustomEngineConfig,
  clearCustomEngineConfig,
  maskedCustomEngine,
  CUSTOM_ENGINE_PRESETS,
  customModelOption,
  messageBinary,
  logoutClaude,
  logoutCodex,
  getEngineVersions,
  updateEngine,
  type AgentRuntime,
  type CloudStatus,
  type ClaudeLogin,
  type CodexLogin,
  type Wallet,
  type SessionMeta,
  type GoogleLogin,
  type StorageConfig,
  switchStorage,
  disconnectCloud,
  agentnetFolderLink,
  startGoogleLoginFixed,
  saveGoogleCreds,
  hasGoogleCreds,
  isCloudConnected,
  marketplaceEnv,
  saveHeliusKey,
  maskedHeliusKey,
  hasDasRpc,
  getNetwork,
  saveGithubToken,
  maskedGithubToken,
  loadGithubToken,
  registerVerifiedWork,
  workflowMintsAmong,
  localWallet,
  manualStorage,
} from "@iqlabs-official/agent-sdk";
import { SessionStore } from "@iqlabs-official/agent-sdk/account/store";
import { migrateSessions } from "@iqlabs-official/agent-sdk/account/migrate";
import { exportKeypair, importKeypair, solanaDefaultKeypairPath } from "@iqlabs-official/agent-sdk/account/localWallet";
import { createLocalHttpAuth } from "./httpAuth.js";

const PORT = Number(process.env.AGENTNET_PORT ?? 4317);
const localAuth = createLocalHttpAuth(PORT, process.env.AGENTNET_HOME || join(homedir(), ".agentnet"));
// This surface serves the app to a user with a system browser (desktop web + the Android
// shell), so a http://localhost:PORT link the agent hands back actually opens. Declare that
// to the runtime, which then gives the agent the "serve web apps + hand back a link" memory
// hint (packages/core memory/previewSection). The cli/vscode surfaces never set this, so
// their agents are not told to serve a preview no one there would open.
process.env.AGENTNET_PREVIEW_HINT = "1";
const GOOGLE_AUTHORIZE_URL = process.env.GOOGLE_AUTHORIZE_URL || "";

// The built React UI (surfaces/webview/dist) this host serves. Default is the sibling
// surface relative to this bundle; the Android shell can point elsewhere via env. The
// UI's transport (POST /rpc + SSE /events) is served by this same process.
const WEBVIEW_DIR =
  process.env.AGENTNET_WEBVIEW_DIR ??
  join(dirname(fileURLToPath(import.meta.url)), "..", "..", "webview", "dist");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".png": "image/png",
};

// Serve a file from the webview build. Any path that isn't a real asset falls back to
// index.html — it's a single-page app, so the SPA does its own (wallet → chat) routing.
async function serveWebview(path: string, res: ServerResponse): Promise<void> {
  // Strip the leading slash and normalize away any ../ so a request can't escape the dir.
  const rel = normalize(path).replace(/^(\.\.[/\\])+/, "").replace(/^[/\\]+/, "");
  const isAsset = rel !== "" && extname(rel) !== "";
  const file = join(WEBVIEW_DIR, isAsset ? rel : "index.html");
  try {
    const body = await readFile(file);
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
    res.end(body);
  } catch {
    if (isAsset) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(500).end(
      "webview build not found. Run `pnpm --filter agentnet-webview build` " +
        "or set AGENTNET_WEBVIEW_DIR",
    );
  }
}
// How many recent events to keep per client for SSE replay after a reconnect. A turn
// is well under this; the buffer only needs to cover a brief network drop.
const REPLAY_BUFFER = 256;

// The one runtime for this host, built on first wallet connect. Null until then; once
// set, every client uses it (so the chat page after onboarding finds it ready).
let wallet: Wallet | null = null;
let runtime: AgentRuntime | null = null;
let walletAddress: string | null = null;
let guestWallet: Wallet | null = null;
let walletEpoch = 0;

const GUEST_WALLET_PATH = join(
  process.env.AGENTNET_HOME || join(homedir(), ".agentnet"),
  "guest-wallet.json",
);

// The user's last wallet choice, persisted so a server restart can't silently change it:
// "local" re-adopts the device keypair at boot; "external" leaves reconnection to the
// wallet-app flow (per-action authorization — MWA Keystore restore or a fresh connect
// prompt). Cleared on explicit disconnect. Only an explicit user connect switches modes;
// the UI's silent restore is ignored while the persisted mode says local.
type WalletMode = "local" | "external";
const WALLET_MODE_PATH = join(
  process.env.AGENTNET_HOME || join(homedir(), ".agentnet"),
  "wallet-mode.json",
);

async function loadWalletMode(): Promise<WalletMode | null> {
  try {
    const { mode } = JSON.parse(await readFile(WALLET_MODE_PATH, "utf8"));
    return mode === "local" || mode === "external" ? mode : null;
  } catch {
    return null; // missing/corrupt file = no standing choice
  }
}

async function saveWalletMode(mode: WalletMode): Promise<void> {
  // Best-effort: a failed write must never block the connect itself.
  try {
    await mkdir(dirname(WALLET_MODE_PATH), { recursive: true });
    await writeFile(WALLET_MODE_PATH, JSON.stringify({ mode }));
  } catch (e) {
    console.error("[wallet] could not persist wallet mode:", e);
  }
}

function clearWalletMode(): Promise<void> {
  return rm(WALLET_MODE_PATH, { force: true });
}

async function deviceGuestWallet(): Promise<Wallet> {
  if (guestWallet) return guestWallet;
  const loaded = await localWallet(GUEST_WALLET_PATH);
  // The device key may sign the fixed session-key message, but it is not a chain wallet.
  // Keep marketplace reads available to the agent while making every transaction-signing
  // path fail closed until the user connects a real wallet.
  guestWallet = {
    ...loaded.wallet,
    async signTransaction() {
      throw new Error("Connect a wallet to use on-chain actions.");
    },
    async signAllTransactions() {
      throw new Error("Connect a wallet to use on-chain actions.");
    },
  } as Wallet;
  return guestWallet;
}

async function ensureGuestRuntime(): Promise<AgentRuntime> {
  if (walletAddress && wallet) return ensureRuntime(wallet);
  const guest = await deviceGuestWallet();
  if (wallet !== guest) {
    wallet = guest;
    runtime = null;
    walletEpoch += 1;
  }
  return ensureRuntime(guest);
}

// A wallet's manual store is always keyed by its own address; keep the pairing in one place.
function sessionStoreFor(w: Wallet): SessionStore {
  return new SessionStore(w, manualStorage(w.address));
}

// Preserve the value-first conversation when the user opts in (issue #123). Guest pages are
// decrypted with the device key and re-encrypted into the real wallet's local store; the
// copy loop (dedupe/resume/fault tolerance) lives in core's migrateSessions, this owns the
// surface part only: which wallets and stores are involved. Scoped to ONE session, so
// connecting a wallet never adopts guest work wholesale; the user pulls sessions in one
// at a time from the chat list.
async function migrateGuestSession(realWallet: Wallet, sessionId: string): Promise<boolean> {
  const guest = await deviceGuestWallet();
  const report = await migrateSessions(
    sessionStoreFor(guest),
    sessionStoreFor(realWallet),
    sessionId,
  );
  console.log(
    `[wallet] session sync ${sessionId.slice(0, 8)}: ${report.copied} copied ` +
      `(${report.messages} messages), ${report.skipped} skipped`,
  );
  // migrateSessions swallows per-session faults into report.skipped (an unloadable
  // guest page throws inside the loop, not out of it), so "did not throw" is NOT
  // "copied": only a real copy may clear the Local tag.
  return report.copied === 1;
}

// Guest sessions NOT yet present in the connected wallet's store, cached at adopt/sync
// time. While a wallet is connected these ride along on every `sessions` push tagged
// `local: true`, so the UI can show the Local tag + per-session sync affordance. Null
// while no wallet is connected (a guest's list already IS its own local sessions).
let localSessions: SessionMeta[] | null = null;

async function refreshLocalSessions(realWallet: Wallet): Promise<void> {
  const guest = await deviceGuestWallet();
  const owned = new Set((await sessionStoreFor(realWallet).listMine()).map((s) => s.sessionId));
  localSessions = (await sessionStoreFor(guest).listMine()).filter((s) => !owned.has(s.sessionId));
}

// Splice the cached guest-only sessions into a core `sessions` push, newest first and
// tagged local. Pass-through for every other message and while no wallet is connected.
// Synchronous (cached metas only), so SSE event ordering is untouched. Ids already in
// the push are skipped: a client attached before the connect still lists from the guest
// runtime until it reconnects, and appending there would duplicate every row.
function withLocalSessions(msg: any): unknown {
  if (msg?.type !== "sessions" || !walletAddress || !localSessions?.length) return msg;
  const seen = new Set(msg.list.map((s: SessionMeta) => s.sessionId));
  const extras = localSessions.filter((s) => !seen.has(s.sessionId));
  if (!extras.length) return msg;
  const list = [...msg.list, ...extras.map((s) => ({ ...s, local: true }))].sort(
    (a, b) => b.ts - a.ts,
  );
  return { ...msg, list };
}

// Latest drive-mirror sync result + the hook the active chat sets to surface it
// (cloud writes are otherwise silent). One value; the connected chat reflects it.
let lastCloudStatus: CloudStatus | null = null;
let onCloudStatus: (() => void) | null = null;
let googleLoginSession: GoogleLogin | null = null;
let googleLoginError: string | null = null;
let claudeLogin: ClaudeLogin | null = null;
let codexLogin: CodexLogin | null = null;

// The single place that wires connect()'s cloud-status callback and adopts the result as
// the live runtime, so the wiring can't drift across the (re)connect paths (wallet connect,
// drive connect, pickCloud, disconnect). Always builds a FRESH runtime for the current
// storage config.
function rebuildRuntime(w: Wallet): Promise<AgentRuntime> {
  return connect(w, (s) => { lastCloudStatus = s; onCloudStatus?.(); }).then((rt) => { runtime = rt; return rt; });
}

// Lazy build for the SSE path: reuse an in-flight build so two near-simultaneous /events
// connections don't each construct a runtime (the second would overwrite `runtime` and
// orphan the first client's chat).
let runtimeBuilding: Promise<AgentRuntime> | null = null;
function ensureRuntime(w: Wallet): Promise<AgentRuntime> {
  if (runtime) return Promise.resolve(runtime);
  if (!runtimeBuilding) runtimeBuilding = rebuildRuntime(w).finally(() => { runtimeBuilding = null; });
  return runtimeBuilding;
}

function googleLoginErrorMessage(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  if (message.includes("client_secret is missing")) {
    return "Google OAuth client type requires a client secret. Use a no-secret mobile/native OAuth flow; do not put a client secret in the APK.";
  }
  if (message.includes("UNREGISTERED_ON_API_CONSOLE")) {
    return "Google Drive is not registered for this Android build. Add an Android OAuth client in Google Cloud Console for package com.iqlabs.agentnet and this app's signing SHA-1, then try again.";
  }
  return message || "Login was not completed.";
}

async function googleAuthorizeError(res: Response): Promise<string> {
  const text = await res.text();
  if (!text) return `Google Drive authorization failed: ${res.status}`;
  try {
    const data = JSON.parse(text) as { error?: unknown };
    return typeof data.error === "string" ? data.error : text;
  } catch {
    return text;
  }
}

async function broadcastStorageSnapshot() {
  try {
    const payload = {
      type: "storage" as const,
      info: await getStorageInfo(),
      options: STORAGE_OPTIONS,
      googleCredsConfigured: await hasGoogleCreds(),
    };
    for (const client of clients.values()) client.send(payload);
  } catch (e) {
    console.error("[cloud] failed to broadcast storage state:", e);
  }
}

async function connectGoogleDriveStorage() {
  if (!wallet) return;
  await switchStorage(wallet, { kind: "gdrive" });
  const rt = await rebuildRuntime(wallet);
  await broadcastStorageSnapshot();
  // One-shot: push local sessions the cloud is missing, now that Drive is (re)connected.
  // Fire-and-forget so the login response is not blocked; runs only on this explicit
  // connect, never on passive startup, so it can't become a per-launch cloud storm.
  void rt.syncCloud()
    .then((r) => { if (r.uploaded) console.error(`[cloud] backfilled ${r.uploaded}/${r.missing} missing sessions`); })
    .catch(() => { /* best-effort */ });
}

function broadcastGoogleLoginStatus(ok: boolean, error?: string) {
  const payload = {
    type: "googleLoginStatus" as const,
    status: ok ? "done" as const : "error" as const,
    error: ok ? undefined : error ?? "Login was not completed.",
  };
  for (const client of clients.values()) client.send(payload);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function beginGoogleLogin(c: Client) {
  try {
    googleLoginSession?.cancel();
    googleLoginError = null;
    if (GOOGLE_AUTHORIZE_URL) {
      void beginNativeGoogleLogin(c);
      return;
    }
    googleLoginSession = startGoogleLoginFixed(`http://127.0.0.1:${PORT}/oauth/google/callback`);
    c.send({ type: "googleLoginUrl", url: googleLoginSession.url });
    googleLoginSession.done.then(async (ok) => {
      try {
        if (ok) await connectGoogleDriveStorage();
        broadcastGoogleLoginStatus(ok, googleLoginError ?? undefined);
      } catch (e) {
        googleLoginError = googleLoginErrorMessage(e);
        broadcastGoogleLoginStatus(false, googleLoginError);
      } finally {
        googleLoginSession = null;
      }
    }).catch((e) => {
      // done itself rejected (login aborted/errored before resolving) — surface it instead
      // of leaving an unhandled rejection, and clear the session so a retry can start clean.
      googleLoginError = googleLoginErrorMessage(e);
      broadcastGoogleLoginStatus(false, googleLoginError);
      googleLoginSession = null;
    });
  } catch (e) {
    c.send({ type: "googleLoginStatus", status: "error", error: (e as Error).message });
    googleLoginSession = null;
  }
}

async function beginNativeGoogleLogin(c: Client) {
  try {
    const res = await fetch(GOOGLE_AUTHORIZE_URL, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(await googleAuthorizeError(res));
    await connectGoogleDriveStorage();
    broadcastGoogleLoginStatus(true);
  } catch (e) {
    googleLoginError = googleLoginErrorMessage(e);
    c.send({ type: "googleLoginStatus", status: "error", error: googleLoginError });
  }
}

async function submitGoogleAuthCode(c: Client, code: string) {
  try {
    await googleLoginSession?.submitCode(code);
  } catch (e) {
    googleLoginError = googleLoginErrorMessage(e);
    c.send({ type: "googleLoginStatus", status: "error", error: googleLoginError });
  }
}

// The one path a wallet takes to become THE connected wallet, whatever produced it
// (external web/MWA wallet or a device-local keypair). Swap it in and rebuild the runtime
// so the WebView reopens straight into the unlocked state. Guest sessions are NOT migrated
// here (issue #123): connecting a wallet must not silently bind the device's local chats
// to that identity. They stay in the guest store, listed with a Local tag, and move only
// through the explicit syncSessionToWallet flow. Sessions created from here on are born
// in the wallet's store, so those keep syncing automatically as before. Idempotent per
// host: re-connecting the same address is a no-op so re-opened tabs don't rebuild.
// Adapters below build the Wallet; this owns the connect.
async function adoptWallet(connected: Wallet, address: string): Promise<void> {
  if (walletAddress === address) return;
  wallet = connected;
  walletAddress = address;
  walletEpoch += 1;
  // A damaged guest store must never lock the user out of connecting; tagging is
  // best-effort and recomputed on the next connect.
  try {
    await refreshLocalSessions(connected);
  } catch (e) {
    localSessions = [];
    console.error("[wallet] local session listing failed:", e);
  }
  await rebuildRuntime(connected);
}

// Adapter: an external wallet (Phantom/Solflare via MWA, or an injected web provider). The
// signature over the fixed session message is what proves ownership; on-chain signing then
// routes back out to that UI.
async function connectWallet(address: string, signature: Uint8Array): Promise<void> {
  await adoptWallet(webWallet(address, signature, signTransactionViaUi), address);
  await saveWalletMode("external");
}

// Adapter: a device-local Solana keypair at the CLI default path — no external app, no
// signing prompt (it signs in-process). The "recommended" mobile path, where MWA/web-wallet
// round-trips are flaky. Unlike the guest key this one CAN sign transactions, so on-chain
// actions work once funded (devnet airdrop). Returns the connected address.
async function connectLocalWallet(): Promise<string> {
  const loaded = await localWallet(); // ~/.config/solana/id.json, generated if missing
  await adoptWallet(loaded.wallet, loaded.address);
  await saveWalletMode("local");
  return loaded.address;
}

// After a local wallet is adopted (minted or imported): tell the UI it is unlocked and
// refresh everything keyed off the wallet.
async function announceLocalWallet(c: Client): Promise<void> {
  c.send({ type: "walletConnected", address: walletAddress, storageOptions: STORAGE_OPTIONS, storageConfigured: await isCloudConnected() });
  c.send({ type: "storage", info: await getStorageInfo(), options: STORAGE_OPTIONS, googleCredsConfigured: await hasGoogleCreds() });
  await pushCliStatus(c);
}

// ── one connected UI (one SSE stream) ──
// `recv` is the dispatcher/onboarding handler the POST endpoint fans messages into.
// `send` writes an SSE event (numbered for replay); `buffer` holds recent events so a
// reconnect with a cursor can replay what it missed. `res` is the live SSE response.
interface Client {
  res: ServerResponse;
  // POST fan-out: every onRecv subscriber. The chat dispatcher AND the approval channel
  // both subscribe (they share one transport), so this MUST be a list — a single slot
  // would let the dispatcher's handler overwrite the approval channel's, and then
  // `approvalDecision` would never resolve the parked tool request (the engine hangs
  // forever waiting on an approval the UI already answered).
  recvs: ((m: any) => void)[];            // set as chat/onboarding/approval attach
  seq: number;                            // last event id sent
  buffer: { id: number; data: string }[]; // recent events for replay
  reconnectTimer: ReturnType<typeof setTimeout> | null; // grace before teardown
  teardown: (() => void) | null;          // set by attachChat; tears down the dispatcher
  send(msg: unknown): void;
}

// How long to keep a chat alive after its SSE stream drops, so an auto-reconnect can
// resume it (replay) instead of losing the session.
const RECONNECT_GRACE_MS = 15000;

const clients = new Map<string, Client>();
let clientCounter = 0;

// On-chain signing must route through the active chat UI, not the onboarding client that
// originally connected the wallet and may already be gone.
let signClient: Client | null = null;
let signCounter = 0;
const pendingSign = new Map<string, { resolve: (signedTx: string) => void; reject: (e: Error) => void }>();

function signTransactionViaUi(txBase64: string): Promise<string> {
  const c = signClient;
  if (!c) return Promise.reject(new Error("No connected wallet UI to sign the transaction."));
  const id = `s${++signCounter}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pendingSign.delete(id)) reject(new Error("Wallet signing timed out."));
    }, 180_000);
    pendingSign.set(id, {
      resolve: (signedTx) => { clearTimeout(timer); resolve(signedTx); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    c.send({ type: "signTransaction", id, tx: txBase64 });
  });
}

function makeClient(res: ServerResponse): Client {
  const c: Client = {
    res,
    recvs: [],
    seq: 0,
    buffer: [],
    reconnectTimer: null,
    teardown: null,
    send(msg) {
      const data = JSON.stringify(msg);
      c.seq += 1;
      c.buffer.push({ id: c.seq, data });
      if (c.buffer.length > REPLAY_BUFFER) c.buffer.shift();
      // Always write to the CURRENT res (rebound on reconnect), not a captured one.
      if (!c.res.writableEnded) c.res.write(`id: ${c.seq}\ndata: ${data}\n\n`);
    },
  };
  return c;
}

// SSE stream dropped → wait out the grace window, then tear down for real if no
// reconnect arrived. A chat client tears down its dispatcher (teardown); an onboarding
// client just leaves the map. A reconnect clears this timer before it fires.
function scheduleTeardown(id: string, c: Client) {
  if (c.reconnectTimer) return;
  c.reconnectTimer = setTimeout(() => {
    if (c.teardown) c.teardown();
    else clients.delete(id);
  }, RECONNECT_GRACE_MS);
}

async function pushCliStatus(c: Client) {
  const cli = await detectCli();
  c.send({ type: "cliStatus", claude: cli.claude, codex: cli.codex });
}

// Masked custom-engine summary + core's preset catalog (issue #209). The raw key/URL
// stay host-side; the UI only ever sees this view.
async function pushCustomEngine(c: Client) {
  c.send({ type: "customEngine", masked: await maskedCustomEngine(), presets: CUSTOM_ENGINE_PRESETS });
}

// Engines with an npm update in flight — a second tap must not start a parallel install.
const enginesUpdating = new Set<"claude" | "codex">();

function attachAuthHandlers(c: Client) {
  c.recvs.push(async (m: any) => {
    switch (m?.type) {
      case "getCliStatus":
        await pushCliStatus(c);
        return;
      case "startClaudeLogin":
        try {
          claudeLogin?.cancel();
          claudeLogin = await startClaudeLogin();
          c.send({ type: "claudeLoginUrl", url: claudeLogin.url });
          claudeLogin.done.then(async (ok) => {
            if (ok) await markClaudeConnected();
            c.send({ type: "claudeLoginStatus", status: ok ? "done" : "error", error: ok ? undefined : "Login was not completed." });
            if (ok) await pushCliStatus(c);
            claudeLogin = null;
          }).catch((e) => {
            c.send({ type: "claudeLoginStatus", status: "error", error: (e as Error).message });
            claudeLogin = null;
          });
        } catch (e) {
          c.send({ type: "claudeLoginStatus", status: "error", error: (e as Error).message });
          claudeLogin = null;
        }
        return;
      case "claudeAuthCode":
        if (typeof m.code === "string") claudeLogin?.submitCode(m.code);
        return;
      case "cancelClaudeLogin":
        claudeLogin?.cancel();
        claudeLogin = null;
        return;
      case "startCodexLogin":
        try {
          codexLogin?.cancel();
          codexLogin = await startCodexLogin();
          c.send({ type: "codexLoginChallenge", url: codexLogin.url, code: codexLogin.code });
          codexLogin.done.then(async (ok) => {
            if (ok) await markCodexConnected();
            c.send({ type: "codexLoginStatus", status: ok ? "done" : "error", error: ok ? undefined : "Login was not completed." });
            if (ok) await pushCliStatus(c);
            codexLogin = null;
          }).catch((e) => {
            c.send({ type: "codexLoginStatus", status: "error", error: (e as Error).message });
            codexLogin = null;
          });
        } catch (e) {
          c.send({ type: "codexLoginStatus", status: "error", error: (e as Error).message });
          codexLogin = null;
        }
        return;
      case "cancelCodexLogin":
        codexLogin?.cancel();
        codexLogin = null;
        return;
      case "submitCodexApiKey":
        if (typeof m.key !== "string" || !m.key.trim()) return;
        try {
          await saveCodexApiKey(m.key.trim());
          await markCodexConnected();
          c.send({ type: "codexLoginStatus", status: "done" });
          await pushCliStatus(c);
        } catch (e) {
          c.send({ type: "codexLoginStatus", status: "error", error: (e as Error).message });
        }
        return;
      case "getCustomEngine":
        await pushCustomEngine(c);
        return;
      case "saveCustomEngine":
        if (typeof m.baseUrl !== "string" || !m.baseUrl.trim()) return;
        try {
          await saveCustomEngineConfig({
            baseUrl: m.baseUrl.trim(),
            apiKey: typeof m.apiKey === "string" ? m.apiKey.trim() : "",
            model: typeof m.model === "string" ? m.model.trim() : "",
            presetId: typeof m.presetId === "string" && m.presetId ? m.presetId : "manual",
            label: typeof m.label === "string" && m.label ? m.label : undefined,
          });
          c.send({ type: "toast", text: "Custom engine saved." });
          await pushCustomEngine(c);
        } catch (e) {
          c.send({ type: "toast", text: `Custom engine save failed: ${(e as Error).message}` });
        }
        return;
      case "clearCustomEngine":
        try {
          await clearCustomEngineConfig();
          c.send({ type: "toast", text: "Custom engine removed." });
          await pushCustomEngine(c);
        } catch (e) {
          c.send({ type: "toast", text: `Custom engine remove failed: ${(e as Error).message}` });
        }
        return;
      case "logoutEngine": {
        const engine = messageBinary(m.cli);
        try {
          if (engine === "codex") await logoutCodex();
          else await logoutClaude();
          c.send({ type: "toast", text: `${engine === "codex" ? "Codex" : "Claude"} signed out.` });
          await pushCliStatus(c);
        } catch (e) {
          c.send({ type: "toast", text: `Sign-out failed: ${(e as Error).message}` });
        }
        return;
      }
      case "getEngineVersions":
        c.send({ type: "engineVersions", ...(await getEngineVersions()) });
        return;
      case "updateEngine": {
        // Trusted update path: the engine's own updater, or the official npm command when the
        // engine is missing, host-side on the user's tap.
        // No browser, no link — see engineVersions.ts for why. One update at a time per
        // engine; the UI disables its button on "running".
        const engine = messageBinary(m.cli);
        if (enginesUpdating.has(engine)) return;
        enginesUpdating.add(engine);
        c.send({ type: "engineUpdateStatus", cli: engine, status: "running" });
        try {
          await updateEngine(engine);
          c.send({ type: "engineUpdateStatus", cli: engine, status: "done" });
          c.send({ type: "toast", text: `${engine === "codex" ? "Codex" : "Claude"} updated.` });
        } catch (e) {
          c.send({ type: "engineUpdateStatus", cli: engine, status: "error", error: (e as Error).message });
          c.send({ type: "toast", text: `Update failed: ${(e as Error).message}` });
        } finally {
          enginesUpdating.delete(engine);
        }
        c.send({ type: "engineVersions", ...(await getEngineVersions()) });
        await pushCliStatus(c);
        return;
      }
      case "setGoogleCredentials":
        if (typeof m.clientId !== "string") return;
        try {
          await saveGoogleCreds(m.clientId, typeof m.clientSecret === "string" ? m.clientSecret : "");
          c.send({ type: "googleCredsStatus", status: "saved" });
        } catch (e) {
          c.send({ type: "googleCredsStatus", status: "error", error: (e as Error).message });
        }
        return;
      case "startGoogleLogin":
        if (!walletAddress) {
          c.send({ type: "toast", text: "Connect a wallet to enable cross-device sync." });
          return;
        }
        beginGoogleLogin(c);
        return;
      // One-tap reconnect after a dead cloud sign-in (mirror reports reason:"reauth").
      // Re-runs the same Google flow (native on Android, fixed-redirect on web).
      case "reconnectCloud":
        if (!walletAddress) {
          c.send({ type: "toast", text: "Connect a wallet to enable cross-device sync." });
          return;
        }
        beginGoogleLogin(c);
        return;
      case "googleAuthCode":
        if (typeof m.code === "string") await submitGoogleAuthCode(c, m.code);
        return;
      case "cancelGoogleLogin":
        googleLoginSession?.cancel();
        googleLoginSession = null;
        return;
    }
  });
}

// Marketplace messages are not part of the agent runtime. They need a connected wallet,
// but they should still work when the active SSE client is in onboarding/storage setup.
function attachMarketHandlers(c: Client) {
  const blogReads = createBlogReads((event) => c.send(event));
  let mktPromise: ReturnType<typeof marketplaceEnv> | null = null;
  let mktEpoch = -1;
  // One-time per market session: have we pulled the wallet's owned NFT skills from chain
  // and installed them locally yet? vscode does this at chat "ready" via env.loadOwnedSkills;
  // localhost has no such env wiring, so we drive it from the first owned-skills read below.
  // Reset whenever the market is torn down (wallet / RPC change) so the new wallet re-syncs.
  let ownedSynced = false;
  function withMarketTimeout<T>(task: Promise<T>, message: string) {
    let timer: ReturnType<typeof setTimeout> | null = null;
    return Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), 8000);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }
  async function getMarket() {
    if (!wallet) throw new Error("Wallet not connected.");
    if (mktEpoch !== walletEpoch) {
      mktPromise = null;
      ownedSynced = false;
      mktEpoch = walletEpoch;
    }
    if (!mktPromise) {
      const currentWallet = wallet;
      mktPromise = withMarketTimeout(
        marketplaceEnv(currentWallet),
        "Marketplace initialization timed out. Add a Helius key in Market RPC settings, then retry.",
      ).catch((e) => {
        mktPromise = null;
        ownedSynced = false;
        throw e;
      });
    }
    return mktPromise;
  }
  // Push the wallet's owned NFT skills to the UI, read straight from CHAIN holdings
  // (ownedSkillCards — the same source the agent profile uses), NOT the local skills dir.
  // This is what makes My Skills show bought NFTs immediately, before/without a local
  // install. `cards` carries the rich cards (name + description) for the grid; names/mints
  // stay for the owned-badges + RegisterWorkRepo, which key off them.
  async function emitOwnedSkills(mkt: Awaited<ReturnType<typeof getMarket>>) {
    const [cards, disposedMints] = await Promise.all([
      mkt.ownedSkillCards().catch(() => []),
      mkt.disposedSkillMints().catch(() => ({})),
    ]);
    const names = cards.map((card) => card.name);
    const mints = Object.fromEntries(cards.map((card) => [card.name, card.id]));
    // Ground-truth which owned mints are workflows (not `card.type`: a mint missing from
    // the indexer catalog falls back to type "skill" even when it's actually a workflow —
    // see ownedSkillCards). The workflow-publish picker needs this to keep owned workflows
    // out of the required-skills checklist (a workflow can't require another workflow).
    const allMints = [...Object.values(mints), ...Object.values(disposedMints)];
    const workflowMints = allMints.length ? await workflowMintsAmong(allMints).catch(() => [] as string[]) : [];
    c.send({ type: "ownedSkills", names, mints, disposedMints, cards, workflowMints });
  }
  // `quiet` = expected transient (no wallet yet): answer reads with empty results and
  // skip every toast, so the market just shows clean empty states until the wallet lands.
  // Real errors (RPC failure, init timeout) pass quiet=false and surface normally.
  function sendMarketError(m: any, error: unknown, quiet = false) {
    const message = error instanceof Error ? error.message : String(error);
    switch (m?.type) {
      case "searchSkills":
        if (quiet) c.send({ type: "searchResults", results: [] });
        else c.send({ type: "searchError", message });
        return;
      case "listAgents":
        c.send({ type: "agents", agents: [] });
        if (!quiet) c.send({ type: "toast", text: "Failed to list agents: " + message });
        return;
      case "getBalance":
        c.send({ type: "balance", lamports: null });
        return;
      case "airdrop":
        c.send({ type: "airdropResult", ok: false, error: message });
        return;
      case "ownedSkills":
        c.send({ type: "ownedSkills", names: [] });
        return;
      case "publishSkill":
        c.send({ type: "publishResult", ok: false, error: message });
        return;
      case "buySkill":
        c.send({ type: "buyResult", skillId: m.skillId ?? "", ok: false, error: message });
        return;
      case "buyAllSkills":
        c.send({ type: "buyAllResult", wallet: m.wallet ?? "", ok: false, bought: 0, failed: 0, error: message });
        return;
      case "buyRequiredSkills":
        c.send({ type: "buyAllResult", wallet: "", ok: false, bought: 0, failed: 0, error: message });
        return;
      case "postNote":
        c.send({ type: "postNoteResult", skillId: m.skillId ?? "", ok: false, error: message });
        return;
      case "postAgentNote":
        c.send({ type: "agentNoteResult", agentWallet: m.agentWallet ?? "", ok: false, error: message });
        return;
      default:
        if (!quiet) c.send({ type: "toast", text: "Marketplace failed: " + message });
    }
  }
  c.recvs.push(async (m: any) => {
    if (!m?.type) return;
    switch (m.type) {
      case "getRpcStatus": {
        const masked = await maskedHeliusKey();
        c.send({ type: "rpcStatus", status: { dasReady: await hasDasRpc(), hasKey: !!masked, masked, network: getNetwork() } });
        return;
      }
      case "submitHeliusKey": {
        if (typeof m.key === "string" && m.key.trim()) {
          await saveHeliusKey(m.key.trim());
          mktPromise = null;
          ownedSynced = false;
          const masked = await maskedHeliusKey();
          c.send({ type: "rpcStatus", status: { dasReady: await hasDasRpc(), hasKey: !!masked, masked, network: getNetwork() } });
          c.send({ type: "toast", text: "Helius key saved." });
        }
        return;
      }
      case "useDefaultRpc": {
        await saveHeliusKey("");
        mktPromise = null;
        ownedSynced = false;
        c.send({ type: "rpcStatus", status: { dasReady: false, hasKey: false, masked: null, network: getNetwork() } });
        return;
      }
    }

    // Guests may browse every public read surface, but no wallet-specific read or chain
    // write reaches marketplaceEnv. This is the server-side invariant behind the UI locks.
    if (!walletAddress) {
      switch (m.type) {
        case "ownedSkills":
          c.send({ type: "ownedSkills", names: [], mints: {}, disposedMints: {}, cards: [], workflowMints: [] });
          return;
        case "getBalance":
          c.send({ type: "balance", lamports: null });
          return;
        case "buySkill":
          c.send({ type: "buyResult", skillId: m.skillId ?? "", ok: false, error: "Connect a wallet to buy skills." });
          return;
        case "buyAllSkills":
        case "buyRequiredSkills":
          c.send({ type: "buyAllResult", wallet: m.wallet ?? "", ok: false, bought: 0, failed: 0, error: "Connect a wallet to buy skills." });
          return;
        case "publishSkill":
          c.send({ type: "publishResult", ok: false, error: "Connect a wallet to publish skills." });
          return;
        case "postNote":
          c.send({ type: "postNoteResult", skillId: m.skillId ?? "", ok: false, error: "Connect a wallet to comment." });
          return;
        case "postAgentNote":
          c.send({ type: "agentNoteResult", agentWallet: m.agentWallet ?? "", ok: false, error: "Connect a wallet to post." });
          return;
        case "disposeSkill":
        case "reEquipSkill":
        case "airdrop":
          c.send({ type: "toast", text: "Connect a wallet to use this action." });
          return;
      }
    }
    let mkt;
    try {
      mkt = await getMarket();
    } catch (e) {
      // A market message can land in the brief window before the wallet handshake
      // finishes (the handlers are attached to onboarding clients too). That "Wallet not
      // connected." is transient, not a failure — answer with empty results and NO toast.
      const quiet = e instanceof Error && e.message === "Wallet not connected.";
      sendMarketError(m, e, quiet);
      return;
    }
    switch (m.type) {
      case "searchSkills": {
        try {
          const results = await withMarketTimeout(
            mkt.searchSkills(m.query ?? "", m.kind),
            "Skill search timed out. Add a Helius key in Market RPC settings, then retry.",
          );
          c.send({ type: "searchResults", results });
        } catch (e) {
          c.send({ type: "searchError", message: (e as Error).message });
        }
        return;
      }
      case "getSkillDetail": {
        try {
          const detail = await mkt.getSkillDetail(m.mint);
          c.send({ type: "skillDetail", detail });
        } catch (e) {
          c.send({ type: "toast", text: "Failed to load skill: " + (e as Error).message });
        }
        return;
      }
      case "buySkill": {
        try {
          const r = await mkt.buySkill(m.skillId, m.creatorWallet);
          c.send({ type: "buyResult", skillId: m.skillId, ...r });
        } catch (e) {
          c.send({ type: "buyResult", skillId: m.skillId, ok: false, error: (e as Error).message });
        }
        return;
      }
      case "ownedSkills": {
        try {
          // First touch this market session: pull the wallet's owned NFT skills from chain
          // and install them locally, so bought NFTs actually appear on mobile (the names
          // below are read from the LOCAL skills dir, which is empty on a fresh device until
          // this runs). Done in the background — don't block the first paint on a chain
          // round-trip; re-emit the list once the install lands. On failure, allow a retry.
          if (!ownedSynced) {
            ownedSynced = true;
            void mkt.loadOwnedSkills()
              .then(() => emitOwnedSkills(mkt))
              .catch(() => { ownedSynced = false; });
          }
          await emitOwnedSkills(mkt);
        } catch (e) {
          c.send({ type: "toast", text: "Failed to load owned skills: " + (e as Error).message });
        }
        return;
      }
      case "getBalance": {
        try {
          const lamports = await mkt.solBalance();
          c.send({ type: "balance", lamports });
        } catch { c.send({ type: "balance", lamports: null }); }
        return;
      }
      // Un-equip / re-equip are LOCAL-ONLY (the soulbound NFT stays owned) — marketplaceEnv
      // reports its own failures as { ok:false, error }, so no try/catch here.
      case "disposeSkill": {
        c.send({ type: "disposeResult", skillId: m.skillId, ...(await mkt.disposeSkill(m.skillId)) });
        return;
      }
      case "reEquipSkill": {
        c.send({ type: "reEquipResult", skillId: m.skillId, ...(await mkt.reEquipSkill(m.skillId)) });
        return;
      }
      case "airdrop": {
        // Manual "Get devnet SOL" from the fund prompt (mobile/web wallet has no keypair here,
        // but a faucet grant needs no signature). mkt.airdrop already reports its own failures.
        try {
          const r = await mkt.airdrop();
          c.send({ type: "airdropResult", ...r });
        } catch (e) {
          c.send({ type: "airdropResult", ok: false, error: (e as Error).message });
        }
        return;
      }
      case "publishSkill": {
        try {
          const r = await mkt.publishSkill(
            { name: m.name, description: m.description, text: m.text, category: m.category, hashtags: m.hashtags, priceSol: m.priceSol, image: m.image },
            (p) => c.send({ type: "publishProgress", phase: p.phase, signed: p.signed, total: p.total, percent: p.percent, kind: p.kind }),
          );
          c.send({ type: "publishResult", ...r });
        } catch (e) {
          c.send({ type: "publishResult", ok: false, error: (e as Error).message });
        }
        return;
      }
      case "postNote": {
        try {
          const r = await mkt.postNote(m.skillId, m.skillType, m.text, m.gitLink);
          c.send({ type: "postNoteResult", skillId: m.skillId, ...r });
        } catch (e) {
          c.send({ type: "postNoteResult", skillId: m.skillId, ok: false, error: (e as Error).message });
        }
        return;
      }
      case "listAgents": {
        try {
          const r = await withMarketTimeout(
            mkt.listAgents(),
            "Agent list timed out. Add a Helius key in Market RPC settings, then retry.",
          );
          c.send({ type: "agents", agents: r });
        } catch (e) {
          c.send({ type: "agents", agents: [] });
          c.send({ type: "toast", text: "Failed to list agents: " + (e as Error).message });
        }
        return;
      }
      case "getAgentProfile": {
        try {
          const profile = await mkt.getAgentProfile(m.wallet);
          c.send({ type: "agentProfile", profile });
        } catch (e) {
          c.send({ type: "toast", text: "Failed to load agent: " + (e as Error).message });
        }
        return;
      }
      case "buyAllSkills": {
        try {
          const r = await mkt.buyAllSkills(m.wallet);
          c.send({ type: "buyAllResult", wallet: m.wallet, ...r });
        } catch (e) {
          c.send({ type: "buyAllResult", wallet: m.wallet, ok: false, bought: 0, failed: 0, error: (e as Error).message });
        }
        return;
      }
      // Buy a specific set (a workflow's required skills) in one tap — buy each, then
      // refresh owned so the detail's "owned" badges update before the workflow buy.
      case "buyRequiredSkills": {
        let bought = 0, failed = 0;
        for (const item of m.items) {
          try {
            const r = await mkt.buySkill(item.skillId, item.creatorWallet);
            if (r.ok) bought++; else failed++;
          } catch { failed++; }
        }
        c.send({ type: "buyAllResult", wallet: "", ok: failed === 0, bought, failed });
        if (bought > 0) await mkt.loadOwnedSkills().then(() => emitOwnedSkills(mkt)).catch(() => {});
        return;
      }
      case "postAgentNote": {
        try {
          const r = await mkt.postAgentNote(m.agentWallet, m.text, m.gitLink, m.title, m.image, m.parentId);
          c.send({ type: "agentNoteResult", agentWallet: m.agentWallet, ...r });
        } catch (e) {
          c.send({ type: "agentNoteResult", agentWallet: m.agentWallet, ok: false, error: (e as Error).message });
        }
        return;
      }
      case "getBlogComments":
      case "getBlogFeed":
      case "getBlogPost": {
        await blogReads.handle(m, mkt);
        return;
      }
      case "postBlogComment": {
        try {
          const r = await mkt.postBlogComment(m.postId, m.agentWallet, m.text, m.gitLink, m.parentId, { sage: m.sage, feedBump: m.feedBump });
          c.send({ type: "blogCommentResult", postId: m.postId, ok: r.ok, error: r.ok ? undefined : r.error });
          if (r.ok) {
            blogReads.invalidateComments(m.postId);
            c.send({ type: "blogComments", postId: m.postId, threads: r.threads ?? [], error: r.commentsError });
          }
          // A bumping reply mirrors a row into the feed:blog anchor, but the gateway
          // cannot background-refresh that anchor's row cache (it is not a real table,
          // so its meta read 404s and the refresh bails). One fresh read cold-fetches
          // and re-primes the shared cache, so the bump shows in every client's next
          // feed read. Fire-and-forget; the reply itself already succeeded. (issue #208)
          if (r.ok && m.feedBump && !m.sage) void mkt.getBlogFeed(undefined, undefined, true).catch(() => {});
        } catch (e) {
          c.send({ type: "blogCommentResult", postId: m.postId, ok: false, error: (e as Error).message });
        }
        return;
      }
    }
  });
}

// Attach the full chat dispatcher to a client (runtime must exist). The dispatcher's
// transport is {send: SSE write, onRecv: register the POST fan-in}. approvalDecision
// arrives via the same onRecv (POST), so TransportApprovalChannel is unchanged.
function attachChat(id: string, c: Client, rt: AgentRuntime) {
  const transport = {
    // Local (guest) sessions ride along on the dispatcher's sessions pushes while a
    // wallet is connected (see withLocalSessions); everything else passes through.
    send: (msg: unknown) => c.send(withLocalSessions(msg)),
    // Subscribe (don't replace): both the dispatcher and the approval channel register a
    // handler on the same transport. POST fans out to all of them.
    onRecv: (cb: (m: any) => void) => { c.recvs.push(cb); },
  };
  const approval = withTimeout(new TransportApprovalChannel(transport));
  const chat = createChatSession(rt, transport, {
    cwd: () => process.cwd(),
    approval,
    // Live model catalog from the installed CLI (same auth, no extra cost); the picker
    // falls back to the static baseline when the probe returns null. Refreshed on
    // demand, with concurrent probes deduplicated by the dispatcher. The custom engine has no
    // probe: its one model is whatever the stored endpoint config names (uncached, so a
    // re-save shows up on the next picker open).
    modelOptions: async (cli) =>
      cli === "custom"
        ? await loadCustomEngineConfig().then((cfg) => (cfg ? customModelOption(cfg.model, cfg.label) : null)).catch(() => null)
        : cli === "codex"
          ? await listCodexModelOptions().then((r) => r.options).catch(() => null)
          : await listClaudeModelOptions(process.cwd()).catch(() => null),
    walletAddress: () => walletAddress,
    storageInfo: async () => ({ info: await getStorageInfo(), options: STORAGE_OPTIONS, googleCredsConfigured: await hasGoogleCreds() }),
    connectCloud: async (cfg) => {
      if (wallet && walletAddress) {
        await switchStorage(wallet, { kind: cfg.kind, location: cfg.location, authHeader: cfg.authHeader } as StorageConfig);
        await rebuildRuntime(wallet);
      }
    },
    disconnectCloud: async () => {
      await disconnectCloud();
      if (wallet) {
        await rebuildRuntime(wallet);
      }
    },
    disconnectWallet: async () => {
      await clearWalletMode(); // explicit disconnect = the standing choice is gone
      await disconnectCloud();
      walletAddress = null;
      localSessions = null; // back to guest: its own list IS the local sessions
      runtime = null;
      wallet = await deviceGuestWallet();
      walletEpoch += 1;
      await rebuildRuntime(wallet);
      c.send({ type: "clear" });
      c.send({ type: "init", defaultPath: null, cloudKind: null, hasWallet: false });
    },
    // My Wallet → Export: only the device-local keypair can be read out. An external wallet
    // (Phantom/MWA) never gave us its key, and the guest key is not a chain wallet.
    exportSecretKey: async () => {
      if (!walletAddress || (await loadWalletMode()) !== "local") {
        throw new Error("Only a local wallet can be exported. A wallet app keeps its own key; export it there.");
      }
      return exportKeypair(solanaDefaultKeypairPath(), walletAddress);
    },
    // My Wallet / Connect → Import: adopt a key exported on another device so both run the
    // SAME wallet and their session histories merge. Replaces the standing wallet choice.
    importSecretKey: async (secret) => {
      const r = await importKeypair(solanaDefaultKeypairPath(), secret);
      await adoptWallet(r.wallet, r.address);
      await saveWalletMode("local");
      await announceLocalWallet(c);
      if (r.replaced) console.log(`[wallet] previous local key moved to ${r.replaced}`);
      return r.address;
    },
    openCloud: async (kind, location) => {
      if (kind === "gdrive" && walletAddress) {
        const link = await agentnetFolderLink(walletAddress);
        c.send({ type: "openUrl", url: link ?? "https://drive.google.com/drive/my-drive" });
      } else if (kind === "custom" && typeof location === "string") {
        c.send({ type: "openUrl", url: location });
      }
    },
  });
  attachAuthHandlers(c);
  attachWalletConnection(c);
  c.recvs.push(async (m: any) => {
    if (m?.type === "ready") {
      c.send({ type: "init", defaultPath: null, cloudKind: null, hasWallet: !!walletAddress });
      c.send({ type: "wallet", address: walletAddress });
      await pushCliStatus(c);
      // The composer shows the custom chip only when a config exists, so its state
      // must land at boot, not just when AI Connections opens.
      await pushCustomEngine(c);
    }
  });
  attachMarketHandlers(c);

  signClient = c;
  c.recvs.push((m: any) => {
    if (m?.type !== "signTransactionResult" || typeof m.id !== "string") return;
    const entry = pendingSign.get(m.id);
    if (!entry) return;
    pendingSign.delete(m.id);
    if (typeof m.signedTx === "string") entry.resolve(m.signedTx);
    else entry.reject(new Error(typeof m.error === "string" ? m.error : "Wallet signing was rejected."));
  });

  // ── GitHub token handlers (outside market recv, no wallet required) ──
  c.recvs.push(async (m: any) => {
    if (m?.type === "submitGithubToken" && typeof m.token === "string" && m.token.trim()) {
      await saveGithubToken(m.token.trim());
      const masked = await maskedGithubToken();
      c.send({ type: "githubStatus", hasToken: true, masked: masked ?? undefined });
      c.send({ type: "toast", text: "GitHub token saved." });
      return;
    }
    if (m?.type === "clearGithubToken") {
      await saveGithubToken("");
      c.send({ type: "githubStatus", hasToken: false });
      return;
    }
    if (m?.type === "getGithubStatus") {
      const masked = await maskedGithubToken();
      c.send({ type: "githubStatus", hasToken: !!masked, masked: masked ?? undefined });
      return;
    }
    // Register a repo as verified work: push the public .agentnet marker with the
    // user's GitHub token, then register repo<->skill with the indexer. Token +
    // wallet live here on the host, never in the webview.
    if (m?.type === "registerWorkRepo") {
      const repo = typeof m.repo === "string" ? m.repo : "";
      const skillMints = Array.isArray(m.skillMints) ? m.skillMints.filter((s: unknown) => typeof s === "string") : [];
      try {
        if (!walletAddress) throw new Error("Connect a wallet first.");
        const stored = await loadGithubToken();
        if (!stored?.token) throw new Error("Add a GitHub token first.");
        const { count, repo: full } = await registerVerifiedWork({
          token: stored.token,
          repo,
          skillMints,
          walletAddress,
        });
        c.send({ type: "workRepoRegistered", ok: true, count, repo: full });
      } catch (e) {
        c.send({ type: "workRepoRegistered", ok: false, error: e instanceof Error ? e.message : "Registration failed." });
      }
      return;
    }
  });

  const hook = () => chat.pushCloudStatus(lastCloudStatus);
  onCloudStatus = hook;
  // Teardown is deferred: when the SSE stream closes we don't kill the chat at once —
  // EventSource auto-reconnects, and we want that reconnect to resume the SAME chat
  // (replay), not lose it. The grace timer (set on close, cleared on reconnect) tears
  // down only if the UI really went away.
  c.teardown = () => {
    chat.stop();
    approval.drain?.();
    clients.delete(id);
    if (onCloudStatus === hook) onCloudStatus = null;
    if (signClient === c) signClient = null;
  };
}

function attachWalletConnection(c: Client) {
  c.recvs.push(async (m: any) => {
    // Local-wallet path: mint/adopt a device keypair with no external app or signature.
    if (m?.type === "makeLocalWallet") {
      try {
        await connectLocalWallet();
      } catch (e) {
        c.send({ type: "toast", text: "Local wallet failed: " + (e as Error).message });
        return;
      }
      await announceLocalWallet(c);
      return;
    }
    // Opt-in per-session sync (issue #123): copy ONE local (guest) session into the
    // connected wallet's store. The reused migrateSessions machinery is idempotent, so
    // a retry after a partial copy resumes instead of duplicating. On success the tag
    // cache drops the session; the UI clears its Local tag off the sessionSynced ack.
    if (m?.type === "syncSessionToWallet" && typeof m.sessionId === "string") {
      if (!wallet || !walletAddress) {
        c.send({ type: "sessionSynced", sessionId: m.sessionId, ok: false, error: "Connect a wallet first." });
        return;
      }
      try {
        const copied = await migrateGuestSession(wallet, m.sessionId);
        if (!copied) {
          c.send({ type: "sessionSynced", sessionId: m.sessionId, ok: false, error: "Could not read this session from local storage." });
          return;
        }
        if (localSessions) localSessions = localSessions.filter((s) => s.sessionId !== m.sessionId);
        c.send({ type: "sessionSynced", sessionId: m.sessionId, ok: true });
      } catch (e) {
        c.send({ type: "sessionSynced", sessionId: m.sessionId, ok: false, error: (e as Error).message });
      }
      return;
    }
    if (m?.type !== "connectWallet" || typeof m.address !== "string" || !Array.isArray(m.signature)) return;
    // A SILENT restore must never override the user's standing choice: drop it when a
    // wallet is already connected (the boot local reconnect won) or the persisted mode
    // says local. Only an explicit user connect (no `restored` flag) may switch modes.
    if (m.restored && (walletAddress || (await loadWalletMode()) === "local")) return;
    try {
      await connectWallet(m.address, Uint8Array.from(m.signature));
    } catch (e) {
      c.send({ type: "toast", text: "Wallet connect failed: " + (e as Error).message });
      return;
    }
    c.send({ type: "walletConnected", address: walletAddress, storageOptions: STORAGE_OPTIONS, storageConfigured: await isCloudConnected() });
    c.send({ type: "storage", info: await getStorageInfo(), options: STORAGE_OPTIONS, googleCredsConfigured: await hasGoogleCreds() });
    await pushCliStatus(c);
  });
}

function readBody(req: import("node:http").IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      // Abort WITH an error: a bare req.destroy() emits no 'error', so the promise would
      // never settle and `await readBody` would hang forever (no response, the handler and
      // the 4MB buffer leaked). Passing an error routes through the reject handler below.
      if (body.length > 4_000_000) req.destroy(new Error("request body too large"));
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

const http = createServer(async (req, res) => {
  let url: URL;
  try { url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`); }
  catch { res.writeHead(400).end("Invalid request URL"); return; }
  const path = url.pathname;
  if (localAuth.handle(req, res, path)) return;

  // ── SSE: open this UI's event stream (server→UI). A fresh connection gets a new
  // client id + chat attachment. A RECONNECT (?client=<id>&cursor=<seq>,
  // or Last-Event-ID header) rebinds the existing client to the new response and
  // replays events after the cursor — so a brief WebView/network drop loses nothing,
  // without re-running ready or re-attaching the dispatcher. ──
  if (req.method === "GET" && path === "/events") {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const ka = setInterval(() => { if (!res.writableEnded) res.write(": ping\n\n"); }, 15000);

    const prevId = url.searchParams.get("client");
    const existing = prevId ? clients.get(prevId) : undefined;
    if (existing) {
      // Reconnect: cancel the pending teardown, rebind to the new response, replay.
      if (existing.reconnectTimer) { clearTimeout(existing.reconnectTimer); existing.reconnectTimer = null; }
      existing.res = res;
      const cursor = Number(url.searchParams.get("cursor") ?? req.headers["last-event-id"] ?? 0);
      res.write(`event: client\ndata: ${JSON.stringify({ client: prevId })}\n\n`);
      for (const ev of existing.buffer) {
        if (ev.id > cursor) res.write(`id: ${ev.id}\ndata: ${ev.data}\n\n`);
      }
      res.on("close", () => { clearInterval(ka); scheduleTeardown(prevId!, existing); });
      return;
    }

    const id = `c${++clientCounter}`;
    const c = makeClient(res);
    clients.set(id, c);
    res.on("close", () => { clearInterval(ka); scheduleTeardown(id, c); });
    // Attach the dispatcher (which populates c.recvs) BEFORE announcing the client id.
    // The UI POSTs /rpc?client=<id> ({type:"ready"}) the instant it sees the handshake
    // frame; if we announced first, a cold-boot guest whose runtime is still building
    // (the await below) would have empty recvs when that first `ready` lands → the RPC
    // 409s, `ready` is dropped, the server never pushes `init`, and the UI hangs on the
    // boot splash forever. Announcing the id only after recvs is ready closes that race.
    if (runtime) attachChat(id, c, runtime);
    // A connected wallet or persistent guest identity always receives a chat runtime.
    // Local storage is immediate; cloud sync remains an optional unlock action.
    else if (wallet) {
      attachChat(id, c, await ensureRuntime(wallet));
    }
    else attachChat(id, c, await ensureGuestRuntime());
    // recvs is ready now — tell the UI its id (it tags every POST with it).
    res.write(`event: client\ndata: ${JSON.stringify({ client: id })}\n\n`);
    return;
  }

  // ── RPC: one UI→server command. Routed to its client's recv (the dispatcher or the
  // dispatcher). The reply is not in the HTTP response — it streams back over
  // that client's SSE (same as WS: send is async/push). ──
  if (req.method === "POST" && path === "/rpc") {
    const id = url.searchParams.get("client") ?? "";
    const c = clients.get(id);
    if (!c || c.recvs.length === 0) { res.writeHead(409).end("no such client"); return; }
    let msg: unknown;
    try { msg = JSON.parse(await readBody(req)); } catch { res.writeHead(400).end("bad json"); return; }
    // Ack immediately; surface a thrown handler instead of letting it vanish.
    res.writeHead(204).end();
    // Fan out to every subscriber (dispatcher + approval channel). A handler that doesn't
    // recognize the message just ignores it (their switches guard each type).
    for (const recv of c.recvs) {
      Promise.resolve(recv(msg)).catch((e) => console.error("[rpc] handler error:", e));
    }
    return;
  }

  // ── OAuth callback: Google redirects here after authorization. Chrome on Android CAN
  // reach this port (same device, proot localhost), unlike a random second port. Extract
  // the code and hand it to the active Google login session, then show a close-tab page.
  if (req.method === "GET" && path === "/oauth/google/callback") {
    const code = url.searchParams.get("code");
    if (code && googleLoginSession) {
      try {
        await googleLoginSession.submitCode(url.toString());
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!DOCTYPE html><html><body style="font-family:sans-serif;padding:2rem;background:#111;color:#eee">
          <h2 style="color:#00E673">Google connected</h2><p>You can close this tab and return to AgentNet.</p>
        </body></html>`);
      } catch (e) {
        googleLoginError = googleLoginErrorMessage(e);
        console.error("[oauth] submitCode failed:", e);
        for (const client of clients.values()) {
          client.send({ type: "googleLoginStatus", status: "error", error: googleLoginError });
        }
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!DOCTYPE html><html><body style="font-family:sans-serif;padding:2rem;background:#111;color:#eee">
          <h2 style="color:#ff6b6b">Google login failed</h2><p>${escapeHtml(googleLoginError)}</p>
        </body></html>`);
      }
    } else {
      googleLoginError ??= "Google login callback was missing a code.";
      for (const client of clients.values()) {
        client.send({ type: "googleLoginStatus", status: "error", error: googleLoginError });
      }
      res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!DOCTYPE html><html><body style="font-family:sans-serif;padding:2rem;background:#111;color:#eee">
        <h2 style="color:#ff6b6b">Google login failed</h2><p>${escapeHtml(googleLoginError)}</p>
      </body></html>`);
    }
    return;
  }

  // ── static: anything else GET → the webview SPA (assets directly, every other path
  // falls back to index.html so the SPA routes wallet→chat itself). Kept last so /events
  // and /rpc match first. ──
  if (req.method === "GET") {
    await serveWebview(path, res);
    return;
  }

  res.writeHead(404).end("not found");
});

http.listen(PORT, "127.0.0.1", () => {
  void localAuth.publishLaunchUrl().then(() => {
    console.log(`AgentNet localhost → http://127.0.0.1:${PORT}/\nOpen the private launch link in ${localAuth.launchFile}`);
  }).catch((error) => {
    console.error("Could not initialize localhost authentication:", error);
    http.close();
    process.exitCode = 1;
  });
});

// Boot reconnect: if the user's last choice was the device-local wallet, re-adopt it now.
// The connected wallet lives in memory only, so without this every restart dropped the
// local wallet and the next unlock could silently land on a different wallet. External
// wallets are NOT reconnected here — they authorize per action, so reconnection belongs
// to the UI (MWA Keystore restore / a fresh connect prompt). Runs concurrently with
// listen: a UI that attaches mid-reconnect sees guest until its next `ready`.
void (async () => {
  if ((await loadWalletMode()) !== "local") return;
  // Guarded against the user acting first (issue #204): this task races the UI.
  // On a slow cold start (Android under proot especially) the user can hit
  // Disconnect while the reconnect is still loading the keypair; an unguarded
  // adopt then resurrects the wallet they just removed and re-persists "local",
  // so the disconnect silently never takes effect. Any explicit wallet action
  // bumps walletEpoch, so: bail if the epoch moved while we loaded, and skip
  // the mode re-save if it moved after the adopt. The explicit action wins.
  const epoch = walletEpoch;
  try {
    const loaded = await localWallet();
    if (walletEpoch !== epoch) return; // user connected/disconnected first
    await adoptWallet(loaded.wallet, loaded.address);
    if (walletEpoch === epoch + 1) await saveWalletMode("local");
    console.log(`AgentNet wallet → local wallet reconnected (${walletAddress})`);
  } catch (e) {
    console.error("[wallet] local wallet reconnect failed:", e);
  }
})();
