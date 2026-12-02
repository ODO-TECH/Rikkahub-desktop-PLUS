#!/usr/bin/env python3
"""Linux startup, browser environment, restart and parent lifecycle regression.

Run as an ordinary user on a Linux filesystem. Tests the packaged binary when
--exe is supplied, otherwise the development Bun entry. Uses a stand-in desktop
opener to inspect its real kernel state; no desktop browser is installed/modified.
"""
import argparse
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request


def alive(pid):
    try:
        return Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()[0] != 'Z'
    except FileNotFoundError:
        return False


def descendants(pid):
    parents = {}
    for path in Path('/proc').glob('[0-9]*/stat'):
        try:
            parents[int(path.parent.name)] = int(path.read_text().rsplit(')', 1)[1].split()[1])
        except (OSError, ValueError):
            pass
    result = {pid}
    while True:
        new = {child for child, parent in parents.items() if parent in result} - result
        if not new:
            return result
        result |= new


def main():
    if os.getuid() == 0:
        raise SystemExit('Run as an ordinary Linux user, never root')
    parser = argparse.ArgumentParser()
    parser.add_argument('--exe', type=Path)
    options = parser.parse_args()
    project = Path(__file__).resolve().parent.parent
    command = [str(options.exe.resolve(strict=True))] if options.exe else ['/usr/local/bin/bun', str(project/'pc-server/server.ts')]
    initial_kernel = Path('/proc/self/status').read_text()
    initial_nnp = next(line.split(':')[1].strip() for line in initial_kernel.splitlines() if line.startswith('NoNewPrivs:'))
    checks = []

    def run_case(kind):
        with tempfile.TemporaryDirectory(prefix='reimu-linux-startup-') as temp:
            root = Path(temp)
            data, tools, home = root/'data', root/'bin', root/'desktop-home'
            for path in (data, tools, home):
                path.mkdir()
            report = home/'browser.json'
            opener = '''#!/usr/bin/python3
import json,os
from pathlib import Path
s=Path('/proc/self/status').read_text()
Path(os.environ['RIKKAHUB_TEST_OPEN_REPORT']).write_text(json.dumps({'home':os.environ.get('HOME'),'noNewPrivs':next(l.split(':')[1].strip() for l in s.splitlines() if l.startswith('NoNewPrivs:')),'seccomp':next(l.split(':')[1].strip() for l in s.splitlines() if l.startswith('Seccomp:'))}))
'''
            for name in ('open', 'xdg-open'):
                path = tools/name
                path.write_text(opener)
                path.chmod(0o755)
            with socket.socket() as sock:
                sock.bind(('127.0.0.1', 0))
                port = sock.getsockname()[1]
            env = dict(os.environ, RIKKAHUB_PC_DATA_DIR=str(data), RIKKAHUB_SANDBOX='restricted',
                RIKKAHUB_ANALYTICS='0', PORT=str(port), HOME=str(home), DISPLAY=':reimu-test',
                PATH=str(tools)+':'+os.environ['PATH'], RIKKAHUB_TEST_OPEN_REPORT=str(report))
            for key in ('RIKKAHUB_CONTAINER', 'RIKKAHUB_SANDBOX_REPORT_FD', 'RIKKAHUB_LINUX_SANDBOX_SUPERVISED'):
                env.pop(key, None)
            if kind == 'headless':
                env.pop('DISPLAY', None)
                env.pop('WAYLAND_DISPLAY', None)
            if kind == 'disable':
                env.pop('RIKKAHUB_SANDBOX', None)
                (data/'state.json').write_text(json.dumps({'settings': {'sandboxRestricted': True}}))

            def request(path, body=None):
                query = urllib.request.Request(f'http://127.0.0.1:{port}/api/{path}',
                    data=json.dumps(body).encode() if body is not None else None,
                    headers={'Content-Type': 'application/json'} if body is not None else {})
                with urllib.request.urlopen(query, timeout=1) as response:
                    return json.load(response)

            tracked = set()
            with open(root/'run.log', 'w+') as log:
                flags = [] if kind in ('browser', 'headless') else ['--no-open']
                process = subprocess.Popen(command+flags, cwd=project, env=env, stdout=log, stderr=log, start_new_session=True)
                tracked.add(process.pid)

                def ready(previous=None):
                    deadline = time.monotonic()+15
                    while time.monotonic() < deadline:
                        tracked.update(descendants(process.pid))
                        try:
                            health = request('health')
                            sandbox = request('app/sandbox')
                            if health['pid'] != previous and sandbox['boundaryActive']:
                                tracked.add(health['pid'])
                                assert sandbox['mechanism'] == 'linux_landlock'
                                assert sandbox['syscalls'] == {'filtered': True, 'noNewPrivileges': True}
                                return health, sandbox
                        except Exception:
                            pass
                        time.sleep(.05)
                    log.seek(0)
                    raise AssertionError('Protected backend did not become ready:\n'+log.read())

                try:
                    health, sandbox = ready()
                    if kind == 'browser':
                        deadline = time.monotonic()+5
                        while not report.exists() and time.monotonic() < deadline:
                            time.sleep(.05)
                        browser = json.loads(report.read_text())
                        assert browser['home'] == str(home) and browser['noNewPrivs'] == initial_nnp, browser
                        assert request('app/sandbox')['boundaryActive']
                    elif kind == 'headless':
                        time.sleep(.2)
                        assert not report.exists(), 'Headless launch tried to open a browser'
                    elif kind == 'restart':
                        first = health['pid']
                        response = request('app/restart', {})
                        assert response['restarting']
                        health, sandbox = ready(first)
                        assert process.poll() is None, 'Restart lost the visible supervisor'
                        assert not report.exists(), 'no-open was ignored during restart'
                        duplicate = subprocess.run(command+['--no-open'], cwd=project, env=env, capture_output=True, timeout=15)
                        assert duplicate.returncode == 3, duplicate.stdout.decode(errors='replace')
                        assert request('health')['pid'] == health['pid']
                    elif kind == 'disable':
                        result = request('settings/sandbox-extra-dirs', {'dirs': [str(home)]})
                        assert result['dirs'] == [str(home)] and result['requiresRestart']
                        request('settings/sandbox-restricted', {'sandboxRestricted': False})
                        try:
                            request('app/restart', {})
                            raise AssertionError('Disabling the active sandbox silently restarted')
                        except urllib.error.HTTPError as error:
                            assert error.code == 409
                            assert json.load(error)['errorCode'] == 'restart_requires_unrestricted_launcher'
                        assert request('app/sandbox')['boundaryActive']
                    elif kind in ('terminate', 'hangup', 'force_close'):
                        backend = health['pid']
                        os.kill(process.pid, {'terminate': signal.SIGTERM, 'hangup': signal.SIGHUP, 'force_close': signal.SIGKILL}[kind])
                        process.wait(timeout=8)
                        deadline = time.monotonic()+7
                        while alive(backend) and time.monotonic() < deadline:
                            time.sleep(.05)
                        assert not alive(backend), 'Launcher exit left the protected backend running'
                        reopened = subprocess.Popen(command+['--no-open'], cwd=project, env=env, stdout=log, stderr=log, start_new_session=True)
                        process = reopened
                        tracked.add(process.pid)
                        health, _ = ready()
                    else:
                        raise AssertionError(kind)
                    if process.poll() is None:
                        request('app/shutdown', {})
                        assert process.wait(timeout=8) == 0
                        assert not (data/'pc-server.lock').exists(), 'Clean stop left an instance lock'
                    return {'case': kind, 'result': 'PASS'}
                finally:
                    tracked.update(descendants(process.pid))
                    try:
                        request('app/shutdown', {})
                    except Exception:
                        pass
                    if process.poll() is None:
                        process.terminate()
                        try:
                            process.wait(timeout=7)
                        except subprocess.TimeoutExpired:
                            process.kill()
                            process.wait()
                    for pid in tracked:
                        if alive(pid):
                            try:
                                os.kill(pid, signal.SIGKILL)
                            except ProcessLookupError:
                                pass

    for kind in ('browser', 'headless', 'restart', 'disable', 'terminate', 'hangup', 'force_close'):
        check = run_case(kind)
        checks.append(check)
        print(json.dumps(check), flush=True)
    print(json.dumps({'result': 'PASS', 'checks': len(checks), 'kernel': os.uname().release}))


if __name__ == '__main__':
    main()
