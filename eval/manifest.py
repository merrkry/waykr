"""Generate a read-only Nix tool closure for free-form shell transfer tests."""

import json
import os
import shutil
import subprocess as sp
import sys
import tempfile
from pathlib import Path

target = Path(sys.argv[1])


def tool(cmd):
    p = Path("/run/current-system/sw/bin") / cmd
    if not p.exists():
        p = Path(shutil.which(cmd) or "")
    res = p.resolve(strict=True)
    if not str(res).startswith("/nix/store/") or not res.is_file():
        raise ValueError(cmd)
    return str(res)


names = "bash cat chmod cp cut date dirname echo env false find fmt fold grep gzip gunzip head id join jq ls mkdir mktemp mv nl nproc od paste printf pwd readlink realpath rev rg rm sed seq sha256sum sleep sort split stat tail tar tee test timeout tr true uniq wc xargs python3 awk".split()
commands = {n: tool(n) for n in names}
commands.update(
    {"sh": commands["bash"], "python": commands["python3"], "gawk": commands["awk"]}
)
roots = sorted(set("/".join(p.split("/")[:4]) for p in commands.values()))
closure = sorted(
    sp.check_output(["nix-store", "--query", "--requisites", *roots])
    .decode()
    .splitlines()
)
assert all(p.startswith("/nix/store/") for p in closure)
args = [
    "--nproc=4096",
    "--cpu=9:10",
    "--as=536870912",
    "--fsize=16777216",
    "--nofile=128",
    "--core=0",
    "--",
    shutil.which("timeout"),
    "-k",
    "1",
    "15",
    tool("bwrap"),
    "--unshare-all",
    "--unshare-user",
    "--disable-userns",
    "--new-session",
    "--die-with-parent",
    "--cap-drop",
    "ALL",
    "--clearenv",
    "--setenv",
    "PATH",
    "/bin",
    "--setenv",
    "HOME",
    "/tmp",
    "--setenv",
    "LANG",
    "C.UTF-8",
    "--setenv",
    "LC_ALL",
    "C.UTF-8",
    "--setenv",
    "SHELL",
    "/bin/bash",
    "--setenv",
    "PYTHONDONTWRITEBYTECODE",
    "1",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--size",
    "33554432",
    "--tmpfs",
    "/tmp",
]
for root in closure:
    args += ["--ro-bind", root, root]
args += ["--dir", "/bin", "--dir", "/usr", "--symlink", "/bin", "/usr/bin"]
for name, path in commands.items():
    args += ["--symlink", path, "/bin/" + name]
args += [
    "--ro-bind",
    "@workspace",
    "/work",
    "--bind",
    "@scratch",
    "/scratch",
    "--chdir",
    "/work",
    "--remount-ro",
    "/",
    "--",
]
data = {"exe": tool("prlimit"), "args": args}
with tempfile.TemporaryDirectory() as work, tempfile.TemporaryDirectory() as scratch:
    (Path(work) / "demo.tsv").write_text("é\t3\nA\t7\n")
    cmd = [
        data["exe"],
        *(work if x == "@workspace" else scratch if x == "@scratch" else x for x in args),
        "bash",
        "-ceu",
        r"""
pwd
echo ok > /scratch/probe
test "$HOME" = "/tmp"
test ! -e /home
test ! -e /run
test ! -e /etc
test ! -e /work/.env
test ! -e /proc/1/root/home
test -z "$PATH" || test "$PATH" = /bin
! (echo bad > /work/demo.tsv) 2>/dev/null
test "$(wc -l < demo.tsv)" = 2
ls -A /work
python3 -c 'import json,os,sys; print(json.dumps(sorted(os.environ))); print(open("demo.tsv").read())'
awk -F '\t' '{s+=$2}END{print s}' demo.tsv
printf '[1,2]\n' | jq -c 'add'
printf 'a\n' | rg a
printf 'b\na\n'| sort | cut -c1 | head -1
sleep 0.01
""",
    ]
    r = sp.run(
        cmd,
        env={"PATH": os.environ["PATH"], "UNRELATED_TEST": "no"},
        capture_output=True,
        timeout=20,
    )
    if (
        r.returncode
        or b"UNRELATED_TEST" in r.stdout
        or b"\n10\n3\na\na" not in r.stdout
    ):
        raise RuntimeError("Shell preflight failed. " + r.stderr.decode()[-510:])
target.write_text(json.dumps(data, indent=2))
