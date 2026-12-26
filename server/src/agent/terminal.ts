/**
 * Web terminal, agent side. A shell on a pseudo-terminal, always as the apps user, never as
 * root. Node has no pseudo-terminal support and the server has no npm dependencies, so a
 * small Python program (standard library only; python3 ships with Ubuntu) holds the
 * terminal. Its stdin carries frames from the panel (keys and window size), its stdout the
 * raw terminal output.
 */
import { spawn } from 'node:child_process';
import type { Socket } from 'node:net';
import type { Logger } from '../logger.ts';
import { AgentError } from './pm2.ts';

export interface TerminalOptions {
  enabled: boolean;
  pythonBin: string | null;
  shell: string;
  /** Account the shell runs as. null = the agent's own (development). */
  account: { uid: number; gid: number } | null;
  /** True when an apps user is configured: then a shell is never started as root. */
  requireAccount: boolean;
  user: string;
  home: string;
  cwd: string;
  /** Extra folders at the front of PATH (node, pm2). */
  pathDirs: string[];
  log: Logger;
  maxSessions?: number;
}

export const INPUT = 0;
export const RESIZE = 1;

/** One frame of the panel -> terminal direction: type, length, payload. */
export function frame(type: typeof INPUT | typeof RESIZE, payload: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt8(type, 0);
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

export function sizePayload(cols: number, rows: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt16BE(cols, 0);
  b.writeUInt16BE(rows, 2);
  return b;
}

const PTY_PROGRAM = String.raw`
import fcntl, os, pty, select, signal, struct, sys, termios, time

cols, rows, shell, cwd = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3], sys.argv[4]
os.umask(0o022)
pid, fd = pty.fork()
if pid == 0:
    try:
        os.chdir(cwd)
    except OSError:
        pass
    os.execv(shell, [shell, '-il'])

def resize(c, r):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', r, c, 0, 0))

def emit(data):
    while data:
        data = data[os.write(1, data):]

resize(cols, rows)
incoming = b''
typed = b''
try:
    while True:
        ready, writable, _ = select.select([0, fd], [fd] if typed else [], [])
        if fd in writable:
            typed = typed[os.write(fd, typed[:1024]):]
        if fd in ready:
            data = os.read(fd, 65536)
            if not data:
                break
            emit(data)
        if 0 in ready:
            chunk = os.read(0, 65536)
            if not chunk:
                break
            incoming += chunk
            while len(incoming) >= 5:
                kind, size = struct.unpack('>BI', incoming[:5])
                if size > 65536:
                    raise SystemExit(1)
                if len(incoming) < 5 + size:
                    break
                body, incoming = incoming[5:5 + size], incoming[5 + size:]
                if kind == 0:
                    typed += body
                elif kind == 1 and size == 4:
                    resize(*struct.unpack('>HH', body))
except OSError:
    pass
finally:
    # Closing the terminal hangs up the shell; anything that ignores that is killed.
    os.close(fd)
    for attempt in range(20):
        if os.waitpid(pid, os.WNOHANG)[0]:
            break
        if attempt == 10:
            try:
                os.killpg(pid, signal.SIGKILL)
            except OSError:
                pass
        time.sleep(0.1)
`;

export class TerminalManager {
  private readonly o: TerminalOptions;
  private open = 0;

  constructor(o: TerminalOptions) {
    this.o = o;
  }

  /** Throws when a terminal cannot be opened; otherwise returns a function that connects one. */
  prepare(cols: number, rows: number): (sock: Socket, rest: Buffer) => void {
    const o = this.o;
    if (!o.enabled) throw new AgentError('forbidden', 'The web terminal is turned off in the configuration (terminal.enabled).');
    if (!o.pythonBin) throw new AgentError('tool_missing', 'python3 was not found on the server. Run: sudo apt-get install python3');
    const asRoot = process.getuid?.() === 0;
    if (asRoot && o.requireAccount && (!o.account || o.account.uid === 0)) {
      throw new AgentError('forbidden', 'The apps user does not exist. Run: sudo openvps provision');
    }
    if (this.open >= (o.maxSessions ?? 3)) throw new AgentError('busy', 'Too many terminals are open. Close one and try again.');
    const python = o.pythonBin;

    return (sock, rest) => {
      this.open++;
      const child = spawn(python, ['-I', '-c', PTY_PROGRAM, String(cols), String(rows), o.shell, o.cwd], {
        ...(asRoot && o.account ? { uid: o.account.uid, gid: o.account.gid } : {}),
        cwd: '/',
        env: {
          HOME: o.home,
          USER: o.user,
          LOGNAME: o.user,
          SHELL: o.shell,
          TERM: 'xterm-256color',
          LANG: 'C.UTF-8',
          PM2_HOME: `${o.home}/.pm2`,
          PATH: [...o.pathDirs, '/usr/local/bin', '/usr/bin', '/bin'].join(':'),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        this.open--;
        child.stdin.end();
        // The helper ends by itself when its input closes; make sure.
        setTimeout(() => child.exitCode === null && child.kill('SIGKILL'), 5000).unref();
        sock.end();
      };
      sock.setTimeout(0);
      sock.write(JSON.stringify({ ok: true, result: { opened: true } }) + '\n');
      child.stdin.on('error', () => undefined);
      if (rest.length) child.stdin.write(rest);
      sock.on('data', (d: Buffer) => {
        if (!closed) child.stdin.write(d);
      });
      sock.on('end', close);
      sock.on('close', close);
      child.stdout.pipe(sock, { end: false });
      child.stderr.on('data', (d: Buffer) => o.log.warn('terminal helper', { error: d.toString('utf8').slice(0, 300) }));
      child.on('error', close);
      child.on('close', close);
      sock.resume();
    };
  }
}
