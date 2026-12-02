#!/usr/bin/env python3
"""Verify native launcher parent death and cleanup of detached descendants."""
import argparse
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time


def alive(pid):
    try:
        return Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()[0] != 'Z'
    except FileNotFoundError:
        return False


if len(sys.argv)>1 and sys.argv[1]=='--parent':
    launcher, data = sys.argv[2:4]
    process = subprocess.Popen([launcher, '--writable', data, '--pids', '0', '--', sys.executable, str(Path(__file__).resolve()), '--backend', data])
    Path(data, 'native.pid').write_text(str(process.pid))
    raise SystemExit(process.wait())
elif len(sys.argv)>1 and sys.argv[1]=='--backend':
    data=Path(sys.argv[2])
    detached=subprocess.Popen(['/bin/sleep','120'],start_new_session=True)
    (data/'backend.json').write_text(json.dumps({'backend':os.getpid(),'detached':detached.pid}))
    time.sleep(120)
    raise SystemExit(0)

parser=argparse.ArgumentParser()
parser.add_argument('launcher',type=Path)
options=parser.parse_args()
if os.getuid()==0:
    raise SystemExit('Run as an ordinary user')
for number in (signal.SIGTERM,signal.SIGKILL):
    with tempfile.TemporaryDirectory(prefix='reimu-native-lifecycle-') as temp:
        process=subprocess.Popen([sys.executable,str(Path(__file__).resolve()),'--parent',str(options.launcher.resolve()),temp])
        native=backend=detached=None
        try:
            deadline=time.monotonic()+5
            while time.monotonic()<deadline:
                try:
                    values=json.loads(Path(temp,'backend.json').read_text())
                    native=int(Path(temp,'native.pid').read_text())
                    backend,detached=values['backend'],values['detached']
                    break
                except (FileNotFoundError,ValueError):time.sleep(.05)
            assert backend and detached,'Native test backend failed to start'
            os.kill(process.pid,number)
            process.wait(timeout=7)
            deadline=time.monotonic()+8
            while any(alive(pid) for pid in (native,backend,detached)) and time.monotonic()<deadline:
                time.sleep(.05)
            assert not any(alive(pid) for pid in (native,backend,detached)), 'Parent exit left a detached sandbox process alive'
            print(json.dumps({'signal':number,'backendReaped':True,'detachedReaped':True}))
        finally:
            for pid in (process.pid,native,backend,detached):
                if pid and alive(pid):
                    try:os.kill(pid,signal.SIGKILL)
                    except ProcessLookupError:pass
