import { useStore } from "./state/store";
import { Splash } from "./onboarding/Splash";
import { ConnectClaude } from "./onboarding/ConnectClaude";
import { ConnectCodex } from "./onboarding/ConnectCodex";
import { ChatScreen } from "./chat/ChatScreen";
import { MarketScreen } from "./market/MarketScreen";
import { CompleteCelebration } from "./market/CompleteCelebration";
import { FundModal } from "./market/FundModal";
import { Sessions } from "./chat/Sessions";
import { TabBar } from "./shell/TabBar";
import { WelcomeTutorial } from "./unlock/WelcomeTutorial";
import { StarterTemplates } from "./unlock/StarterTemplates";
import { Alert } from "./Alert";
import { useVisualViewportVars, useKeyboardChrome, useIsDesktop } from "./layoutEffects";
import { useEffect, useRef, useState, type PointerEvent } from "react";
import { syncAgentService, notifyApproval, clearApprovalNotice, ensureBackgroundConsent, notifyTurnComplete } from "./platform/agentService";
import { useAutoOpenExternalUrl } from "./platform/useAutoOpenExternalUrl";
import { haptics } from "./haptics";

// Phase router. Entry is NEVER blocked: `init` drops a fresh user straight into a
// device-local guest chat. Everything is progressive from there — wallet, cloud storage
// and Market RPC live behind the unlock tutorial (UnlockProvider), and the engine
// (Claude/Codex) login is asked for by the locked composer only, so a user (or a store
// reviewer) with no engine account can still browse every tab and connect a wallet.
//   connecting   → opening SSE stream / sent `ready`, waiting for init|sessions
//   claudeAuth   → connect the Claude subscription; dismissable back to chat
//   codexAuth    → device-auth (open URL, enter code); dismissable back to chat
//   customAuth   → AI Connections endpoint form (custom has no account login); dismissable
//   chat         → runtime ready → the tab shell
export function App() {
  const { state, getClientId, send, closeMarket, clearCelebrate, dismissAuth } = useStore();
  useAutoOpenExternalUrl(state.googleLoginUrl);
  useVisualViewportVars();
  useKeyboardChrome();

  // Issue #53: a turn streaming OR a pending approval = active agent work. Keep the
  // Android foreground service (proot runtime) alive only while that's true and the user
  // enabled background exec; demote otherwise. No-op off the Android shell.
  const agentActive = state.typing || state.approvals.length > 0;
  useEffect(() => { syncAgentService(agentActive, getClientId()); }, [agentActive, getClientId]);

  // A real active -> idle transition means the turn ended. Native checks that the display is
  // still off before posting, and the helper checks the user's screen-off opt-in.
  const wasTyping = useRef(false);
  useEffect(() => {
    if (wasTyping.current && !state.typing && state.approvals.length === 0) {
      notifyTurnComplete(state.activeSessionId ?? "");
    }
    wasTyping.current = state.typing;
  }, [state.typing, state.approvals.length, state.activeSessionId]);

  // Default-on background exec: prompt once for battery-optimization exemption on launch.
  useEffect(() => { ensureBackgroundConsent(); }, []);

  // A pending approval → ask the shell to raise a notification. Fires per new top approval.
  // The shell ignores it when foreground UNLESS `force` is set — which it is when the
  // approval belongs to a session the user isn't currently viewing (chat-app style: the
  // other thread pings you, tapping jumps to it). Same-session foreground approvals stay
  // inline in the dock (force false → shell no-ops in foreground).
  const topApproval = state.approvals[0];
  useEffect(() => {
    if (!topApproval) return;
    // A question (AskUserQuestion) is handled differently from a yes/no approval: it can't be
    // answered from notification buttons (you pick an option), so the body is the question text
    // and the shell shows no Approve/Reject actions — just tap to open and answer inline.
    const isQuestion = topApproval.kind === "question";
    const body = isQuestion
      ? (topApproval.questions?.map((q) => q.question).join("\n") ?? "")
      : (topApproval.command || topApproval.plan || topApproval.diff || topApproval.file || "");
    const force = !!topApproval.sessionId && topApproval.sessionId !== state.activeSessionId;
    notifyApproval(topApproval.id, topApproval.title, getClientId(), body, topApproval.sessionId ?? "", force, isQuestion);
  }, [topApproval?.id, topApproval?.title, state.activeSessionId, getClientId]);

  // Chat-app dismissal: once you're viewing the chat the top approval belongs to (it now
  // shows inline), or no approval is pending, drop its notification — it's redundant.
  useEffect(() => {
    const viewingIt = !!topApproval?.sessionId && topApproval.sessionId === state.activeSessionId;
    if (!topApproval || viewingIt) clearApprovalNotice();
  }, [topApproval?.id, topApproval?.sessionId, state.activeSessionId]);

  // Native notification tap → jump to that chat (deep link). The shell calls
  // window.__agentnetOpenSession(id); if React hasn't registered it yet (cold start) the
  // shell parks the id on window.__agentnetPendingSession and we drain it on mount.
  useEffect(() => {
    const openSession = (sessionId: string) => {
      if (!sessionId) return;
      closeMarket();              // leave any market/agent overlay so the chat is visible
      send({ type: "open", sessionId });
    };
    (window as unknown as { __agentnetOpenSession?: (id: string) => void }).__agentnetOpenSession = openSession;
    const w = window as unknown as { __agentnetPendingSession?: string };
    if (w.__agentnetPendingSession) { const id = w.__agentnetPendingSession; w.__agentnetPendingSession = undefined; openSession(id); }
    return () => { delete (window as unknown as { __agentnetOpenSession?: unknown }).__agentnetOpenSession; };
  }, [send, closeMarket]);

  // A skill bought/published by the agent mid-chat must celebrate at the app root: the
  // market sub-screens that used to own these overlays aren't mounted during a chat, so
  // the buzz + burst never fired. Buy rides the store's transient `buyCelebrate` flag;
  // publish fires once per new successful `publishResult`.
  const [publishCelebrate, setPublishCelebrate] = useState(false);
  const celebratedPublish = useRef<unknown>(null);
  useEffect(() => {
    const r = state.publishResult;
    if (r?.ok && r !== celebratedPublish.current) {
      celebratedPublish.current = r;
      setPublishCelebrate(true);
    } else if (r && !r.ok && r !== celebratedPublish.current) {
      celebratedPublish.current = r;
      haptics.error();
    }
  }, [state.publishResult]);

  // Registering a repo as verified work celebrates with the same COMPLETE plaque as buy/publish,
  // fired once per new successful workRepoResult (so it shows even if the profile sheet closed).
  const [repoCelebrate, setRepoCelebrate] = useState(false);
  const celebratedRepo = useRef<unknown>(null);
  useEffect(() => {
    const r = state.workRepoResult;
    if (r?.ok && r !== celebratedRepo.current) {
      celebratedRepo.current = r;
      setRepoCelebrate(true);
    } else if (r && !r.ok && r !== celebratedRepo.current) {
      celebratedRepo.current = r;
      haptics.error();
    }
  }, [state.workRepoResult]);

  // A failed buy has no celebration plaque; give it the shared error buzz, once per new failure.
  const buzzedBuyError = useRef<unknown>(null);
  useEffect(() => {
    const e = state.lastBuyError;
    if (e && e !== buzzedBuyError.current) {
      buzzedBuyError.current = e;
      haptics.error();
    }
  }, [state.lastBuyError]);

  return (
    <>
      <div className="app-viewport">
        {state.phase === "localAuth" && (
          <div className="flex min-h-full flex-col items-center justify-center gap-4 p-8 text-center">
            <h1 className="an-term-mono text-xl font-bold">Reopen AgentNet</h1>
            <p className="max-w-md text-sm" style={{ color: "var(--an-fg-mute)" }}>
              This window needs a private launch link. Reopen the desktop or Android app.
              If you started AgentNet in a terminal, use the launch link file shown there.
            </p>
          </div>
        )}
        {(state.phase === "connecting" || state.phase === "restoring") && <Splash />}
        {state.phase === "claudeAuth" && <ConnectClaude />}
        {state.phase === "codexAuth" && <ConnectCodex />}
        {/* custom engine's "sign-in" is the AI Connections endpoint form, so the phase
            mounts Sessions straight on that screen instead of a device-auth flow. */}
        {state.phase === "customAuth" && <Sessions onClose={dismissAuth} initialMode="engines" />}
        {state.phase === "chat" && <TabShell />}
      </div>
      <Alert />
      {/* First-boot intro: self-gates to a wallet-less new user on the chat screen. */}
      <WelcomeTutorial />
      {/* Starter templates: self-gates to a fresh user who just connected an engine (post-welcome). */}
      <StarterTemplates />
      {state.buyCelebrate && <CompleteCelebration label={state.buyCelebrateLabel ?? "SKILL PURCHASED"} card={state.marketDetail?.card} onDone={clearCelebrate} flicker />}
      {state.fundOpen && <FundModal />}
      {publishCelebrate && <CompleteCelebration label={state.publishKind === "workflow" ? "WORKFLOW BUILT" : "SKILL CREATED"} onDone={() => setPublishCelebrate(false)} />}
      {repoCelebrate && <CompleteCelebration label="GITHUB REGISTERED" onDone={() => setRepoCelebrate(false)} />}
    </>
  );
}

