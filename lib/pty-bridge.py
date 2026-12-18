#!/usr/bin/env python3
# Runs a command in a terminal of its own, joined to the real one, with a second way in:
# bytes written to file descriptor 3 are typed into the command as if on the keyboard.
# If file descriptor 4 is open, everything the command prints is copied there too, so agentpeek
# can tell what is on its screen (a menu, for instance).
# Used by `agentpeek run --input`. Standard library only.
import fcntl, os, pty, select, signal, struct, sys, termios, tty

def main():
    argv = sys.argv[1:]
    if not argv:
        sys.exit("usage: pty-bridge.py <command> [args…]")
    pid, master = pty.fork()
    if pid == 0:
        for fd in (3, 4):
            try: os.close(fd)
            except OSError: pass
        try: os.execvp(argv[0], argv)
        except OSError as e:
            sys.stderr.write("agentpeek: %s: %s\n" % (argv[0], e.strerror)); os._exit(127)
    def size(*_):
        try: fcntl.ioctl(master, termios.TIOCSWINSZ, fcntl.ioctl(1, termios.TIOCGWINSZ, b"\0" * 8))
        except OSError: pass
    size(); signal.signal(signal.SIGWINCH, size)
    for s in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(s, lambda n, _: os.kill(pid, n))
    saved = None
    if os.isatty(0):
        saved = termios.tcgetattr(0); tty.setraw(0)
    inputs = [master, 0]
    try:
        os.fstat(3); inputs.append(3)
    except OSError: pass
    copy = None; behind = bytearray()  # what the screen copy has not taken yet: never dropped in the middle
    try:
        os.fstat(4); copy = 4; os.set_blocking(4, False)
    except OSError: pass
    try:
        while True:
            try: ready, writable, _ = select.select(inputs, [copy] if copy is not None and behind else [], [])
            except InterruptedError: continue
            if writable:
                try: del behind[:os.write(copy, behind)]
                except BlockingIOError: pass
                except OSError: copy = None; behind.clear()
            if master in ready:
                try: data = os.read(master, 65536)
                except OSError: data = b""
                if not data: break
                os.write(1, data)
                if copy is not None:
                    behind += data
                    if len(behind) > 32_000_000: copy = None; behind.clear()  # nobody is reading: stop copying
            for fd in (0, 3):
                if fd in ready:
                    try: data = os.read(fd, 65536)
                    except OSError: data = b""
                    if not data: inputs.remove(fd); continue
                    os.write(master, data)
    finally:
        if saved: termios.tcsetattr(0, termios.TCSADRAIN, saved)
    _, status = os.waitpid(pid, 0)
    sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status))

main()
