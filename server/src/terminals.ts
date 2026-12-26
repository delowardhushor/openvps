import { randomBytes } from 'node:crypto';
import type { Socket } from 'node:net';
import type { ServerResponse } from 'node:http';
import type { AgentClient } from './agent-client.ts';
import type { Audit } from './audit.ts';
import type { Sessions } from './auth/sessions.ts';
import type { IpAllowlist } from './auth/ip-allowlist.ts';
import { frame, INPUT, RESIZE, sizePayload } from './agent/terminal.ts';

interface Terminal {
  id: string;
  /** The sign-in session that opened it; only that one may use it. */
  sessionId: string;
  token: string;
  user: string;
  ip: string;
  socket: Socket;
  stream: ServerResponse | null;
  openedAt: number;
  activeAt: number;
  closed: boolean;
}

const CHECK_MS = 5_000;
const HEARTBEAT_MS = 25_000;
/** The page must start reading this soon after opening. */
const ATTACH_MS = 15_000;

/**
 * Terminals open in the panel: relays between the browser (server-sent events out, small POSTs
 * in) and the agent. Output is held in the socket until the browser starts reading. A timer
 * runs only while at least one terminal exists.
 */
export class TerminalService {
  private readonly agent: AgentClient;
  private readonly audit: Audit;
  private readonly sessions: Sessions;
  private readonly allowlist: IpAllowlist;
  private readonly idleMs: number;
  private readonly terminals = new Map<string, Terminal>();
  private timer: NodeJS.Timeout | null = null;
  private beat = 0;

  constructor(deps: { agent: AgentClient; audit: Audit; sessions: Sessions; allowlist: IpAllowlist; idleMinutes: number }) {
    this.allowlist = deps.allowlist;
    this.agent = deps.agent;
    this.audit = deps.audit;
    this.sessions = deps.sessions;
    this.idleMs = deps.idleMinutes * 60_000;
  }

  async open(who: { sessionId: string; token: string; user: string; ip: string }, cols: number, rows: number): Promise<string> {
    const socket = await this.agent.terminal({ action: 'terminal.open', params: { cols, rows } });
    const id = randomBytes(16).toString('hex');
    const t: Terminal = { ...who, id, socket, stream: null, openedAt: Date.now(), activeAt: Date.now(), closed: false };
    socket.on('error', () => this.close(id, 'connection lost'));
    socket.on('close', () => this.close(id, 'ended'));
    this.terminals.set(id, t);
    this.audit.record({ actor: who.user, ip: who.ip, action: 'terminal.open', outcome: 'success' });
    this.timer ??= setInterval(() => this.check(), CHECK_MS);
    this.timer.unref();
    return id;
  }

  private get(id: string, sessionId: string): Terminal | null {
    const t = this.terminals.get(id);
    return t && t.sessionId === sessionId ? t : null;
  }

  /** Start sending output to the browser. False if there is no such unused terminal. */
  attach(id: string, sessionId: string, res: ServerResponse): boolean {
    const t = this.get(id, sessionId);
    if (!t || t.stream) return false;
    t.stream = res;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      // Stops Nginx (the panel's own domain) from holding output back.
      'X-Accel-Buffering': 'no',
      Connection: 'close',
    });
    res.write(': open\n\n');
    t.socket.on('data', (d: Buffer) => {
      t.activeAt = Date.now();
      // A slow browser slows the program down instead of filling the panel's memory.
      if (!res.write(`data: ${d.toString('base64')}\n\n`)) {
        t.socket.pause();
        res.once('drain', () => t.socket.resume());
      }
    });
    res.on('close', () => this.close(id, 'browser disconnected'));
    t.socket.resume();
    return true;
  }

  input(id: string, sessionId: string, data: Buffer): boolean {
    const t = this.get(id, sessionId);
    if (!t) return false;
    t.activeAt = Date.now();
    t.socket.write(frame(INPUT, data));
    return true;
  }

  resize(id: string, sessionId: string, cols: number, rows: number): boolean {
    const t = this.get(id, sessionId);
    if (!t) return false;
    t.socket.write(frame(RESIZE, sizePayload(cols, rows)));
    return true;
  }

  closeOwn(id: string, sessionId: string): boolean {
    if (!this.get(id, sessionId)) return false;
    this.close(id, 'closed by user');
    return true;
  }

  private close(id: string, reason: string): void {
    const t = this.terminals.get(id);
    if (!t || t.closed) return;
    t.closed = true;
    this.terminals.delete(id);
    t.socket.destroy();
    if (t.stream && !t.stream.writableEnded) t.stream.end(`event: exit\ndata: ${reason}\n\n`);
    this.audit.record({ actor: t.user, ip: t.ip, action: 'terminal.close', outcome: 'success', details: { reason, seconds: Math.round((Date.now() - t.openedAt) / 1000) } });
    if (!this.terminals.size && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private check(): void {
    const now = Date.now();
    const heartbeat = now - this.beat >= HEARTBEAT_MS;
    if (heartbeat) this.beat = now;
    for (const t of [...this.terminals.values()]) {
      // Signing out, revoking the session or letting it expire closes its terminals. Looking
      // at the terminal is not activity, so the panel's own idle timeout does not count here.
      if (!this.sessions.exists(t.token)) this.close(t.id, 'signed out');
      else if (!this.allowlist.allows(t.ip)) this.close(t.id, 'address no longer allowed');
      else if (now - t.activeAt > this.idleMs) this.close(t.id, 'idle');
      else if (!t.stream && now - t.openedAt > ATTACH_MS) this.close(t.id, 'never used');
      else if (heartbeat && t.stream) t.stream.write(': ping\n\n');
    }
  }

  closeAll(): void {
    for (const id of [...this.terminals.keys()]) this.close(id, 'panel stopped');
  }
}
