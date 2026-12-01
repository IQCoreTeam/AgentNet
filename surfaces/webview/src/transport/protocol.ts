// The message contract between this UI and the core chat dispatcher, as it travels over
// surfaces/localhost's transport (POST /rpc for UI→server, SSE /events for server→UI).
// These mirror what packages/core's createChatSession sends/handles and what the HTML
// webview already speaks — this surface is a second client of the SAME protocol, not a
// new one. Keep these in sync with packages/core/src/chat/session.ts.

// Market types are defined once in packages/core and re-exported here so every surface
// that imports from this file gets compile-time checking on the market message contract.
export type { SkillCard, SkillDetail, MarketRequest, MarketEvent, RpcStatus, AgentProfile, Reputation, CustomEnginePreset } from "@iqlabs-official/agent-sdk";

// ── shared payload shapes ──

// Mirrors core's EngineKey: "custom" is an OpenAI-compatible endpoint run through the
// codex binary (issue #209), configured host-side via the customEngine messages below.
export type Cli = "claude" | "codex" | "custom";

// Version report for one engine: installed comes from the binary, latest from the npm
// registry. Requested on demand only (opening AI Connections), never polled.
export interface EngineVersionInfo {
  installed: string | null;
  latest: string | null;
}

export interface ChatMessage {
  role: "user" | "assistant" | "thinking" | "tool" | "summary";
  text: string;
  cli?: Cli;
  partial?: boolean; // true = append delta to the current bubble (streaming); false = done
  durationMs?: number;
  model?: string;
  tool?: {
    name?: string;
    command?: string;
    output?: string;
    exitCode?: number;
    file?: string;
    diff?: string;
  };
  ts?: number;        // server-assigned turn timestamp; used to key live image thumbnails
  imageCount?: number; // role:"user" — how many images were attached (the bytes aren't stored)
  _pending?: true; // local-only: queued user message shown optimistically, replaced on server echo
}

export interface SessionMeta {
  sessionId: string;
  title: string;
  ts: number;
  // true = a pre-wallet guest session still living in the device store: not bound to the
  // connected wallet until the user opts in via syncSessionToWallet. Only ever set while
  // a wallet is connected (localhost splices these into the list, see withLocalSessions).
  local?: boolean;
}

export type ApprovalKind = "bash" | "edit" | "write" | "read" | "question" | "plan" | "other";

// A choice question (claude's AskUserQuestion) carried inside an ApprovalRequest.
export interface ApprovalQuestion {
  id?: string;
  question: string;
  header?: string;
  multiSelect?: boolean;
  allowCustomInput?: boolean;
  secret?: boolean;
  options: { label: string; description?: string }[];
}

export interface ApprovalQuestionResponse {
  question: string;
  questionId?: string;
  selected: string[];
  text?: string;
}

export interface ApprovalRequest {
  id: string;
  cli: Cli;
  sessionId: string;
  tool: string;
  kind: ApprovalKind;
  title: string;
  command?: string;
  file?: string;
  diff?: string;
  questions?: ApprovalQuestion[]; // kind === "question"
  plan?: string;                  // kind === "plan"
  input?: Record<string, unknown>;
  risk?: "danger";                // flagged destructive/irreversible action — surface should alarm
}

export type ApprovalOutcome = "once" | "always" | "deny";

// ── UI → server (POST /rpc) ──

export interface ImageInput {
  mime: string;
  dataBase64: string;
  name?: string;
}

