export interface ChatRequest { readonly id: string; readonly controller: AbortController }

/** A stopped request still owns its conversation until its tools have finished. */
export class ChatRequests {
  private readonly requests = new Map<string, ChatRequest>();
  private readonly cancelled = new Map<string, number>();
  constructor(private readonly now = Date.now) {}
  private key(sessionId: string, id: string) { return `${sessionId}\0${id}`; }
  private prune(): void { for (const [key, at] of this.cancelled) if (this.now() - at > 60_000) this.cancelled.delete(key); }
  has(sessionId: string): boolean { return this.requests.has(sessionId); }
  start(sessionId: string, id: string): ChatRequest | null {
    if (this.has(sessionId)) return null;
    this.prune();
    const request = { id, controller: new AbortController() };
    const key = this.key(sessionId, id);
    if (this.cancelled.delete(key)) request.controller.abort();
    this.requests.set(sessionId, request); return request;
  }
  cancel(sessionId: string, id: string): "idle" | "mismatch" | "stopping" {
    const request = this.requests.get(sessionId);
    if (!request) {
      // Stop can reach the server before the initial POST has been accepted.
      this.prune(); this.cancelled.set(this.key(sessionId, id), this.now());
      while (this.cancelled.size > 128) this.cancelled.delete(this.cancelled.keys().next().value!);
      return "idle";
    }
    if (request.id !== id) return "mismatch";
    request.controller.abort(); return "stopping";
  }
  finish(sessionId: string, request: ChatRequest): void {
    if (this.requests.get(sessionId) === request) this.requests.delete(sessionId);
  }
}
