// The UI state, driven entirely by server→UI events. The dispatcher (packages/core) is
// the source of truth; this reducer just projects its event stream into render state.
// One reducer, one action per ServerMessage type — no multi-harness abstraction (we run
// one agent; codex is a tab, not a second backend).

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  type ReactNode,
} from "react";
import { Transport } from "../transport/client";
import { openExternalUrl } from "../platform/openExternalUrl";
import { DEFAULT_SELECTION_PREFERENCES, readSelectionPreferences, writeSelectionPreferences, type SelectionPreferences } from "./selectionPreferences";
import { isAndroidWallet, signAndroidTransaction, restoreAndroidWallet } from "../onboarding/androidWallet";
import { providerSignBase64 } from "@iqlabs-official/agent-sdk/account/webWallet";
import type {
  AgentProfile,
  ApprovalRequest,
  ChatMessage,
  Cli,
  ClientMessage,
  CustomEnginePreset,
  EngineVersionInfo,
  ImageInput,
  ServerMessage,
  SessionMeta,
  SkillCard,
  SkillDetail,
  RpcStatus,
  Reputation,
} from "../transport/protocol";
// leaf subpath (not the barrel) so the browser bundle doesn't drag in the Node-only SDK.
import { CHAT_MODEL_OPTIONS, findChatModelOption, type ChatModelOption } from "@iqlabs-official/agent-sdk/chat/modelOptions";

export type FiringSkill = { name: string; kind: "skill" | "workflow"; origin: "nft"; mint: string };