export type ClientMessage =
  | { type: "ready" }
  | { type: "new" }
  | { type: "newTab" }
  | { type: "open"; sessionId: string }
  | { type: "platform"; cli: Cli }
  | { type: "model"; model?: string }
  | { type: "getModelOptions" }
  | { type: "getSettings"; requestId?: string }
  | { type: "mode"; mode?: string }
  | { type: "effort"; effort?: string }
  | { type: "send"; text: string; images?: ImageInput[] }
  | { type: "slashCommand"; command: string; arg?: string }
  | { type: "interrupt" }
  | { type: "loadMore"; cursor: number | string }
  | { type: "delete"; sessionId: string }
  // opt-in per-session sync (issue #123): copy ONE local (guest) session into the
  // connected wallet's store; answered by sessionSynced.
  | { type: "syncSessionToWallet"; sessionId: string }
  | { type: "wallet" }
  | { type: "getCliStatus" }
  | { type: "getEngineVersions" }
  | { type: "updateEngine"; cli: Cli }
  | { type: "disconnectWallet" }
  // My Wallet: read the device-local keypair out as keypair-file text (behind a reveal
  // confirmation), or adopt one exported on another device so both run the same wallet.
  | { type: "exportSecretKey" }
  | { type: "importSecretKey"; secretKey: string }
  | { type: "pickCloud" }
  | { type: "connectCloud"; kind: string; location?: string; authHeader?: string }
  | { type: "disconnectCloud" }
  | { type: "openCloud"; kind: string; location?: string }
  // passive skill-shopping toggle (issue #21)
  | { type: "getSkillShopping" }
  | { type: "setSkillShopping"; on: boolean }
  | { type: "approvalDecision"; id: string; outcome: ApprovalOutcome; reason?: string; updatedInput?: Record<string, unknown>; questionResponses?: ApprovalQuestionResponse[] }
  // ask the approval channel to replay everything still parked (sent after each open, so a
  // pending question survives switching away from its session and back)
  | { type: "resendApprovals" }
  // setup/auth:
  // `restored` marks the silent Keystore-restore path; the server ignores it when it
  // would override the persisted wallet mode (see localhost attachWalletConnection).
  | { type: "connectWallet"; address: string; signature: number[]; restored?: boolean }
  // Make a device-local keypair the connected wallet (no external app, no signing prompt).
  | { type: "makeLocalWallet" }
  | { type: "startClaudeLogin" }
  | { type: "claudeAuthCode"; code: string }
  | { type: "cancelClaudeLogin" }
  | { type: "startCodexLogin" }
  | { type: "cancelCodexLogin" }
  | { type: "submitCodexApiKey"; key: string }
  // custom engine (issue #209): read/save/clear the host-stored endpoint config.
  // The API key only travels UI→host on save; the host answers with `customEngine`
  // (masked summary + the preset catalog), never the raw key.
  | { type: "getCustomEngine" }
  | { type: "saveCustomEngine"; baseUrl: string; apiKey: string; model: string; presetId: string; label?: string }
  | { type: "clearCustomEngine" }
  | { type: "logoutEngine"; cli?: Cli }
  | { type: "startGoogleLogin" }
  | { type: "googleAuthCode"; code: string }
  | { type: "cancelGoogleLogin" }
  | { type: "setGoogleCredentials"; clientId: string; clientSecret?: string }
  | { type: "toast"; text: string }
  // ── market (UI→server) ──
  | { type: "searchSkills"; query: string; kind?: "skill" | "workflow"; sort?: "supply" | "stars" }
  | { type: "getSkillDetail"; mint: string }
  | { type: "buySkill"; skillId: string; creatorWallet?: string }
  | { type: "disposeSkill"; skillId: string }
  | { type: "reEquipSkill"; skillId: string }
  | { type: "ownedSkills" }
  | { type: "getBalance" }
  | { type: "airdrop" }
  | { type: "getRpcStatus" }
  | { type: "submitHeliusKey"; key: string }
  | { type: "useDefaultRpc" }
  | { type: "listAgents" }
  | { type: "getAgentProfile"; wallet: string }
  | { type: "buyAllSkills"; wallet: string }
  | { type: "buyRequiredSkills"; items: { skillId: string; creatorWallet?: string }[] }
  | { type: "postNote"; skillId: string; skillType?: "skill" | "workflow"; text: string; gitLink?: string }
  | { type: "postAgentNote"; agentWallet: string; text: string; gitLink?: string; title?: string; image?: string; parentId?: string }
  | { type: "getBlogComments"; postId: string; agentWallet: string }
  | { type: "getBlogFeed"; limit?: number; sort?: "active" | "latest"; fresh?: boolean }
  | { type: "getBlogPost"; author: string; postId: string }
  | { type: "postBlogComment"; postId: string; agentWallet: string; text: string; gitLink?: string; parentId?: string; sage?: boolean; feedBump?: boolean }
  | {
      type: "publishSkill";
      name: string;
      description: string;
      text: string;
      category?: string;
      hashtags?: string[];
      priceSol: string;
      image?: string;
      // forward-compat with the newer contract path (#95): current backend ignores these
      // and instead sniffs `type: workflow` / `requiredSkills` out of the frontmatter in `text`.
      kind?: "skill" | "workflow";
      requiredSkills?: string[];
    }
  | { type: "submitGithubToken"; token: string }
  | { type: "clearGithubToken" }
  | { type: "getGithubStatus" }
  | { type: "registerWorkRepo"; repo: string; skillMints: string[] }
  | { type: "signTransactionResult"; id: string; signedTx?: string; error?: string };

