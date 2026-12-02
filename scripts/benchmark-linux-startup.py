#!/usr/bin/env python3
"""Measure native Linux startup with isolated profiles and ordinary-user rules.

Runs new processes without flushing OS file caches. Desktop samples use a test
opener to record the handoff, not a real browser's rendering or desktop startup.
"""
import argparse
from datetime import datetime
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import signal
import socket
import statistics
import subprocess
import tempfile
import time


def main():
    if not hasattr(os, 'getuid') or os.getuid() == 0:
        raise SystemExit('Run as an ordinary Linux user on a Linux filesystem')
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--exe', type=Path)
    parser.add_argument('--samples', type=int, default=5)
    parser.add_argument('--extra-dirs', type=int, default=0)
    parser.add_argument('--output', type=Path)
    parser.add_argument('--max-restricted-ms', type=float)
    parser.add_argument('--max-browser-delay-ms', type=float)
    options = parser.parse_args()
    if options.samples < 1 or not 0 <= options.extra_dirs <= 500:
        parser.error('samples must be positive; extra-dirs must be 0..500')
    project = Path(__file__).resolve().parent.parent
    command = [str(options.exe.resolve(strict=True))] if options.exe else ['/usr/local/bin/bun', str(project/'pc-server/server.ts')]
    records = []

    def request(port, path, body=None):
        connection = http.client.HTTPConnection('127.0.0.1', port, timeout=.2)
        try:
            connection.request('POST' if body is not None else 'GET', '/api/'+path,
                               json.dumps(body) if body is not None else None,
                               {'Content-Type': 'application/json'})
            response = connection.getresponse()
            result = json.loads(response.read())
            assert response.status == 200, result
            return result
        finally:
            connection.close()

    with tempfile.TemporaryDirectory(prefix='reimu-linux-benchmark-') as temporary:
        root = Path(temporary)
        home, tools, grants = root/'desktop-home', root/'bin', root/'grants'
        for path in (home, tools, grants):
            path.mkdir()
        extra_dirs = []
        for index in range(options.extra_dirs):
            path = grants/str(index)
            path.mkdir()
            extra_dirs.append(str(path))
        opener = tools/'xdg-open'
        opener.write_text('''#!/usr/bin/python3
import json,os,time
from pathlib import Path
status=Path('/proc/self/status').read_text()
Path(os.environ['RIKKAHUB_TEST_OPEN_REPORT']).write_text(json.dumps({
    'openedAt':time.time(), 'home':os.environ.get('HOME'),
    'noNewPrivs':next(line.split(':')[1].strip() for line in status.splitlines() if line.startswith('NoNewPrivs:')),
}))
''')
        opener.chmod(0o755)
        parent_nnp = re.search(r'^NoNewPrivs:\s+(\d+)$', Path('/proc/self/status').read_text(), re.M)[1]

        def run(mode, index):
            restricted = mode != 'off'
            data = root/('reused' if mode == 'reused' else f'{mode}-{index}')
            data.mkdir(exist_ok=True)
            state = data/'state.json'
            if not state.exists():
                state.write_text(json.dumps({'settings': {'sandboxRestricted': restricted,
                    'sandboxExtraWritableDirs': extra_dirs}}))
            report = home/f'{mode}-{index}.json'
            env = dict(os.environ)
            for key in list(env):
                if key.startswith(('RIKKAHUB_SANDBOX', 'RIKKAHUB_LINUX_SANDBOX', 'RIKKAHUB_SHELL', 'RIKKAHUB_CGROUP')):
                    env.pop(key)
            for key in ('DISPLAY', 'WAYLAND_DISPLAY', 'RIKKAHUB_CONTAINER'):
                env.pop(key, None)
            env.update(RIKKAHUB_PC_DATA_DIR=str(data), RIKKAHUB_ANALYTICS='0', HOME=str(home),
                       PATH=str(tools)+':'+os.environ['PATH'], RIKKAHUB_TEST_OPEN_REPORT=str(report))
            with socket.socket() as listener:
                listener.bind(('127.0.0.1', 0))
                port = listener.getsockname()[1]
            env['PORT'] = str(port)
            flags = ['--no-open']
            if mode == 'desktop':
                env['DISPLAY'] = ':reimu-test'
                flags = []
            with (root/f'{mode}-{index}.log').open('w+') as log:
                began_wall, began = time.time(), time.perf_counter()
                process = subprocess.Popen(command+flags, cwd=project, env=env,
                                           stdout=log, stderr=log, start_new_session=True)
                try:
                    first_http = None
                    deadline = began+20
                    while time.perf_counter() < deadline:
                        if process.poll() is not None:
                            raise AssertionError(f'Launcher exited {process.returncode}')
                        try:
                            health = request(port, 'health')
                            if first_http is None:
                                first_http = (time.perf_counter()-began)*1000
                            assert not health.get('failed'), health
                            if health.get('ready'):
                                break
                        except (OSError, http.client.HTTPException, ValueError):
                            pass
                        time.sleep(.002)
                    else:
                        raise AssertionError('Startup exceeded 20s')
                    ready_ms = (time.perf_counter()-began)*1000
                    stages = {}
                    for trace in (data/'logs').glob('server.boot.pending.*.log'):
                        body = trace.read_text(encoding='utf-8', errors='replace')
                        for instant, message in re.findall(r'\[([^\]]+)\] (.+)', body):
                            elapsed = (datetime.fromisoformat(instant.replace('Z', '+00:00')).timestamp()-began_wall)*1000
                            for marker, label in [('进程拉起', 'boot_trace_ms'), ('已拿数据目录锁', 'lock_ms'),
                                                  ('端口已绑定', 'bind_ms'), ('bootstrap 完成', 'bootstrap_ms')]:
                                if message.startswith(marker):
                                    stages[label] = round(elapsed, 2)
                    sandbox = request(port, 'app/sandbox')
                    assert bool(sandbox['boundaryActive']) == restricted, sandbox
                    if restricted:
                        assert sandbox['mechanism'] == 'linux_landlock'
                        assert sandbox['syscalls'] == {'filtered': True, 'noNewPrivileges': True}
                        assert sandbox['resources']['memoryBytes'] is None and sandbox['resources']['cpus'] is None
                    if mode == 'desktop':
                        deadline = time.perf_counter()+3
                        while not report.exists() and time.perf_counter() < deadline:
                            time.sleep(.002)
                        browser = json.loads(report.read_text())
                        assert browser['home'] == str(home) and browser['noNewPrivs'] == parent_nnp, browser
                        stages['browser_opened_ms'] = round((browser['openedAt']-began_wall)*1000, 2)
                        stages['browser_delay_after_bind_ms'] = round(stages['browser_opened_ms']-stages['bind_ms'], 2)
                    request(port, 'app/shutdown', {})
                    assert process.wait(timeout=8) == 0
                    assert not (data/'pc-server.lock').exists()
                    record = {'mode': mode, 'sample': index, 'ready_ms': round(ready_ms, 2),
                              'first_http_ms': round(first_http, 2), **stages}
                    records.append(record)
                    print(json.dumps(record), flush=True)
                except BaseException:
                    log.seek(0)
                    print(log.read(), flush=True)
                    raise
                finally:
                    if process.poll() is None:
                        process.terminate()
                        try:
                            process.wait(timeout=7)
                        except subprocess.TimeoutExpired:
                            process.kill()
                            process.wait()

        for index in range(options.samples):
            for mode in ['off', 'on', 'reused', 'desktop']:
                run(mode, index)
        medians = {mode: round(statistics.median(row['ready_ms'] for row in records if row['mode'] == mode), 2)
                   for mode in ['off', 'on', 'reused', 'desktop']}
        browser_delay = round(statistics.median(row['browser_delay_after_bind_ms'] for row in records if row['mode'] == 'desktop'), 2)
        result = {'kernel': os.uname().release, 'uid': os.getuid(), 'command': command,
                  'extraDirs': options.extra_dirs, 'samples': records, 'median_ready_ms': medians,
                  'median_browser_delay_after_bind_ms': browser_delay,
                  'scope': 'new processes, isolated Linux data, OS file caches retained; test desktop opener, no real GUI rendering'}
        if options.exe:
            result['exeSHA256'] = hashlib.file_digest(options.exe.open('rb'), 'sha256').hexdigest()
        if options.output:
            options.output.write_text(json.dumps(result, indent=2)+'\n', encoding='utf-8')
        print(json.dumps({'median_ready_ms': medians, 'median_browser_delay_after_bind_ms': browser_delay}), flush=True)
        if options.max_restricted_ms is not None:
            assert max(medians['on'], medians['reused']) <= options.max_restricted_ms, medians
        if options.max_browser_delay_ms is not None:
            assert browser_delay <= options.max_browser_delay_ms, browser_delay


if __name__ == '__main__':
    main()
