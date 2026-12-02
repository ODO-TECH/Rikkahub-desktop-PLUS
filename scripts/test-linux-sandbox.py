#!/usr/bin/env python3
"""Behavioral integration tests. Run as an ordinary Linux user, never root."""
import ctypes
import errno
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading


def denied(action):
    try:
        action()
    except OSError as error:
        assert error.errno in (errno.EACCES, errno.EPERM, errno.EXDEV), error
    else:
        raise AssertionError('Operation unexpectedly permitted')


def child(inside, outside):
    report_fd = int(os.environ.pop('RIKKAHUB_SANDBOX_REPORT_FD'))
    report = json.loads(os.read(report_fd, 16384))
    assert report['pid'] == os.getpid() and report['landlockAbi'] >= 3
    assert fcntl.fcntl(report_fd, fcntl.F_GET_SEALS) & 15 == 15
    denied(lambda: os.write(report_fd, b'forged'))
    os.close(report_fd)
    try:
        os.fstat(101)
    except OSError as error:
        assert error.errno == errno.EBADF
    else:
        raise AssertionError('Inherited writable descriptor escaped closure')
    inside, outside = Path(inside), Path(outside)
    original = outside / 'existing'
    assert original.read_text() == 'original'
    file = inside / 'allowed'
    file.write_text('allowed')
    file.rename(inside / 'renamed')
    os.link(inside / 'renamed', inside / 'hardlink')
    (inside / 'hardlink').unlink()
    denied(lambda: (outside / 'new').write_text('escape'))
    denied(lambda: original.write_text('escape'))
    denied(lambda: os.truncate(original, 0))
    denied(lambda: original.unlink())
    denied(lambda: original.rename(inside / 'stolen'))
    denied(lambda: os.link(original, inside / 'outside-hardlink'))
    (inside / 'escape-symlink').symlink_to(original)
    denied(lambda: (inside / 'escape-symlink').write_text('escape'))
    libc = ctypes.CDLL(None, use_errno=True)
    assert libc.syscall(101, 0, 0, 0, 0) == -1 and ctypes.get_errno() == errno.EPERM, 'ptrace not filtered'
    assert libc.syscall(272, 0x10000000) == -1 and ctypes.get_errno() == errno.EPERM, 'unshare not filtered'
    subprocess.run(['/bin/bash', '-c', 'printf shell > "$1/shell"; ! printf denied > "$2/child-escape"', 'test', str(inside), str(outside)], check=True, capture_output=True)
    threads = [threading.Thread(target=lambda: bytearray(1024 * 1024)) for _ in range(32)]
    for thread in threads: thread.start()
    for thread in threads: thread.join()
    bun = shutil.which('bun')
    if bun:
        subprocess.run([bun, '-e', 'const fs=require("node:fs");const a=process.argv[1],b=process.argv[2];fs.writeFileSync(a+"/bun","JIT "+Array.from({length:10000},(_,i)=>i).reduce((a,b)=>a+b));try{fs.writeFileSync(b+"/bun-escape","bad");process.exit(3)}catch(e){if(e.code!=="EACCES")throw e}const p=Bun.spawnSync(["bash","-c","true"]);if(p.exitCode)process.exit(4)', str(inside), str(outside)], check=True, capture_output=True)
    if shutil.which('git'):
        subprocess.run(['git', 'init', '-q', str(inside / 'repo')], check=True)
    for tool in ('node', 'npm'):
        if shutil.which(tool): subprocess.run([tool, '--version'], check=True, capture_output=True)
    print(json.dumps({'checks': 'content writes, truncate, unlink, rename, hardlinks, symlinks, FD closure, sealed report, seccomp, descendants, threads, Bun JIT, Git, Node/npm', 'abi': report['landlockAbi'], 'resources': report['resources']}))


def main():
    if len(sys.argv) > 1 and sys.argv[1] == '--child':
        child(*sys.argv[2:4])
        return
    if os.getuid() == 0: raise SystemExit('Run this test as an ordinary user')
    launcher = str(Path(sys.argv[1]).resolve())
    with tempfile.TemporaryDirectory(prefix='reimu-integration-') as temp:
        root = Path(temp)
        inside, outside = root / 'inside', root / 'outside'
        inside.mkdir(); outside.mkdir()
        (outside / 'existing').write_text('original')
        descriptor = os.open(outside / 'existing', os.O_WRONLY)
        fcntl.fcntl(descriptor, fcntl.F_DUPFD, 101)
        os.close(descriptor)
        env = dict(os.environ, HOME=str(inside), TMPDIR=str(inside), XDG_CACHE_HOME=str(inside / '.cache'))
        args = [launcher, '--writable', str(inside), '--pids', '0', '--', sys.executable, str(Path(__file__).resolve()), '--child', str(inside), str(outside)]
        result = subprocess.run(args, env=env, pass_fds=(101,), text=True, capture_output=True)
        os.close(101)
        if result.returncode:
            raise AssertionError(f'{result.returncode}: {result.stdout}\n{result.stderr}')
        assert (outside / 'existing').read_text() == 'original'
        assert list(outside.iterdir()) == [outside / 'existing']
        print(result.stdout.strip())
        # Explicit resource requirements cannot silently degrade without delegation.
        result = subprocess.run([launcher, '--writable', str(inside), '--pids', '64', '--require-resources', '--cgroup-parent', str(root / 'missing'), '--', '/bin/true'], capture_output=True)
        assert result.returncode == 125
        print('Explicit unavailable resource limits fail closed: PASS')


if __name__ == '__main__': main()
