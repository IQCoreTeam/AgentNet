// Authenticated HTTP-RPC + SSE. The private launch capability stays in this
// origin's sessionStorage and Authorization headers, never cookies or API URLs.
import type { ClientMessage, ServerMessage } from "./protocol";

type Listener = (msg: ServerMessage) => void;

export class Transport {
  private clientId: string | null = null;
  private lastEventId = 0;
  private stream: AbortController | null = null;
  private capability: string | null = null;
  private listeners = new Set<Listener>();
  private closed = true;
  private lifecycle = 0;
  private retryDelay = 1000;

  getClientId(): string | null { return this.clientId; }

  onEvent(cb: Listener): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  open(): void {
    if (!this.closed) return;
    this.closed = false;
    this.lifecycle++;
    void this.bootstrap();
  }

  private async bootstrap(): Promise<void> {
    const lifecycle = this.lifecycle;
    const fragment = new URLSearchParams(window.location.hash.slice(1));
    const capability = fragment.get("agentnet_session");
    if (capability) {
      fragment.delete("agentnet_session");
      const url = new URL(window.location.href);
      url.hash = fragment.toString();
      window.history.replaceState(null, "", url);
    }
    try {
      this.capability = capability;
      try {
        if (capability) window.sessionStorage.setItem("agentnet.localSession", capability);
        else this.capability = window.sessionStorage.getItem("agentnet.localSession");
      } catch { /* a private launch link still works when storage is unavailable */ }
      if (!this.capability) { this.unauthorized(); return; }
      const response = await fetch("/session", {
        headers: { authorization: `Bearer ${this.capability}` }, credentials: "omit",
      });
      if (lifecycle !== this.lifecycle) return;
      if (response.status !== 204) { this.unauthorized(); return; }
      if (!this.closed) void this.connect();
    } catch {
      if (lifecycle === this.lifecycle) this.unauthorized();
    }
  }

  // Connecting a wallet reopens the same transport with a fresh chat dispatcher.
  reopen(): void {
    this.stream?.abort();
    this.stream = null;
    this.clientId = null;
    this.lastEventId = 0;
    this.retryDelay = 1000;
    void this.connect();
  }

  async post(msg: ClientMessage): Promise<void> {
    if (this.closed) return;
    if (!this.clientId && !await this.waitForId()) return;
    if (!this.clientId || this.closed) return;
    const response = await fetch(`/rpc?client=${encodeURIComponent(this.clientId)}`, {
      method: "POST", credentials: "omit",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.capability}` },
      body: JSON.stringify(msg),
    });
    if (response.status === 401 || response.status === 403) this.unauthorized();
  }

  close(): void {
    this.closed = true;
    this.lifecycle++;
    this.stream?.abort();
    this.stream = null;
  }

  private unauthorized(): void {
    this.close();
    this.clientId = null;
    for (const cb of this.listeners) cb({ type: "localAuthRequired" });
  }

  private async connect(): Promise<void> {
    if (this.closed || !this.capability) return;
    const q = this.clientId
      ? `?client=${encodeURIComponent(this.clientId)}&cursor=${this.lastEventId}` : "";
    const controller = new AbortController();
    this.stream = controller;
    try {
      const response = await fetch(`/events${q}`, {
        headers: { authorization: `Bearer ${this.capability}` },
        credentials: "omit", signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) { this.unauthorized(); return; }
      if (!response.ok || !response.body) throw new Error("Local event stream unavailable");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let pending = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true });
        let boundary: RegExpExecArray | null;
        while ((boundary = /\r?\n\r?\n/.exec(pending))) {
          const frame = pending.slice(0, boundary.index);
          pending = pending.slice(boundary.index + boundary[0].length);
          this.receiveFrame(frame);
        }
      }
    } catch {
      // Transient drops use the same bounded backoff as the previous EventSource.
    } finally {
      if (this.stream !== controller || this.closed) return;
      this.stream = null;
      const delay = this.retryDelay;
      this.retryDelay = Math.min(this.retryDelay * 2, 30_000);
      setTimeout(() => { if (!this.closed) void this.connect(); }, delay);
    }
  }

  private receiveFrame(frame: string): void {
    const lines = frame.split(/\r?\n/);
    const data = lines.filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).replace(/^ /, "")).join("\n");
    if (!data) return;
    let msg: ServerMessage;
    try { msg = JSON.parse(data); } catch { return; }
    if (lines.some(line => line === "event: client")) {
      this.clientId = (msg as unknown as { client: string }).client;
      this.retryDelay = 1000;
      return;
    }
    const id = lines.find(line => line.startsWith("id:"));
    if (id) this.lastEventId = Number(id.slice(3).trim()) || this.lastEventId;
    for (const cb of this.listeners) cb(msg);
  }

  private waitForId(): Promise<boolean> {
    return new Promise(resolve => {
      let waited = 0;
      const tick = () => {
        if (this.clientId) resolve(true);
        else if (this.closed || waited >= 10_000) resolve(false);
        else { waited += 50; setTimeout(tick, 50); }
      };
      tick();
    });
  }
}