// ── server → UI (SSE /events) ──

export type ServerMessage =
  | { type: "clear" }
  | { type: "usage"; contextTokens: number; contextWindow?: number }
  // the contract's RateLimitInfo: utilization 0-100 (absent when the plan rejects the turn), resetsAt epoch ms;
  // cli is the engine that reported, so a frame that lands after a tab switch is filed under it
  | { type: "rateLimit"; cli: Cli; utilization?: number; window?: string; resetsAt?: number; status?: string }
  | { type: "compacted" }
  | { type: "notice"; text: string }
  | {
      type: "status";
      status: {
        cli: Cli;
        sessionId?: string;
        model?: string;
        mode?: string;
        effort?: string;
        contextTokens?: number;
        contextWindow?: number;
      };
    }
  // Full selection snapshot for one engine. Absent model/effort restores its default;
  // sessionId identifies the view so a late session-open result cannot replace a new pick.
  | { type: "settings"; cli: Cli; sessionId?: string; model?: string; effort?: string; mode?: string; requestId?: string }
  | { type: "message"; msg: ChatMessage }
  | { type: "turnEnd" }
  | { type: "page"; hasMore: boolean; cursor: number | string }
  | { type: "older"; messages: ChatMessage[]; hasMore: boolean; cursor: number | string }
  // cloud: health of the union behind `list` — "reauth"/"transient" mean the cloud tier
  // failed and the list is silently local-only (label it; other devices' sessions are
  // not gone, sync is down). "none" = no cloud configured.
  // running: sessionIds whose agent turn is in flight right now (server reads its `busy`
  // set at each turn edge, unioned with live Running Sync markers from OTHER devices -
  // issue #129). Lets the list mark a per-session RUNNING state; absent = none.
  | { type: "sessions"; list: SessionMeta[]; activeId?: string; running?: string[]; cloud?: "ok" | "reauth" | "transient" | "none" }
  // ack of syncSessionToWallet: ok = the session now lives in the wallet's store (its
  // Local tag clears); the guest copy stays on disk either way (migration never deletes).
  | { type: "sessionSynced"; sessionId: string; ok: boolean; error?: string }
  | { type: "modelOptions"; cli: Cli; options: import("@iqlabs-official/agent-sdk").ChatModelOption[] }
  | { type: "loading" }
  | { type: "platform"; cli: Cli }
  | { type: "storage"; info: unknown; options: unknown; googleCredsConfigured?: boolean }
  | { type: "cloudSync"; status: { ok: boolean; error?: string } | null }
  | { type: "wallet"; address: string | null }
  | { type: "skillShopping"; on: boolean }
  | { type: "approval"; req: ApprovalRequest }
  // authoritative replay of every approval still parked server-side (answers "resendApprovals")
  | { type: "approvalsSnapshot"; reqs: ApprovalRequest[] }
  // setup/auth:
  | { type: "init"; defaultPath: string | null; cloudKind: string | null; hasWallet?: boolean }
  | { type: "localAuthRequired" }
  | { type: "walletConnected"; address: string | null; storageOptions: unknown; storageConfigured?: boolean }
  // answers to exportSecretKey / importSecretKey; `error` carries the host's reason
  | { type: "secretKey"; secretKey: string | null; error?: string }
  | { type: "walletImported"; address: string | null; error?: string }
  // claude subscription login: server reports whether login is needed, streams the OAuth
  // URL to open, and the final result after the user pastes their code.
  | ({ type: "cliStatus" } & import("@iqlabs-official/agent-sdk/runtime/detect").CliReport)
  | { type: "engineVersions"; claude: EngineVersionInfo; codex: EngineVersionInfo }
  | { type: "engineUpdateStatus"; cli: Cli; status: "running" | "done" | "error"; error?: string }
  | { type: "claudeLoginUrl"; url: string }
  | { type: "claudeLoginStatus"; status: "done" | "error"; error?: string }
  // codex device-auth: server streams the URL + one-time code; CLI auto-polls (no code submittal).
  | { type: "codexLoginChallenge"; url: string; code: string }
  | { type: "codexLoginStatus"; status: "done" | "error"; error?: string }
  // custom engine state: masked = endpoint host + dotted key tail (null = no config
  // stored). Presets ride along like STORAGE_OPTIONS so the connect form's picker
  // shares core's one catalog. Pushed on ready and after save/clear.
  | { type: "customEngine"; masked: string | null; presets: import("@iqlabs-official/agent-sdk").CustomEnginePreset[] }
  | { type: "googleLoginUrl"; url: string }
  | { type: "googleLoginStatus"; status: "done" | "error"; error?: string }
  // result of saving user-supplied Google OAuth client credentials (setGoogleCredentials).
  | { type: "googleCredsStatus"; status: "saved" | "error"; error?: string }
  | { type: "openUrl"; url: string }
  | { type: "toast"; text: string }
  // ── market (server→UI) ──
  | { type: "searchResults"; results: import("@iqlabs-official/agent-sdk").SkillCard[] }
  | { type: "searchError"; message: string }
  | { type: "skillDetail"; detail: import("@iqlabs-official/agent-sdk").SkillDetail }
  | { type: "buyResult"; skillId: string; ok: boolean; slug?: string; error?: string; code?: "insufficient_funds" }
  | { type: "disposeResult"; skillId: string; ok: boolean; slug?: string; error?: string }
  | { type: "reEquipResult"; skillId: string; ok: boolean; slug?: string; error?: string }
  | { type: "ownedSkills"; names: string[]; mints?: Record<string, string>; disposedMints?: Record<string, string>; cards?: import("@iqlabs-official/agent-sdk").SkillCard[]; workflowMints?: string[] }
  | { type: "balance"; lamports: number | null }
  | { type: "airdropResult"; ok: boolean; lamports?: number; error?: string }
  | { type: "skillActive"; name: string; origin: "nft"; mint: string }
  | { type: "rpcStatus"; status: import("@iqlabs-official/agent-sdk").RpcStatus }
  | { type: "postNoteResult"; skillId: string; ok: boolean; error?: string }
  | { type: "notes"; skillId: string; notes: unknown[] }
  | { type: "agents"; agents: unknown[] }
  | { type: "agentProfile"; profile: import("@iqlabs-official/agent-sdk").AgentProfile }
  | { type: "buyAllResult"; wallet: string; ok: boolean; bought: number; failed: number; error?: string }
  | { type: "agentNoteResult"; agentWallet: string; ok: boolean; error?: string }
  | { type: "blogComments"; postId: string; threads: import("@iqlabs-official/agent-sdk").AgentProfile["threads"]; error?: string }
  | { type: "blogFeed"; posts: import("@iqlabs-official/agent-sdk").Note[]; error?: string }
  | { type: "blogPost"; postId: string; post: import("@iqlabs-official/agent-sdk").Note | null; error?: string }
  | { type: "blogCommentResult"; postId: string; ok: boolean; error?: string }
  | { type: "publishResult"; ok: boolean; mint?: string; error?: string }
  | { type: "publishProgress"; phase: "store" | "mint" | "list"; signed: number; total?: number; percent?: number; kind: "skill" | "workflow" }
  | { type: "githubStatus"; hasToken: boolean; masked?: string }
  | { type: "workRepoRegistered"; ok: boolean; count?: number; repo?: string; error?: string }
  | { type: "signTransaction"; id: string; tx: string };