// The value-first shell from issue #118 as a horizontal pager:
// Chat · Skills · Rank · Market. A single floating bar slides its highlight as you
// swipe between pages. Chat stays mounted (composer draft + scroll survive); the market
// machine mounts only for the active page (it shares one store, so multiple live copies
// would fight). Chat history lives in a left push-reveal drawer, opened by a right swipe
// from Chat (page 0) — every other horizontal swipe pages between tabs.
const LAST = 3; // Chat(0) Skills(1) Rank(2) Market(3)

function TabShell() {
  const { state, send } = useStore();
  const [idx, setIdx] = useState(0);
  useEffect(() => { if (state.composerPrefill !== null) setIdx(0); }, [state.composerPrefill]);
  // Faint tick whenever the pager lands on a different tab (tap or swipe).
  const prevIdx = useRef(0);
  useEffect(() => {
    if (idx !== prevIdx.current) {
      prevIdx.current = idx;
      haptics.tick();
    }
  }, [idx]);
  const [pageDrag, setPageDrag] = useState(0);
  const [paging, setPaging] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerDrag, setDrawerDrag] = useState(0);
  const [drawerDragging, setDrawerDragging] = useState(false);
  const drag = useRef<{ id: number; startX: number; startY: number; dx: number; locked: boolean; mode: "drawer" | "page" | null; fromDrawer: boolean } | null>(null);

  const vw = typeof window === "undefined" ? 360 : window.innerWidth;
  const drawerWidth = Math.min(vw * 0.86, 352);

  // Light haptic when the chat drawer opens or slides back into place.
  function changeDrawer(open: boolean) {
    if (drawerOpen !== open) haptics.tap();
    setDrawerOpen(open);
  }

  function onSwipeStart(e: PointerEvent<HTMLDivElement>, fromDrawer: boolean) {
    if (e.pointerType === "mouse") return;
    // Never start a horizontal gesture from a text field; everything else (incl. buttons
    // and cards) may still be swiped — the movement lock keeps taps tapping.
    if (e.target instanceof Element && e.target.closest("input, textarea, select, [data-no-swipe]")) return;
    drag.current = { id: e.pointerId, startX: e.clientX, startY: e.clientY, dx: 0, locked: false, mode: null, fromDrawer };
  }

  function onSwipeMove(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const rawDx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.locked && Math.abs(rawDx) < 8 && Math.abs(dy) < 8) return;
    // Decide horizontal vs vertical. Bias toward horizontal for the drawer-close gesture
    // (over the scrollable menu) so a left swipe anywhere shuts it.
    const drawerCtx = drawerOpen || d.fromDrawer;
    if (!d.locked && Math.abs(dy) > Math.abs(rawDx) * (drawerCtx ? 1.4 : 1)) {
      drag.current = null;
      return;
    }
    if (!d.locked) {
      d.locked = true;
      // drawer = open/close the history sidebar; page = move between tabs.
      if (drawerCtx) d.mode = "drawer";
      else if (idx === 0 && rawDx > 0) d.mode = "drawer"; // right swipe from Chat opens it
      else d.mode = "page";
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* some WebViews can't capture here */ }
    }
    if (d.mode === "drawer") {
      const closing = drawerOpen;
      const dx = closing ? Math.min(0, rawDx) : Math.max(0, rawDx);
      d.dx = Math.max(-drawerWidth, Math.min(drawerWidth, dx));
      setDrawerDragging(true);
      setDrawerDrag(d.dx);
    } else {
      // Rubber-band past the two ends (can't page left of Chat or right of Market).
      let p = rawDx;
      if ((rawDx < 0 && idx >= LAST) || (rawDx > 0 && idx <= 0)) p = rawDx * 0.3;
      d.dx = p;
      setPaging(true);
      setPageDrag(p);
    }
    e.preventDefault();
  }

  function onSwipeEnd(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    if (d.locked && d.mode === "drawer") {
      // Easy commit both ways: a slight push (~20%) opens, a slight pull-back (~20%) closes.
      const finalProgress = drawerOpen
        ? Math.max(0, Math.min(1, 1 + d.dx / drawerWidth))
        : Math.max(0, Math.min(1, d.dx / drawerWidth));
      changeDrawer(drawerOpen ? finalProgress > 0.8 : finalProgress > 0.2);
    } else if (d.locked && d.mode === "page") {
      const threshold = vw * 0.22;
      if (d.dx <= -threshold && idx < LAST) setIdx(idx + 1);
      else if (d.dx >= threshold && idx > 0) setIdx(idx - 1);
    }
    drag.current = null;
    setDrawerDragging(false);
    setDrawerDrag(0);
    setPaging(false);
    setPageDrag(0);
  }

  const drawerVisible = drawerOpen || drawerDragging;
  const drawerProgress = drawerOpen
    ? Math.max(0, Math.min(1, 1 + drawerDrag / drawerWidth))
    : Math.max(0, Math.min(1, drawerDrag / drawerWidth));

  // Drawer push: the whole surface slides right (no shrink/rounding — reads as a panel).
  // On desktop the drawer OVERLAYS instead (index.css raises it above the surface):
  // pushing a full-width desktop surface would shove the content area off the window.
  const desktop = useIsDesktop();
  const surfaceTx = desktop ? 0 : drawerProgress * drawerWidth;
  // Pager: the 400%-wide track sits at -idx*25%, plus the live drag offset.
  const tabPosition = Math.max(0, Math.min(LAST, idx - pageDrag / vw));
  const goToTab = (i: number) => { setIdx(i); changeDrawer(false); };

  return (
    <div className="an-shell">
      {drawerVisible && (
        <div
          className="an-drawer-base"
          style={{ width: drawerWidth }}
          // Swiping the revealed menu back to the left closes it too (not just the card).
          onPointerDown={(e) => onSwipeStart(e, true)}
          onPointerMove={onSwipeMove}
          onPointerUp={onSwipeEnd}
          onPointerCancel={onSwipeEnd}
        >
          <Sessions
            embedded
            onClose={() => changeDrawer(false)}
            onOpenAgent={() => {
              // Deep link to MY agent page: jump to the Agent tab, then open the self profile
              // (sent next tick so MarketScreen's mount effect — which clears any open profile —
              // has already run; the async getAgentProfile result lands after and shows my page).
              setIdx(2);
              changeDrawer(false);
              if (state.walletAddress) {
                const wallet = state.walletAddress;
                setTimeout(() => send({ type: "getAgentProfile", wallet }), 0);
              }
            }}
          />
        </div>
      )}

      <div
        className={`an-app-surface${drawerVisible ? " is-open" : ""}`}
        style={{
          transform: `translate3d(${surfaceTx}px, 0, 0)`,
          transition: drawerDragging ? "none" : undefined,
        }}
        onPointerDown={(e) => onSwipeStart(e, false)}
        onPointerMove={onSwipeMove}
        onPointerUp={onSwipeEnd}
        onPointerCancel={onSwipeEnd}
      >
        <div className="an-shell-panels">
          <div
            className="an-pager-track"
            style={{
              transform: `translate3d(calc(${-idx} * 25% + ${pageDrag}px), 0, 0)`,
              transition: paging ? "none" : "transform var(--dur-screen) var(--ease-emphasized-decelerate)",
            }}
          >
            {/* Chat — always mounted so its draft + scroll survive paging. */}
            <div className="an-page">
              <ChatScreen onOpenDrawer={() => changeDrawer(true)} />
            </div>
            <MarketPage marketTab="skills" active={idx === 1} onGoMarket={() => setIdx(3)} />
            <MarketPage marketTab="profile" active={idx === 2} />
            <MarketPage marketTab="market" active={idx === 3} />
          </div>
        </div>

        <TabBar position={tabPosition} instant={paging} onChange={goToTab} />

        {drawerOpen && !drawerDragging && (
          <div
            className="an-surface-scrim"
            style={{ background: `rgba(0, 0, 0, ${0.3 * drawerProgress})` }}
            onClick={() => changeDrawer(false)}
          />
        )}
      </div>
    </div>
  );
}

// One pager cell for a market tab. Only the active cell mounts the (store-backed)
// MarketScreen; inactive cells show a light placeholder so the shared store isn't driven
// by three live copies at once. Bottom inset clears the floating tab bar.
function MarketPage({ marketTab, active, onGoMarket }: { marketTab: "skills" | "profile" | "market"; active: boolean; onGoMarket?: () => void }) {
  return (
    <div className="an-page">
      {active ? (
        <MarketScreen tab={marketTab} onGoMarket={onGoMarket} />
      ) : (
        <div className="flex h-full items-center justify-center bg-zinc-950">
          <span className="h-5 w-5 animate-spin rounded-full border-2 border-zinc-700 border-t-transparent" />
        </div>
      )}
    </div>
  );
}
