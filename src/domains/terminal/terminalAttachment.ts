// Surface creation and web event registration can finish in either order.
// Repeated requests share a retry sequence until it succeeds or is cancelled.
export class TerminalAttachments {
  private listening = false;
  private pending = new Map<string, { timer?: ReturnType<typeof setTimeout> }>();

  constructor(
    private attach: (id: string) => Promise<void>,
    private failed: (id: string, error: unknown) => void,
  ) {}

  request = (id: string) => {
    if (this.pending.has(id)) return;
    this.pending.set(id, {});
    if (this.listening) this.start(id);
  };

  ready = () => {
    if (this.listening) return;
    this.listening = true;
    for (const id of this.pending.keys()) this.start(id);
  };

  retain(ids: ReadonlySet<string>) {
    for (const [id, job] of this.pending) {
      if (ids.has(id)) continue;
      clearTimeout(job.timer);
      this.pending.delete(id);
    }
  }

  private start(id: string) {
    const job = this.pending.get(id)!;
    const attempt = async (remaining: number, delay: number) => {
      if (this.pending.get(id) !== job) return;
      try {
        await this.attach(id);
      } catch (error) {
        if (this.pending.get(id) !== job) return;
        if (remaining > 0) {
          job.timer = setTimeout(() => void attempt(remaining - 1, delay * 2), delay);
          return;
        }
        this.failed(id, error);
      }
      if (this.pending.get(id) === job) this.pending.delete(id);
    };
    void attempt(4, 150);
  }
}
