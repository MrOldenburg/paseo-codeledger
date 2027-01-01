"""Runs a program that may change only one project, and may read nothing private: sandbox.py FOLDER PROGRAM ARGS...

Uses Landlock, which Linux has had since 5.13 and which needs no rights. In the home folder only the project and the places of
developer tools can be read. The network and the services of the desktop stay reachable, so this isn't a jail for malware.
"""
import ctypes, os, struct, sys

libc = ctypes.CDLL(None, use_errno=True)
CREATE, ADD, RESTRICT = 444, 445, 446  # the same on every architecture
RUN, WRITE, READ, LIST, TRUNCATE, IOCTL = 1, 2, 4, 8, 1 << 14, 1 << 15
FILE = RUN | WRITE | READ | TRUNCATE | IOCTL  # all that has a meaning for a single file

# Where tools and what they download live. A tool that keeps itself elsewhere under home is found through PATH.
TOOLS = """.rustup .cargo/bin .cargo/env .cargo/config.toml .nvm .volta .bun .deno .pyenv .rbenv .asdf .sdkman .dotnet .pixi .gitconfig .config/git
.local/bin .local/lib .local/share/mise .local/share/pnpm .local/share/uv .local/share/pipx Unity .unity3d""".split()
CACHES = """.cache .npm .cargo/registry .cargo/git .cargo/.package-cache .cargo/.package-cache-mutate .cargo/.global-cache go/pkg .nuget .m2/repository .gradle/caches
.config/unity3d .local/share/unity3d""".split()


def fail(what):
    sys.exit(f"The sandbox didn't start: {what}: {os.strerror(ctypes.get_errno())}")


def main():
    abi = libc.syscall(CREATE, None, 0, 1)
    if abi < 3:  # before 3 it can't keep a file from being emptied
        sys.exit("The sandbox didn't start: this Linux is too old for it")
    folder, command = os.path.realpath(sys.argv[1]), sys.argv[2:]
    home = os.path.realpath(os.path.expanduser("~"))
    every = (1 << (16 if abi >= 5 else 15)) - 1
    # The third number keeps it from sending signals to programs outside, and from their nameless sockets.
    rules = struct.pack("QQQ", every, 0, 3) if abi >= 6 else struct.pack("Q", every)
    ruleset = libc.syscall(CREATE, rules, len(rules), 0)
    if ruleset < 0:
        fail("no rules")

    def allow(path, rights):
        try:
            fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
        except OSError:
            return  # it isn't there
        if not os.path.isdir(path):
            rights &= FILE
        if libc.syscall(ADD, ruleset, 1, struct.pack("=Qi", rights & every, fd), 0) < 0:
            fail(path)
        os.close(fd)

    look = RUN | READ | LIST
    for name in os.listdir("/"):
        path = "/" + name
        if name not in ("root", "home") and home != path and not home.startswith(path + "/"):
            allow(path, look)
    for path in ("/tmp", "/var/tmp", "/dev"):
        allow(path, every)
    for name in TOOLS:
        allow(os.path.join(home, name), look)
    for name in CACHES:
        allow(os.path.join(home, name), every)
    def program(path):
        """The place of a program, with the lib beside its bin. Never something straight in home: that holds more than programs."""
        allow(path, look)
        above = os.path.dirname(path)
        if os.path.basename(path) == "bin" and above.startswith(home + "/") and os.path.dirname(above) != home:
            allow(above, look)

    for path in map(os.path.realpath, filter(os.path.isabs, os.environ.get("PATH", "").split(":"))):
        if path.startswith(home + "/") and os.path.isdir(path):
            program(path)
            for link in filter(os.path.islink, (os.path.join(path, n) for n in os.listdir(path))):
                target = os.path.realpath(link)
                if target.startswith(home + "/"):
                    program(os.path.dirname(target)) if os.path.basename(os.path.dirname(target)) == "bin" else allow(target, look)
    # A part of a larger repository needs the rest of it, and a worktree the repository it belongs to.
    at = folder
    while at != home and at != "/":
        git = os.path.realpath(os.path.join(at, ".git"))
        if os.path.isfile(git):
            with open(git) as f:
                git = os.path.realpath(os.path.join(at, f.read(4096).removeprefix("gitdir:").strip(), "../.."))
            if os.path.basename(git) == ".git":  # the file could name any folder
                allow(git, look)
        if os.path.exists(os.path.join(at, ".git")):
            allow(at, look)
            break
        at = os.path.dirname(at)
    allow(folder, every)

    if libc.prctl(38, 1, 0, 0, 0) or libc.syscall(RESTRICT, ruleset, 0):
        fail("it can't be closed")
    os.close(ruleset)
    try:
        os.execvp(command[0], command)
    except OSError as e:
        print(f"{command[0]}: {e.strerror}", file=sys.stderr)
        sys.exit(127 if isinstance(e, FileNotFoundError) else 126)


main()