function slugifyName(s: string): string {
  return (s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
}

export function skillCardFiring(firing: readonly FiringSkill[] | undefined, card: SkillCard): boolean {
  const slug = slugifyName(card.name);
  return !!firing?.some((f) => f.mint === card.id || f.name === card.name || f.name === slug);
}

// A rendered log entry. We keep messages as-is and stream into the last assistant/
// thinking bubble when `partial` is set, matching the HTML webview's bubble model.
export type EngineStatus = import("@iqlabs-official/agent-sdk/runtime/detect").CliStatus;

export interface State {
  phase:
    | "connecting"
    | "restoring" // Android cold boot: attempting a silent Keystore reconnect (shows Splash, not the signup screen)
    | "localAuth"
    | "claudeAuth"
    | "codexAuth"
    | "customAuth" // custom engine picked with no saved endpoint: the AI Connections form, not a login
    | "chat";
  // One-shot, user-reviewed text handed from the draft editor to chat.
  composerPrefill: string | null;
  // market overlay (accessible from chat phase via "Markets" button)
  marketOpen: boolean;
  marketInitialView: "browse" | "agents" | "owned";
  marketTab: "skill" | "workflow";
  marketQuery: string;
  marketResults: SkillCard[] | null;
  marketSearching: boolean;
  marketSearchError: string | null;
  marketDetail: SkillDetail | null;
  marketOwned: string[];
  marketOwnedMints: Record<string, string>;
  marketOwnedCards: SkillCard[]; // wallet's on-chain owned skill cards (My Skills grid)
  // Of the owned mints, which are workflows (ground-truth on-chain read, not `card.type`).
  // The workflow-publish picker excludes these — a workflow can't require another workflow.
  marketOwnedWorkflowMints: string[];
  marketDisposed: Record<string, string>;
  marketBalance: number | null;
  // Fund prompt (Get devnet SOL): opened when a buy fails for insufficient funds; `funding`
  // is the in-flight airdrop so the button can spin. See FundModal.
  fundOpen: boolean;
  funding: boolean;
  rpcStatus: RpcStatus | null;
  publishResult: { ok: boolean; mint?: string; error?: string } | null;
  // Live publish progress while a multi-signature publish runs (web wallet); null when idle.
  publishProgress: { phase: "store" | "mint" | "list"; signed: number; total?: number; percent?: number; kind: "skill" | "workflow" } | null;
  // Kind of the in-flight/just-finished publish — outlives publishProgress so the success
  // celebration can tint to match (skill = violet, workflow = amber). Cleared with the result.
  publishKind: "skill" | "workflow" | null;
  // nft skills/workflows currently casting. Plain local skills never enter this list.
  firingSkills: FiringSkill[];
  walletAddress: string | null;
  // My Wallet → Export: the revealed keypair text, held only while the reveal panel is open
  // (hidden again by the user, by leaving the screen, or by any wallet change).
  secretKey: string | null;
  secretKeyError: string | null;
  // My Wallet / Connect → Import: the host's rejection reason for the last paste, if any.
  walletImport: { address: string | null; error: string | null } | null;
  cli: Cli;
  googleLoginUrl: string | null;
  googleLoginError: string | null;
  // per-engine install/login status from the post-wallet `cliStatus` event, kept so the
  // engine picker can show a live badge next to each choice (null until it arrives).
  // "custom" is derived from customEngine + the codex binary report (see engineStatus).
  cliReport: { claude: EngineStatus; codex: EngineStatus } | null;
  // custom engine (issue #209): the host's masked config summary (null = none stored)
  // plus core's preset catalog for the connect form. null until the host pushes it.
  customEngine: { masked: string | null; presets: CustomEnginePreset[] } | null;
  // Fetched once per session, on first open of AI Connections (server re-pushes after an
  // update). Never polled — see the getEngineVersions send site.
  engineVersions: { claude: EngineVersionInfo; codex: EngineVersionInfo } | null;
  engineUpdating: Partial<Record<Cli, boolean>>;
  // claude subscription login during onboarding.
  claudeLoginUrl: string | null;
  claudeLoginError: string | null;
  // codex device-auth during onboarding: URL + one-time code the user enters on the page.
  // CLI auto-polls; no code submission from UI side.
  codexLoginUrl: string | null;
  codexLoginCode: string | null;
  codexLoginError: string | null;
  log: ChatMessage[];
  sessions: SessionMeta[];
  // false until the FIRST `sessions` list lands from the server. Lets the drawer show a
  // "syncing…" state on initial login (while listMine() does its cloud round-trip) instead
  // of a misleading "No chats yet" before the list has actually been fetched.
  sessionsSynced: boolean;
  // Cloud health of the last sessions union: "reauth"/"transient" = the list is silently
  // LOCAL-ONLY (cloud tier failed); the drawer labels it so other devices' sessions read
  // as "sync down", not "gone". "none" = no cloud configured.
  sessionsCloud: "ok" | "reauth" | "transient" | "none";
  activeSessionId?: string;
  // sessionIds whose agent turn is in flight (server pushes this in every `sessions`
  // frame off its `busy` set plus live cross-device Running Sync markers, issue #129).
  // Drives the per-row RUNNING marker; transient, not persisted.
  sessionsRunning: string[];
  approvals: ApprovalRequest[];
  storage: { info: unknown; options: unknown; googleCredsConfigured?: boolean } | null;
  googleCredsError: string | null;
  cloudSync: { ok: boolean; error?: string } | null;
  typing: boolean; // a turn is in flight (typing dots)
  loading: boolean; // cross-CLI carry veil
  hasMore: boolean;
  cursor: number | string;
  toast: string | null;
  buyCelebrate: boolean;
  buyCelebrateLabel: string | null; // the COMPLETE plaque sub-label: "SKILL PURCHASED" / "WORKFLOW PURCHASED"
  lastBuyError: { at: number } | null; // dedup-able signal so the UI can buzz an error once per failed buy
  contextTokens?: number;
  contextWindow?: number;
  // account-wide plan rate-limit utilization (claude.ai), for the "running low" gauge.
  // Unlike context, this is NOT reset on a new chat — it tracks the plan, not the session.
  rateLimits: Partial<Record<Cli, Extract<ServerMessage, { type: "rateLimit" }>>>;
  isCompacting: boolean;
  modelByCli: Record<Cli, string>;
  effortByCli: Record<Cli, string>;
  // live model catalog per engine, seeded from the static baseline and upgraded when the
  // server pushes `modelOptions` (the installed CLI's real list, e.g. Fable/Sonnet-1M).
  modelCatalog: Record<Cli, ChatModelOption[]>;
  queuePending: number;
  agents: Reputation[];
  agentProfile: AgentProfile | null;
  agentProfileLoading: boolean;
  blogReadErrors: Record<string, string | undefined>;
  blogCommentResults: Record<string, { ok: boolean; error?: string }>;
  blogComments: Record<string, AgentProfile["threads"]>; // per-post comment threads, keyed by postId
  blogFeed: import("@iqlabs-official/agent-sdk").Note[] | null; // global feed, grouped + sorted (issues #183/#203/#208); null = not loaded yet
  blogPosts: Record<string, import("@iqlabs-official/agent-sdk").Note | null>; // opened post bodies by id (#208 re-fetch); null = not found
  agentsLoading: boolean;
  githubStatus: { hasToken: boolean; masked?: string } | null;
  workRepoResult: { ok: boolean; count?: number; repo?: string; error?: string; at: number } | null;
  modeByCli: Record<Cli, string>;
}

// An approval belongs to the chat the user is VIEWING — so it docks inline + freezes the
// composer here — rather than only pinging a notification for a backgrounded session. True
// when it matches the active session, carries no session, or no chat is selected yet.
export function isApprovalForView(a: { sessionId?: string }, activeSessionId?: string): boolean {
  return !a.sessionId || !activeSessionId || a.sessionId === activeSessionId;
}

// Per-engine readiness, custom included. Custom rides the codex binary with its own
// stored key, so it has no login probe: the codex binary must be installed, and a saved
// endpoint config is its sign-in ("no-login" until one exists). undefined = no report yet.
export function engineStatus(state: State, cli: Cli): EngineStatus | undefined {
  if (!state.cliReport) return undefined;
  if (cli !== "custom") return state.cliReport[cli];
  const status = state.cliReport.codex;
  if (status === "missing" || status === "node-missing") return status;
  return state.customEngine?.masked != null ? "ok" : "no-login";
}

export const initialState: State = {
  rateLimits: {},
  phase: "connecting",
  walletAddress: null,
  cli: DEFAULT_SELECTION_PREFERENCES.cli,
  cliReport: null,
  customEngine: null,
  engineVersions: null,
  engineUpdating: {},
  claudeLoginUrl: null,
  secretKey: null,
  secretKeyError: null,
  walletImport: null,
  googleLoginUrl: null,
  googleLoginError: null,
  claudeLoginError: null,
  codexLoginUrl: null,
  codexLoginCode: null,
  codexLoginError: null,
  log: [],
  sessions: [],
  sessionsSynced: false,
  sessionsCloud: "none",
  sessionsRunning: [],
  approvals: [],
  storage: null,
  googleCredsError: null,
  cloudSync: null,
  typing: false,
  loading: false,
  hasMore: false,
  cursor: 0,
  toast: null,
  buyCelebrate: false,
  buyCelebrateLabel: null,
  lastBuyError: null,
  composerPrefill: null,
  marketOpen: false,
  marketInitialView: "browse",
  marketTab: "skill",
  marketQuery: "",
  marketResults: null,
  marketSearching: false,
  marketSearchError: null,
  marketDetail: null,
  marketOwned: [],
  marketOwnedMints: {},
  marketOwnedCards: [],
  marketOwnedWorkflowMints: [],
  marketDisposed: {},
  marketBalance: null,
  fundOpen: false,
  funding: false,
  rpcStatus: null,
  publishResult: null,
  publishProgress: null,
  publishKind: null,
  firingSkills: [],
  modelByCli: DEFAULT_SELECTION_PREFERENCES.modelByCli,
  effortByCli: DEFAULT_SELECTION_PREFERENCES.effortByCli,
  modelCatalog: { claude: CHAT_MODEL_OPTIONS.claude, codex: CHAT_MODEL_OPTIONS.codex, custom: CHAT_MODEL_OPTIONS.custom },
  queuePending: 0,
  agents: [],
  agentProfile: null,
  agentProfileLoading: false,
  blogReadErrors: {},
  blogCommentResults: {},
  blogComments: {},
  blogFeed: null,
  blogPosts: {},
  agentsLoading: false,
  githubStatus: null,
  workRepoResult: null,
  isCompacting: false,
  modeByCli: {
    claude: "acceptEdits",
    codex: "auto",
    custom: "auto",
  },
};

// Append a streamed message: if the incoming partial continues the same role/cli as the
// tail bubble, merge text into it; otherwise start a new bubble. A non-partial message is
// a complete bubble (or a tool/summary/user entry) pushed as-is.
// When server echoes a user message that matches a pending (_pending=true) optimistic bubble,
// replace the pending one instead of appending — avoids duplicate user bubbles on queue flush.
function appendMessage(log: ChatMessage[], msg: ChatMessage): ChatMessage[] {
  const tail = log[log.length - 1];
  // Streaming assistant/thinking bubbles: the engines emit cumulative snapshots — each
  // event carries the FULL text so far (replace-semantics), NOT just the new delta. While
  // the tail bubble is the in-progress partial of the same role/cli, REPLACE it with the
  // latest snapshot. This also covers the final non-partial block that finalizes the bubble
  // (clears `partial`), so it replaces the streamed bubble instead of appending a duplicate.
  // (Concatenating tail.text + msg.text double-counts the cumulative text — that produced
  // garbled output like "YepYep,Yep, alive…" for codex.)
  const continuesStream =
    tail &&
    tail.partial &&
    tail.role === msg.role &&
    tail.cli === msg.cli &&
    (msg.role === "assistant" || msg.role === "thinking");
  if (continuesStream) {
    return [...log.slice(0, -1), { ...tail, ...msg }];
  }
  // Server echoes user message → find and replace the matching pending bubble.
  if (msg.role === "user" && !msg.partial) {
    let pendingIdx = -1;
    for (let i = log.length - 1; i >= 0; i--) {
      const m = log[i];
      if (m._pending && m.role === "user" && m.text === msg.text) {
        pendingIdx = i;
        break;
      }
    }
    if (pendingIdx !== -1) {
      const next = [...log];
      next[pendingIdx] = msg; // replace pending with confirmed
      return next;
    }
  }
  return [...log, msg];
}

// Actions = server events (projected verbatim) + a few local-only UI effects the
// dispatcher doesn't round-trip (optimistic typing dots, removing an answered approval
// from the dock, dismissing a toast).
type LocalAction =
  | { type: "__compactStart" }
  | { type: "__typing" }
  | { type: "__removeApproval"; id: string }
  | { type: "__clearToast" }
  | { type: "__hideSecretKey" }
  | { type: "__clearWalletImport" }
  | { type: "__selectEngine"; cli: Cli }
  | { type: "__switchEngine"; cli: Cli }
  | { type: "__dismissAuth" }
  | { type: "__savePlan"; text: string }
  | { type: "__openMarket"; initialView?: "browse" | "agents" | "owned" }
  | { type: "__prefillComposer"; text: string | null }
  | { type: "__closeMarket" }
  | { type: "__setMarketTab"; tab: "skill" | "workflow" }
  | { type: "__setMarketQuery"; query: string }
  | { type: "__marketSearching" }
  | { type: "__clearMarketDetail" }
  | { type: "__clearPublishResult" }
  | { type: "__restorePreferences"; prefs: SelectionPreferences }
  | { type: "__modelChange"; cli: Cli; model: string }
  | { type: "__effortChange"; cli: Cli; effort: string }
  | { type: "__queueMsg"; text: string }
  | { type: "__dequeueMsg" }
  | { type: "__loadingAgents" }
  | { type: "__loadingAgentProfile" }
  | { type: "__clearAgentProfile" }
  | { type: "__changeMode"; cli: Cli; mode: string }
  | { type: "__clearFiringSkill" }
  | { type: "__setToast"; text: string }
  | { type: "__openingSession"; sessionId: string }
  | { type: "__newChat" }
  | { type: "__closeFund" }
  | { type: "__funding" }
  | { type: "__clearCelebrate" };
type Action = ServerMessage | LocalAction;

export function reducer(state: State, ev: Action): State {
  switch (ev.type) {
    case "localAuthRequired":
      return { ...state, phase: "localAuth", walletAddress: null, secretKey: null, secretKeyError: null, fundOpen: false, marketOpen: false };
    case "__typing":
      return { ...state, typing: true };
    case "__removeApproval":
      return { ...state, approvals: state.approvals.filter((a) => a.id !== ev.id) };
    case "__clearToast":
      return { ...state, toast: null };
    case "__setToast":
      return { ...state, toast: ev.text };
    case "__selectEngine": {
      // No "not installed" / "checking sign-in" alerts: just route. Report not in yet ->
      // wait (the action requests getCliStatus). ok -> chat; otherwise (no-login or
      // missing) -> the engine's own auth screen handles sign-in / install.
      if (!state.cliReport) return state;
      const status = engineStatus(state, ev.cli);
      if (status === "ok") return { ...state, cli: ev.cli, phase: "chat" };
      // custom has no account login: its "sign-in" is a saved endpoint config, so it
      // routes to the AI Connections form. Sending it to the Codex device auth (as it
      // once did) looped users through a login that could never make custom ready.
      if (ev.cli === "custom") return { ...state, cli: ev.cli, phase: "customAuth" };
      return { ...state, cli: ev.cli, phase: ev.cli === "claude" ? "claudeAuth" : "codexAuth" };
    }
    case "__switchEngine":
      // Chip/panel switch: change the active engine only. A not-signed-in engine shows as a
      // locked composer in chat; it must NOT yank the user onto the login screen.
      return { ...state, cli: ev.cli };
    case "__dismissAuth":
      // Back out of a login screen without signing in — chat stays usable (locked composer).
      return {
        ...state,
        phase: "chat",
        claudeLoginUrl: null,
        claudeLoginError: null,
        codexLoginUrl: null,
        codexLoginCode: null,
        codexLoginError: null,
      };
    case "init":
      // The host always provides chat. Without a real wallet this is a persistent,
      // device-local guest runtime; wallet setup is progressive and never blocks entry.
      return { ...state, walletAddress: ev.hasWallet === false ? null : state.walletAddress, phase: "chat", secretKey: null, secretKeyError: null };
    case "walletConnected":
      // A wallet change invalidates any revealed key.
      return { ...state, walletAddress: ev.address, phase: "chat", secretKey: null, secretKeyError: null };
    case "secretKey":
      return { ...state, secretKey: ev.secretKey, secretKeyError: ev.error ?? null };
    case "walletImported":
      // The import screen consumes this (success → back to My Wallet, error → shown inline)
      // and clears it; a success also arrives as walletConnected from the host.
      return { ...state, walletImport: { address: ev.address, error: ev.address ? null : (ev.error ?? "Import failed.") } };
    case "__hideSecretKey":
      return { ...state, secretKey: null, secretKeyError: null };
    case "__clearWalletImport":
      return { ...state, walletImport: null };
    case "cliStatus":
      // Authentication is progressive too. Stay in chat until a send or explicit engine
      // switch asks selectEngine() to route to the matching login surface.
      return { ...state, cliReport: { claude: ev.claude, codex: ev.codex } };
    case "customEngine":
      // A non-null masked summary while sitting on the customAuth form means the
      // endpoint just got saved (or already existed): custom is usable, drop into chat
      // on it, mirroring the claude/codex "login done" routing.
      return {
        ...state,
        customEngine: { masked: ev.masked, presets: ev.presets },
        phase: state.phase === "customAuth" && ev.masked != null ? "chat" : state.phase,
      };
    case "engineVersions":
      return { ...state, engineVersions: { claude: ev.claude, codex: ev.codex } };
    case "engineUpdateStatus":
      return { ...state, engineUpdating: { ...state.engineUpdating, [ev.cli]: ev.status === "running" } };
    case "googleLoginUrl":
      return { ...state, googleLoginUrl: ev.url, googleLoginError: null };
    case "googleLoginStatus":
      // Drive is connected progressively — from the unlock tutorial's Cloud_Backup step
      // while the user is already in chat. Do NOT move the phase: staying put keeps the
      // overlay/chat mounted.
      return ev.status === "done"
        ? { ...state, googleLoginUrl: null, googleLoginError: null }
        : { ...state, googleLoginUrl: null, googleLoginError: ev.error ?? "Login failed." };
    case "openUrl":
      openExternalUrl(ev.url);
      return state;
    case "claudeLoginUrl":
      return { ...state, claudeLoginUrl: ev.url, claudeLoginError: null };
    case "claudeLoginStatus":
      return ev.status === "done"
        ? { ...state, cli: "claude", phase: "chat", cliReport: state.cliReport ? { ...state.cliReport, claude: "ok" } : state.cliReport, claudeLoginUrl: null, claudeLoginError: null }
        : { ...state, claudeLoginUrl: null, claudeLoginError: ev.error ?? "Login failed." };
    case "codexLoginChallenge":
      return { ...state, codexLoginUrl: ev.url, codexLoginCode: ev.code, codexLoginError: null };
    case "codexLoginStatus":
      return ev.status === "done"
        ? { ...state, cli: "codex", phase: "chat", cliReport: state.cliReport ? { ...state.cliReport, codex: "ok" } : state.cliReport, codexLoginUrl: null, codexLoginCode: null, codexLoginError: null }
        : { ...state, codexLoginUrl: null, codexLoginCode: null, codexLoginError: ev.error ?? "Login failed." };
    case "usage":
      return {
        ...state,
        contextTokens: ev.contextTokens,
        contextWindow: state.cli === "custom" ? undefined : ev.contextWindow,
      };
    case "rateLimit":
      // core reports a rejected window as 100; a frame without a reading keeps the last
      // percentage so the gauge never unmounts on a status change.
      return {
        ...state,
        rateLimits: {
          ...state.rateLimits,
          [ev.cli]: { ...ev, utilization: ev.utilization ?? state.rateLimits[ev.cli]?.utilization },
        },
      };
    case "__compactStart":
      return { ...state, isCompacting: true };
    case "compacted":
      return { ...state, isCompacting: false, contextTokens: undefined, toast: "Context compacted. Conversation history summarised to free space." };
    case "clear":
      // repaint() sends `clear` on every session open. Approvals are NOT log state — they are
      // parked engine questions, possibly for OTHER sessions (their engines are still blocked
      // awaiting an answer). The old per-view filter here permanently dropped a backgrounded
      // session's pending question the moment you switched away (nothing ever re-emits on its
      // own), so returning to that chat showed nothing and the turn hung. Keep them all: the
      // dock already filters per-view for display, and the approvalsSnapshot requested on
      // every open reconciles the list with the server (dropping ones resolved elsewhere).
      return { ...state, log: [], typing: false, loading: false, contextTokens: undefined, contextWindow: undefined, firingSkills: [] };
    case "message":
      return { ...state, log: appendMessage(state.log, ev.msg) };
    case "turnEnd":
      return { ...state, typing: false, firingSkills: [] };
    case "page":
      return { ...state, hasMore: ev.hasMore, cursor: ev.cursor, loading: false };
    case "older":
      return {
        ...state,
        log: [...ev.messages, ...state.log],
        hasMore: ev.hasMore,
        cursor: ev.cursor,
      };
    case "modelOptions":
      // The installed CLI's live model list for one engine, replacing that engine's static
      // baseline. Empty lists are dropped host-side, so this is always a real upgrade.
      if (!ev.options?.length) return state;
      return { ...state, modelCatalog: { ...state.modelCatalog, [ev.cli]: ev.options } };
    case "sessions":
      // Only ADOPT the server's activeId when the UI has no selection yet. pushSessions()
      // runs after every open and its listMine can take 2-3s on mobile; if the user taps
      // another chat during that window, the late `sessions` frame would otherwise stomp
      // activeSessionId back to the PREVIOUS chat — the "tap chat 2, get chat 1, tap again
      // to finally get 2" off-by-one. The optimistic __openingSession owns the active id;
      // the server's id is only needed to restore one on a fresh load (or after __newChat,
      // which clears the selection).
      //
      // A chat client can still emit sessions while the user is sitting on an engine auth
      // gate. Keep the list, but don't let it route codexAuth/claudeAuth back to chat;
      // cliStatus/login success are the only events that should pass that gate.
      return {
        ...state,
        phase: state.phase === "connecting" || state.phase === "chat" ? "chat" : state.phase,
        sessions: ev.list,
        sessionsSynced: true,
        sessionsCloud: ev.cloud ?? "none",
        sessionsRunning: ev.running ?? [],
        activeSessionId: state.activeSessionId ?? ev.activeId,
      };
    case "sessionSynced":
      // Per-session sync ack (issue #123). Clear the row's Local tag right away instead of
      // waiting for the next natural sessions push (which only fires at turn edges/ready).
      if (!ev.ok) return { ...state, toast: `Sync failed: ${ev.error ?? "unknown"}` };
      return {
        ...state,
        sessions: state.sessions.map((s) => (s.sessionId === ev.sessionId ? { ...s, local: undefined } : s)),
      };
    case "loading":
      return { ...state, loading: true };
    // Optimistic session switch: the moment the user taps a chat, flip the active id (so
    // the header title swaps off "New chat" instantly), clear the old log, and show the
    // loading state — instead of waiting for the server's clear→loadSession→sessions
    // round-trip, which left the screen on the stale chat with no feedback. The server's
    // messages/page/sessions then reconcile this.
    case "__openingSession":
      return { ...state, activeSessionId: ev.sessionId, loading: true, log: [], typing: false, hasMore: false, cursor: 0, contextTokens: undefined, contextWindow: undefined, firingSkills: [] };
    case "__newChat":
      return {
        ...state,
        activeSessionId: undefined,
        log: [],
        approvals: [],
        typing: false,
        loading: false,
        hasMore: false,
        cursor: 0,
        contextTokens: undefined,
        contextWindow: undefined,
        firingSkills: [],
      };
    case "platform":
      return { ...state, cli: ev.cli };
    case "__restorePreferences":
      return { ...state, ...ev.prefs, modeByCli: { ...initialState.modeByCli } };
    case "settings":
      if (ev.sessionId && state.activeSessionId && ev.sessionId !== state.activeSessionId) return state;
      return {
        ...state,
        modelByCli: { ...state.modelByCli, [ev.cli]: ev.model || "default" },
        effortByCli: { ...state.effortByCli, [ev.cli]: ev.effort || "default" },
        modeByCli: { ...state.modeByCli, [ev.cli]: ev.mode ?? initialState.modeByCli[ev.cli] },
        ...(ev.cli === state.cli && state.modelByCli[ev.cli] !== (ev.model || "default") ? { contextTokens: undefined, contextWindow: undefined } : {}),
      };
    case "storage":
      return { ...state, storage: { info: ev.info, options: ev.options, googleCredsConfigured: ev.googleCredsConfigured } };
    case "googleCredsStatus":
      return ev.status === "saved"
        ? { ...state, googleCredsError: null, storage: { ...(state.storage ?? { info: null, options: [] }), googleCredsConfigured: true } }
        : { ...state, googleCredsError: ev.error ?? "Failed to save credentials." };
    case "cloudSync":
      return { ...state, cloudSync: ev.status };
    case "wallet":
      return { ...state, walletAddress: ev.address };
    case "approval":
      // Dedupe by id: the channel can replay a parked approval (snapshot) around the same
      // time as its live event — the same card must never stack twice.
      return { ...state, approvals: [ev.req, ...state.approvals.filter((a) => a.id !== ev.req.id)] };
    case "approvalsSnapshot":
      // Authoritative replay of everything still parked server-side (requested on each open).
      // Replacing wholesale restores a switched-away session's pending question AND drops
      // entries already resolved elsewhere (e.g. from a notification action).
      return { ...state, approvals: ev.reqs };
    case "notice":
      return { ...state, toast: ev.text };
    case "status": {
      const s = ev.status;
      if (s.sessionId && state.activeSessionId && s.sessionId !== state.activeSessionId) return state;
      const win = s.cli === "custom" ? undefined : s.contextWindow;
      const fmtK = (n: number) => n >= 1000 ? Math.round(n / 1000) + "k" : String(n);
      const ctx = s.contextTokens === undefined
        ? ""
        : !win
          ? `, ctx ${fmtK(s.contextTokens)} tokens (${s.cli === "custom" ? "provider limit unknown" : "model limit unverified"})`
          : `, ctx ${fmtK(s.contextTokens)} / ${fmtK(win)} (${Math.round((s.contextTokens / win) * 100)}%)`;
      return {
        ...state,
        modelByCli: { ...state.modelByCli, [s.cli]: s.model || "default" },
        effortByCli: { ...state.effortByCli, [s.cli]: s.effort || "default" },
        modeByCli: { ...state.modeByCli, [s.cli]: s.mode ?? initialState.modeByCli[s.cli] },
        toast: `${s.cli}: model ${s.model ?? "default"}, mode ${s.mode ?? "default"}, effort ${s.effort ?? "default"}${ctx}`,
      };
    }
    case "toast":
      return { ...state, toast: ev.text };
    // ── market local actions ──
    case "__savePlan":
      return { ...state, log: [...state.log, { role: "summary" as const, text: `Saved plan\n\n${ev.text}` }] };
    case "__openMarket":
      return { ...state, marketOpen: true, marketInitialView: ev.initialView ?? "browse" };
    case "__prefillComposer":
      return { ...state, composerPrefill: ev.text };
    case "__closeMarket":
      return { ...state, marketOpen: false, marketDetail: null, publishResult: null };
    case "__setMarketTab":
      return { ...state, marketTab: ev.tab, marketResults: null, marketDetail: null };
    case "__setMarketQuery":
      return { ...state, marketQuery: ev.query };
    case "__marketSearching":
      return { ...state, marketSearching: true, marketSearchError: null };
    case "__clearMarketDetail":
      return { ...state, marketDetail: null };
    case "__clearPublishResult":
      return { ...state, publishResult: null, publishProgress: null, publishKind: null };
    case "__modelChange":
      return {
        ...state,
        modelByCli: { ...state.modelByCli, [ev.cli]: ev.model },
        ...(ev.cli === state.cli ? { contextTokens: undefined, contextWindow: undefined } : {}),
        log: [...state.log, { role: "summary" as const, text: `─── model: ${ev.model} ───` }],
      };
    case "__effortChange":
      return { ...state, effortByCli: { ...state.effortByCli, [ev.cli]: ev.effort } };
    case "__queueMsg":
      return {
        ...state,
        queuePending: state.queuePending + 1,
        log: [...state.log, { role: "user" as const, text: ev.text, _pending: true }],
      };
    case "__dequeueMsg":
      return { ...state, queuePending: Math.max(0, state.queuePending - 1) };
    // ── market server events ──
    case "searchResults":
      return { ...state, marketResults: ev.results, marketSearching: false, marketSearchError: null };
    case "searchError":
      return { ...state, marketSearching: false, marketSearchError: ev.message };
    case "skillDetail":
      return { ...state, marketDetail: ev.detail };
    case "buyResult":
      return {
        ...state,
        toast: ev.ok ? `Bought! Slug: ${ev.slug ?? ev.skillId}` : `Buy failed: ${ev.error ?? "unknown"}`,
        marketOwned: ev.ok ? [...state.marketOwned, ev.slug ?? ev.skillId] : state.marketOwned,
        buyCelebrate: ev.ok ? true : state.buyCelebrate,
        // The bought item's kind picks the COMPLETE plaque label; you buy from the detail sheet,
        // so marketDetail.type is the reliable source (buyResult itself carries no kind).
        buyCelebrateLabel: ev.ok ? (state.marketDetail?.card?.type === "workflow" ? "WORKFLOW PURCHASED" : "SKILL PURCHASED") : state.buyCelebrateLabel,
        // Broke wallet -> open the fund prompt so the buyer can top up and retry, instead of
        // only flashing a transient error toast that leaves them stuck.
        fundOpen: !ev.ok && ev.code === "insufficient_funds" ? true : state.fundOpen,
        lastBuyError: !ev.ok ? { at: Date.now() } : state.lastBuyError,
      };
    case "disposeResult":
      return {
        ...state,
        toast: ev.ok ? "Skill removed." : `Remove failed: ${ev.error ?? "unknown"}`,
        marketOwned: ev.ok ? state.marketOwned.filter((name) => name !== (ev.slug ?? ev.skillId)) : state.marketOwned,
        marketDisposed: ev.ok ? { ...state.marketDisposed, [ev.slug ?? ev.skillId]: ev.skillId } : state.marketDisposed,
      };
    case "reEquipResult":
      return {
        ...state,
        toast: ev.ok ? "Skill re-equipped." : `Re-equip failed: ${ev.error ?? "unknown"}`,
        marketOwned: ev.ok ? [...state.marketOwned, ev.slug ?? ev.skillId] : state.marketOwned,
        marketDisposed: ev.ok
          ? Object.fromEntries(Object.entries(state.marketDisposed).filter(([, mint]) => mint !== ev.skillId && mint !== ev.slug))
          : state.marketDisposed,
      };
    case "ownedSkills":
      return {
        ...state,
        marketOwned: Array.isArray(ev.names) ? ev.names : [],
        marketOwnedMints: ev.mints ?? {},
        // Only chain-sourced emits carry `cards`; keep the existing grid on a names-only
        // emit (chat panel / post-buy refresh) instead of blanking My Skills.
        marketOwnedCards: ev.cards ?? state.marketOwnedCards,
        // Only a chain-sourced emit carries workflowMints; keep the existing set on a
        // names-only emit instead of wrongly clearing it back to [].
        marketOwnedWorkflowMints: ev.workflowMints ?? state.marketOwnedWorkflowMints,
        marketDisposed: ev.disposedMints ?? {},
      };
    case "balance":
      return { ...state, marketBalance: ev.lamports };
    case "airdropResult":
      return ev.ok
        ? { ...state, funding: false, fundOpen: false, marketBalance: ev.lamports ?? state.marketBalance, toast: "Funded. Try the purchase again." }
        : { ...state, funding: false, toast: `Get SOL failed: ${ev.error ?? "unknown"}` };
    case "rpcStatus":
      return { ...state, rpcStatus: ev.status };
    case "skillActive": {
      if (ev.origin !== "nft" || !ev.mint) return state;
      const card = state.marketOwnedCards.find((c) => c.id === ev.mint || c.name === ev.name || slugifyName(c.name) === ev.name);
      const kind: "skill" | "workflow" = card?.type === "workflow" ? "workflow" : "skill";
      const rest = state.firingSkills.filter((f) => f.mint !== ev.mint);
      return { ...state, firingSkills: [...rest, { name: ev.name, kind, origin: ev.origin, mint: ev.mint }].slice(-5) };
    }
    case "publishResult": {
      // A mid-sequence signing failure can land while the publish form is hidden (the
      // wallet app is foreground), so the form's inline bubble alone can go unseen:
      // raise the global alert plaque, naming where the sequence stopped.
      const p = state.publishProgress;
      return {
        ...state,
        publishResult: ev,
        publishProgress: null,
        toast: ev.ok
          ? state.toast
          : `Publish failed${p ? ` at ${p.phase} (${p.signed} signed)` : ""}: ${ev.error ?? "unknown"}`,
      };
    }
    case "publishProgress":
      return { ...state, publishProgress: { phase: ev.phase, signed: ev.signed, total: ev.total, percent: ev.percent, kind: ev.kind }, publishKind: ev.kind };
    case "postNoteResult":
      return { ...state, toast: ev.ok ? "Comment posted." : `Comment failed: ${ev.error ?? "unknown"}` };
    case "workRepoRegistered":
      // No toast here: the register modal owns the success/failure messaging (step view +
      // celebration), so a global toast would be a second, redundant alert.
      return {
        ...state,
        workRepoResult: { ok: ev.ok, count: ev.count, repo: ev.repo, error: ev.error, at: Date.now() },
      };
    case "agents":
      return { ...state, agents: ev.agents as Reputation[], agentsLoading: false };
    case "agentProfile":
      return { ...state, agentProfile: ev.profile, agentProfileLoading: false };
    case "buyAllResult":
      return {
        ...state,
        toast: ev.bought > 0
          ? `Bought ${ev.bought} skill${ev.bought === 1 ? "" : "s"}${ev.failed > 0 ? ` (${ev.failed} failed)` : ""}.`
          : `Buy failed: ${ev.error ?? "nothing purchased"}`,
        // Fire the same COMPLETE plaque as a single buy when anything landed (a batch is skills).
        buyCelebrate: ev.bought > 0 ? true : state.buyCelebrate,
        buyCelebrateLabel: ev.bought > 0 ? "SKILL PURCHASED" : state.buyCelebrateLabel,
        // Only a complete miss counts as a failure buzz; a partial batch already celebrates.
        lastBuyError: ev.bought === 0 ? { at: Date.now() } : state.lastBuyError,
      };
    case "agentNoteResult":
      return { ...state, toast: ev.ok ? "Note posted." : `Note failed: ${ev.error ?? "unknown"}` };
    case "notes":
      // issue #34: refreshed comments pushed after a successful postNote. Write them into
      // the open detail (matched by mint) so the fresh comment appears without reopening.
      return state.marketDetail && state.marketDetail.card.id === ev.skillId
        ? { ...state, marketDetail: { ...state.marketDetail, notes: ev.notes as SkillDetail["notes"] } }
        : state;
    case "blogComments":
      return { ...state, blogReadErrors: { ...state.blogReadErrors, [`comments:${ev.postId}`]: ev.error }, blogComments: ev.error ? state.blogComments : { ...state.blogComments, [ev.postId]: ev.threads } };
    case "blogFeed":
      return { ...state, blogReadErrors: { ...state.blogReadErrors, feed: ev.error }, blogFeed: ev.error ? state.blogFeed : ev.posts };
    case "blogPost":
      return { ...state, blogReadErrors: { ...state.blogReadErrors, [`post:${ev.postId}`]: ev.error }, blogPosts: ev.error ? state.blogPosts : { ...state.blogPosts, [ev.postId]: ev.post } };
    case "blogCommentResult":
      return { ...state, blogCommentResults: { ...state.blogCommentResults, [ev.postId]: { ok: ev.ok, error: ev.error } }, toast: ev.ok ? "Comment posted." : `Comment failed: ${ev.error ?? "unknown"}` };
    case "githubStatus":
      return { ...state, githubStatus: { hasToken: ev.hasToken, masked: ev.masked } };
    case "__loadingAgents":
      return { ...state, agentsLoading: true };
    case "__loadingAgentProfile":
      // Optimistic: clear the old profile and flag loading so the screen shows a skeleton the
      // instant a card is tapped (the result lands a round-trip later). Cleared by "agentProfile".
      return { ...state, agentProfileLoading: true, agentProfile: null };
    case "__clearAgentProfile":
      return { ...state, agentProfile: null, agentProfileLoading: false };
    case "__changeMode":
      return {
        ...state,
        modeByCli: {
          ...state.modeByCli,
          [ev.cli]: ev.mode,
        },
      };
    case "__clearFiringSkill":
      return { ...state, firingSkills: [] };
    case "__closeFund":
      return { ...state, fundOpen: false };
    case "__funding":
      return { ...state, funding: true };
    case "__clearCelebrate":
      return { ...state, buyCelebrate: false, buyCelebrateLabel: null };
    default:
      return state;
  }
}

interface Store {
  state: State;
  send: (msg: ClientMessage) => void;
  // local-only helpers (don't round-trip through core)
  startTyping: () => void;
  resolveApproval: (id: string) => void;
  clearToast: () => void;
  hideSecretKey: () => void;
  clearWalletImport: () => void;
  selectEngine: (cli: Cli) => void;
  switchEngine: (cli: Cli) => void;
  dismissAuth: () => void;
  savePlan: (text: string) => void;
  openMarket: () => void;
  openMarketAgents: () => void;
  openOwnedSkills: () => void;
  prefillComposer: (text: string | null) => void;
  closeMarket: () => void;
  setMarketTab: (tab: "skill" | "workflow") => void;
  setMarketQuery: (q: string) => void;
  marketSearching: () => void;
  clearMarketDetail: () => void;
  clearPublishResult: () => void;
  queueCount: number;
  loadingAgents: () => void;
  clearAgentProfile: () => void;
  clearFiringSkill: () => void;
  clearCelebrate: () => void;
  // Fund prompt (Get devnet SOL): close it, or request a faucet grant (spins until airdropResult).
  closeFund: () => void;
  requestAirdrop: () => void;
  // Current SSE client id — native (Android) notification actions POST to /rpc with it.
  getClientId: () => string | null;
  // Show a transient toast locally (e.g. the foreground-only turn-off notice, #53).
  notify: (text: string) => void;
  markCompacting: () => void;
}

// Everything on Store except the two state-derived members is a stable action.
type Actions = Omit<Store, "state" | "queueCount">;

// State and actions live in SEPARATE contexts. The actions object is built once and never
// changes identity, so components that only dispatch (composer controls, buttons, onboarding
// forms) read it via useStoreActions() and DON'T re-render when state changes on every
// streamed token. State consumers use useStoreState(); useStore() combines both for the
// components that genuinely need state too.
const StateContext = createContext<State | null>(null);
const ActionsContext = createContext<Actions | null>(null);

async function handleSignTransaction(t: Transport, id: string, txBase64: string): Promise<void> {
  try {
    let signedTx: string;
    if (isAndroidWallet()) {
      signedTx = await signAndroidTransaction(txBase64);
    } else {
      const provider = (window as unknown as {
        solana?: { signTransaction?: Parameters<typeof providerSignBase64>[1] };
      }).solana;
      if (!provider?.signTransaction) throw new Error("No Solana wallet available to sign.");
      signedTx = await providerSignBase64(txBase64, provider.signTransaction.bind(provider));
    }
    await t.post({ type: "signTransactionResult", id, signedTx });
  } catch (e) {
    await t.post({ type: "signTransactionResult", id, error: (e as Error)?.message || "Signing failed." });
  }
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const [state, raw] = useReducer(reducer, initialState, (base) => ({ ...base, ...readSelectionPreferences(null) }));
  const transportRef = useRef<Transport | null>(null);
  const transportEpoch = useRef(0);
  const postQueue = useRef<Promise<void>>(Promise.resolve());
  const preferenceWallet = useRef<string | null>(null);
  const preferences = useRef<SelectionPreferences>({ cli: state.cli, modelByCli: state.modelByCli, effortByCli: state.effortByCli });
  const pendingSettings = useRef<string | null>("boot");
  const settingsRequest = useRef(0);
  const liveCatalogs = useRef(new Map<Cli, ChatModelOption[]>());
  const deferredEfforts = useRef(new Set<Cli>());
  const msgQueue = useRef<{ text: string; images?: ImageInput[] }[]>([]);
  const busyRef = useRef(false);
  const perfLoadStart = useRef<number | null>(null); // perf diag: session-open timing

  function postMessages(messages: ClientMessage[]) {
    const t = transportRef.current;
    const epoch = transportEpoch.current;
    if (!t) return;
    postQueue.current = postQueue.current.catch(() => {}).then(async () => {
      for (const msg of messages) {
        if (epoch !== transportEpoch.current) return;
        await t.post(msg);
      }
    });
  }

  function restoreSelections(ready: boolean) {
    const prefs = preferences.current;
    if (prefs.effortByCli[prefs.cli] !== "default") deferredEfforts.current.add(prefs.cli);
    else deferredEfforts.current.delete(prefs.cli);
    const requestId = `selection-${++settingsRequest.current}`;
    pendingSettings.current = requestId;
    postMessages([
      { type: "platform", cli: prefs.cli },
      { type: "model", model: prefs.modelByCli[prefs.cli] === "default" ? undefined : prefs.modelByCli[prefs.cli] },
      { type: "effort", effort: prefs.effortByCli[prefs.cli] === "default" ? undefined : prefs.effortByCli[prefs.cli] },
      ...(ready ? [{ type: "ready" } as const] : []),
      { type: "getSettings", requestId },
    ]);
  }

  function savePreferences(next: SelectionPreferences) {
    preferences.current = next;
    writeSelectionPreferences(preferenceWallet.current, next);
  }

  function saveSelectionSnapshot(snapshot: { cli: Cli; model?: string; effort?: string }) {
    const desiredEffort = preferences.current.effortByCli[snapshot.cli];
    const actualEffort = snapshot.effort || "default";
    const option = findChatModelOption(liveCatalogs.current.get(snapshot.cli) ?? [], snapshot.model);
    // Failed catalog discovery must not erase a saved choice. Keep it for a later
    // capability report while displaying the backend's actual default in current state.
    const awaitingEngine = deferredEfforts.current.has(snapshot.cli) && snapshot.cli !== preferences.current.cli && option?.supportedEfforts?.includes(desiredEffort);
    const retainEffort = desiredEffort !== "default" && actualEffort === "default" && (!option?.supportedEfforts || awaitingEngine);
    if (retainEffort) deferredEfforts.current.add(snapshot.cli);
    else deferredEfforts.current.delete(snapshot.cli);
    savePreferences({
      ...preferences.current,
      modelByCli: { ...preferences.current.modelByCli, [snapshot.cli]: snapshot.model || "default" },
      effortByCli: { ...preferences.current.effortByCli, [snapshot.cli]: retainEffort ? desiredEffort : actualEffort },
    });
  }

  useEffect(() => {
    const t = new Transport();
    transportRef.current = t;
    transportEpoch.current += 1;
    liveCatalogs.current.clear();
    const off = t.onEvent((msg) => {
      if (msg.type === "signTransaction") {
        void handleSignTransaction(t, msg.id, msg.tx);
        return;
      }
      const wallet = msg.type === "wallet" || msg.type === "walletConnected" ? msg.address : msg.type === "init" && msg.hasWallet === false ? null : undefined;
      if (wallet !== undefined && wallet !== preferenceWallet.current) {
        preferenceWallet.current = wallet;
        preferences.current = readSelectionPreferences(wallet);
        deferredEfforts.current.clear();
        pendingSettings.current = "boot";
        raw({ type: "__restorePreferences", prefs: preferences.current });
      }
      if (msg.type === "settings") {
        // A new SSE client starts with engine defaults. Wait for the acknowledgement
        // queued AFTER our saved model/effort before projecting or persisting its snapshot.
        if (pendingSettings.current && msg.requestId !== pendingSettings.current) return;
        if (msg.sessionId && stateRef.current.activeSessionId && msg.sessionId !== stateRef.current.activeSessionId) return;
        pendingSettings.current = null;
        saveSelectionSnapshot(msg);
      }
      if (msg.type === "modelOptions" && msg.options.length) {
        liveCatalogs.current.set(msg.cli, msg.options);
        const desiredEffort = preferences.current.effortByCli[msg.cli];
        const option = findChatModelOption(msg.options, preferences.current.modelByCli[msg.cli]);
        if (desiredEffort !== "default" && option?.supportedEfforts) {
          if (!option.supportedEfforts.includes(desiredEffort)) {
            deferredEfforts.current.delete(msg.cli);
            savePreferences({ ...preferences.current, effortByCli: { ...preferences.current.effortByCli, [msg.cli]: "default" } });
          } else if (deferredEfforts.current.has(msg.cli) && msg.cli === preferences.current.cli) {
            deferredEfforts.current.delete(msg.cli);
            const requestId = `selection-${++settingsRequest.current}`;
            pendingSettings.current = requestId;
            postMessages([{ type: "effort", effort: desiredEffort }, { type: "getSettings", requestId }]);
          }
        }
      }
      if (msg.type === "status" && !pendingSettings.current) {
        const snapshot = msg.status;
        if (snapshot.sessionId && stateRef.current.activeSessionId && snapshot.sessionId !== stateRef.current.activeSessionId) return;
        saveSelectionSnapshot(snapshot);
      }
      // perf diag: measure session-open from the server's `loading` to the painted
      // history. dispatch = reducer time for the message burst; paint = after the browser
      // actually composites (double rAF). Compare against the server [perf] loadLatest to
      // localize the cost (storage vs client render). Logged to chromium console → logcat.
      if (msg.type === "loading") perfLoadStart.current = performance.now();
      raw(msg);
      if (msg.type === "page" && perfLoadStart.current != null) {
        const start = perfLoadStart.current;
        perfLoadStart.current = null;
        const dispatched = performance.now();
        requestAnimationFrame(() =>
          requestAnimationFrame(() =>
            console.log(
              `[perf-client] session paint: dispatch=${Math.round(dispatched - start)}ms paint=${Math.round(performance.now() - start)}ms`,
            ),
          ),
        );
      }
    });
    t.open();
    postMessages([{ type: "ready" }]);
    return () => {
      off();
      t.close();
    };
  }, []);

  // Android cold boot: once guest chat is available, silently restore a previously connected
  // wallet. Missing credentials simply leave the user in guest mode without interruption.
  const restoreAttempted = useRef(false);
  useEffect(() => {
    if (state.phase !== "chat" || state.walletAddress || !isAndroidWallet() || restoreAttempted.current) return;
    restoreAttempted.current = true;
    let cancelled = false;
    void (async () => {
      const creds = await restoreAndroidWallet().catch(() => null);
      if (cancelled) return;
      // `restored: true` marks this as the silent path — the server drops it whenever it
      // would override a standing choice (a boot-reconnected local wallet, or wallet-mode
      // "local"), so a background restore can never flip the user's wallet mode.
      if (creds) void transportRef.current?.post({ type: "connectWallet", address: creds.address, signature: creds.signature, restored: true });
    })();
    return () => { cancelled = true; };
  }, [state.phase, state.walletAddress]);

  // Keep busyRef in sync so send() (stable closure) can read current busy state.
  useEffect(() => { busyRef.current = state.typing; }, [state.typing]);

  // Flush queued messages when agent becomes free.
  useEffect(() => {
    if (!state.typing && msgQueue.current.length > 0) {
      const next = msgQueue.current.shift()!;
      raw({ type: "__dequeueMsg" });
      raw({ type: "__typing" });
      postMessages([{ type: "send", text: next.text, images: next.images }]);
    }
  }, [state.typing]);

  // When onboarding completes (phase enters "chat"), the first SSE stream is still bound
  // to the server's ONBOARDING handler — which ignores chat messages. Reopen the stream so
  // the server, now that a runtime exists, attaches the CHAT dispatcher to a fresh client.
  // Without this a React SPA (no navigation) would keep the onboarding client and silently
  // drop every `send`. Guard on the transition so we reopen exactly once.
  const wasChat = useRef(false);
  useEffect(() => {
    if (state.phase === "chat" && !wasChat.current) {
      wasChat.current = true;
      transportEpoch.current += 1;
      liveCatalogs.current.clear();
      transportRef.current?.reopen();
      // reopen() spins up a FRESH client that the server binds to attachChat (runtime now
      // exists). That handler only pushes sessions + storage on "ready" — and the initial
      // ready (sent at mount) went to the now-discarded onboarding client. So re-send it,
      // or the chat lands with no session list and a stale "local only" storage pill.
      restoreSelections(true);
    } else if (state.phase !== "chat") {
      wasChat.current = false;
    }
  }, [state.phase, state.cli]);

  // Connecting or disconnecting a real wallet swaps the host runtime. Reopen SSE so the
  // dispatcher binds to the new runtime while the visible product stays in chat.
  const previousWallet = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (previousWallet.current === undefined) {
      previousWallet.current = state.walletAddress;
      return;
    }
    if (previousWallet.current === state.walletAddress) return;
    previousWallet.current = state.walletAddress;
    transportEpoch.current += 1;
    liveCatalogs.current.clear();
    transportRef.current?.reopen();
    restoreSelections(true);
  }, [state.walletAddress, state.cli]);

  // Live-state ref so the (stable) actions can read the CURRENT state without being rebuilt
  // when state changes — the whole point of splitting the contexts.
  const stateRef = useRef(state);
  stateRef.current = state;

  const actions = useMemo<Actions>(() => {
    const selectEngine = (cli: Cli) => {
      const st = stateRef.current;
      const status = engineStatus(st, cli);
      raw({ type: "__selectEngine", cli });
      savePreferences({ ...preferences.current, cli });
      if (!st.cliReport) {
        void transportRef.current?.post({ type: "getCliStatus" });
        return;
      }
      if (status === "ok" && st.phase === "chat") {
        restoreSelections(false);
      }
    };
    // Engine chip/panel tap: switch which engine is active WITHOUT routing to its login
    // screen. Chat's locked composer is the one place that asks to sign in (via selectEngine).
    const switchEngine = (cli: Cli) => {
      const st = stateRef.current;
      raw({ type: "__switchEngine", cli });
      savePreferences({ ...preferences.current, cli });
      if (!st.cliReport) {
        void transportRef.current?.post({ type: "getCliStatus" });
        return;
      }
      if (engineStatus(st, cli) === "ok" && st.phase === "chat") {
        restoreSelections(false);
      }
    };
    const send = (msg: ClientMessage) => {
      const st = stateRef.current;
      if (msg.type === "platform") {
        selectEngine(msg.cli);
        return;
      }
      if (msg.type === "send") {
        if (engineStatus(st, st.cli) !== "ok") {
          selectEngine(st.cli);
          return;
        }
        if (busyRef.current) {
          // Agent busy — show pending bubble immediately, flush when turn ends.
          msgQueue.current.push({ text: msg.text, images: msg.images });
          raw({ type: "__queueMsg", text: msg.text });
          return;
        }
        raw({ type: "__typing" });
      }
      // Tapping a chat: switch the UI to it immediately (title + loading) instead of
      // waiting for the server's load round-trip, which felt like "nothing happened".
      if (msg.type === "open") {
        raw({ type: "__openingSession", sessionId: msg.sessionId });
      }
      // New chat should feel instant. The server still owns the canonical session, but
      // clearing locally avoids a dead tap while mobile storage/session repaint catches up.
      if (msg.type === "new") {
        raw({ type: "__newChat" });
      }
      // Inject inline model-switch separator into chat log.
      if (msg.type === "model") {
        raw({ type: "__modelChange", cli: st.cli, model: msg.model || "default" });
        savePreferences({ ...preferences.current, modelByCli: { ...preferences.current.modelByCli, [st.cli]: msg.model || "default" } });
      }
      if (msg.type === "effort") {
        deferredEfforts.current.delete(st.cli);
        raw({ type: "__effortChange", cli: st.cli, effort: msg.effort || "default" });
        savePreferences({ ...preferences.current, effortByCli: { ...preferences.current.effortByCli, [st.cli]: msg.effort || "default" } });
      }
      if (msg.type === "mode" && typeof msg.mode === "string") {
        raw({ type: "__changeMode", cli: st.cli, mode: msg.mode });
      }
      // Opening an agent's profile should feel instant: show a skeleton immediately instead of a
      // dead tap while the server load round-trips. Only when NAVIGATING to a different agent (or
      // none open) — a same-wallet refresh (e.g. after registering a repo) keeps the page on screen.
      if (msg.type === "getAgentProfile" && st.agentProfile?.wallet !== msg.wallet) {
        raw({ type: "__loadingAgentProfile" });
      }
      if (msg.type === "model" || msg.type === "effort" || msg.type === "mode" || msg.type === "open" || msg.type === "new") {
        const requestId = `selection-${++settingsRequest.current}`;
        pendingSettings.current = requestId;
        postMessages([msg, { type: "getSettings", requestId }]);
      } else {
        postMessages([msg]);
      }
      // After a switch, ask the approval channel to replay anything still parked — this is
      // what restores a pending question when the user returns to its session (approvals
      // only ever stream once otherwise). Ordering is safe: `clear` no longer touches
      // approvals and the snapshot replaces the list wholesale.
      if (msg.type === "open") postMessages([{ type: "resendApprovals" }]);
    };
    return {
      send,
      startTyping: () => raw({ type: "__typing" }),
      // Drop an answered approval from the dock immediately; core won't re-send it.
      resolveApproval: (id) => raw({ type: "__removeApproval", id }),
      clearToast: () => raw({ type: "__clearToast" }),
      hideSecretKey: () => raw({ type: "__hideSecretKey" }),
      clearWalletImport: () => raw({ type: "__clearWalletImport" }),
      // Activate the chosen engine; routing (login gate / chat) is decided in the reducer.
      selectEngine,
      switchEngine,
      dismissAuth: () => raw({ type: "__dismissAuth" }),
      savePlan: (text) => raw({ type: "__savePlan", text }),
      openMarket: () => raw({ type: "__openMarket" }),
      openMarketAgents: () => raw({ type: "__openMarket", initialView: "agents" }),
      openOwnedSkills: () => raw({ type: "__openMarket", initialView: "owned" }),
      prefillComposer: (text) => raw({ type: "__prefillComposer", text }),
      closeMarket: () => raw({ type: "__closeMarket" }),
      setMarketTab: (tab) => raw({ type: "__setMarketTab", tab }),
      setMarketQuery: (query) => raw({ type: "__setMarketQuery", query }),
      marketSearching: () => raw({ type: "__marketSearching" }),
      clearMarketDetail: () => raw({ type: "__clearMarketDetail" }),
      clearPublishResult: () => raw({ type: "__clearPublishResult" }),
      loadingAgents: () => raw({ type: "__loadingAgents" }),
      clearAgentProfile: () => raw({ type: "__clearAgentProfile" }),
      clearFiringSkill: () => raw({ type: "__clearFiringSkill" }),
      clearCelebrate: () => raw({ type: "__clearCelebrate" }),
      closeFund: () => raw({ type: "__closeFund" }),
      requestAirdrop: () => {
        raw({ type: "__funding" });
        void transportRef.current?.post({ type: "airdrop" });
      },
      getClientId: () => transportRef.current?.getClientId() ?? null,
      notify: (text) => raw({ type: "__setToast", text }),
      markCompacting: () => raw({ type: "__compactStart" }),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stable: reads live state via
    // stateRef; raw/refs are stable, so the actions object must never be rebuilt.
  }, []);

  return (
    <StateContext.Provider value={state}>
      <ActionsContext.Provider value={actions}>{children}</ActionsContext.Provider>
    </StateContext.Provider>
  );
}

export function useStoreState(): State {
  const s = useContext(StateContext);
  if (!s) throw new Error("useStoreState must be used within StoreProvider");
  return s;
}

export function useStoreActions(): Actions {
  const a = useContext(ActionsContext);
  if (!a) throw new Error("useStoreActions must be used within StoreProvider");
  return a;
}

// Combined view for components that need both state and actions. Re-renders on state change
// (as it must); action-only components should prefer useStoreActions() to avoid that.
export function useStore(): Store {
  const state = useStoreState();
  const actions = useStoreActions();
  return { state, queueCount: state.queuePending, ...actions };
}
