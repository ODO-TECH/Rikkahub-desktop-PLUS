#!/usr/bin/env python3
"""Measure real Windows startup using an isolated profile and test-owned Job.

Each sample starts a new process. "Fresh" means a new data profile, not flushed
Windows file caches or a machine reboot. No default browser or user data is used.
"""
import argparse
import ctypes
from ctypes import wintypes
from datetime import datetime
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import socket
import statistics
import subprocess
import tempfile
import time


def main():
    if os.name != 'nt':
        raise SystemExit('Windows-only benchmark')
    root = Path(__file__).resolve().parent.parent
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--exe', type=Path, default=root/'dist/rikkahub-pc.exe')
    parser.add_argument('--samples', type=int, default=3)
    parser.add_argument('--output', type=Path)
    parser.add_argument('--max-restricted-ms', type=float)
    args = parser.parse_args()
    exe = args.exe.resolve(strict=True)
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    kernel.CreateJobObjectW.restype = wintypes.HANDLE
    kernel.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.GetProcessTimes.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    temporary = Path(tempfile.mkdtemp(prefix='reimu-startup-benchmark-')).resolve()
    samples = []

    def request(port, path, body=None):
        connection = http.client.HTTPConnection('127.0.0.1', port, timeout=.25)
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

    def created(pid):
        handle = kernel.OpenProcess(0x1000, False, pid)
        if not handle:
            return None
        try:
            values = [ctypes.c_uint64() for _ in range(4)]
            if kernel.GetProcessTimes(handle, *(ctypes.byref(value) for value in values)):
                return values[0].value/10_000_000-11_644_473_600
        finally:
            kernel.CloseHandle(handle)

    def sample(mode, index):
        restricted = mode != 'off'
        data = temporary/(f'fresh-{mode}-{index}' if mode != 'reused' else 'reused')
        data.mkdir(exist_ok=True)
        # Exercise the persisted toggle used by the UI, not a deployment override.
        state = data/'state.json'
        if not state.exists():
            state.write_text(json.dumps({'settings': {'sandboxRestricted': restricted}}), encoding='utf-8')
        env = dict(os.environ, RIKKAHUB_PC_DATA_DIR=str(data), RIKKAHUB_ANALYTICS='0')
        for key in list(env):
            if key.startswith(('RIKKAHUB_SANDBOX', 'RIKKAHUB_LINUX_SANDBOX', 'RIKKAHUB_SHELL')):
                env.pop(key)
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]
        env['PORT'] = str(port)
        job = kernel.CreateJobObjectW(None, None)
        if not job:
            raise ctypes.WinError(ctypes.get_last_error())
        info = (ctypes.c_ubyte*144)()
        ctypes.c_uint32.from_buffer(info, 16).value = 0x2000
        if not kernel.SetInformationJobObject(job, 9, info, 144):
            raise ctypes.WinError(ctypes.get_last_error())
        log = (temporary/f'{mode}-{index}.log').open('wb')
        process = None
        try:
            began_wall, began = time.time(), time.perf_counter()
            process = subprocess.Popen([str(exe), '--no-open'], cwd=exe.parent, env=env, stdout=log, stderr=log)
            if not kernel.AssignProcessToJobObject(job, wintypes.HANDLE(int(process._handle))):
                raise ctypes.WinError(ctypes.get_last_error())
            deadline = began+60
            first_http = None
            while time.perf_counter() < deadline:
                if process.poll() is not None:
                    raise AssertionError(f'Launcher exited {process.returncode}')
                try:
                    health = request(port, 'health')
                    if first_http is None:
                        first_http = (time.perf_counter()-began)*1000
                    if health.get('failed'):
                        raise AssertionError('Bootstrap failed')
                    if health.get('ready'):
                        break
                except (OSError, http.client.HTTPException, ValueError):
                    pass
                time.sleep(.02)
            else:
                raise AssertionError('Startup exceeded 60s')
            ready_ms = (time.perf_counter()-began)*1000
            stages = {}
            backend_creation = created(health['pid'])
            if backend_creation is not None:
                stages['backend_created_ms'] = round((backend_creation-began_wall)*1000, 1)
            for trace in (data/'logs').glob('server.boot.pending.*.log'):
                body = trace.read_text(encoding='utf-8', errors='replace')
                for instant, message in re.findall(r'\[([^\]]+)\] (.+)', body):
                    elapsed = (datetime.fromisoformat(instant.replace('Z', '+00:00')).timestamp()-began_wall)*1000
                    for marker, label in [('进程拉起', 'boot_trace_ms'), ('已拿数据目录锁', 'lock_ms'),
                                          ('端口已绑定', 'bind_ms'), ('bootstrap 完成', 'bootstrap_ms')]:
                        if message.startswith(marker):
                            stages[label] = round(elapsed, 1)
            sandbox = request(port, 'app/sandbox')
            assert bool(sandbox['boundaryActive']) == restricted, sandbox
            if restricted:
                assert sandbox['resources']['processLimit'] == 4096, sandbox['resources']
                assert sandbox['resources']['memoryBytes'] is None and sandbox['resources']['cpus'] is None
            request(port, 'app/shutdown', {})
            assert process.wait(timeout=15) == 0
            assert not (data/'pc-server.lock').exists()
            record = {'mode': mode, 'sample': index, 'ready_ms': round(ready_ms, 1),
                      'first_http_ms': round(first_http, 1), **stages}
            samples.append(record)
            print(json.dumps(record), flush=True)
        except BaseException:
            log.flush()
            print((temporary/f'{mode}-{index}.log').read_text(encoding='utf-8', errors='replace'), flush=True)
            raise
        finally:
            kernel.CloseHandle(job)
            if process is not None:
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.terminate()
                    process.wait(timeout=5)
            log.close()

    try:
        for index in range(args.samples):
            for mode in ['off', 'on', 'reused']:
                sample(mode, index)
        medians = {mode: round(statistics.median(row['ready_ms'] for row in samples if row['mode'] == mode), 1)
                   for mode in ['off', 'on', 'reused']}
        result = {'exe': str(exe), 'samples': samples, 'median_ready_ms': medians,
                  'scope': 'new processes, isolated data; Windows file caches retained'}
        if args.output:
            args.output.write_text(json.dumps(result, indent=2)+'\n', encoding='utf-8')
        print(json.dumps({'median_ready_ms': medians}), flush=True)
        if args.max_restricted_ms is not None:
            assert max(medians['on'], medians['reused']) <= args.max_restricted_ms, medians
    finally:
        subprocess.run(['icacls', str(temporary), '/setintegritylevel', '(OI)(CI)M', '/T', '/Q'],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        assert temporary.parent == Path(tempfile.gettempdir()).resolve() and temporary.name.startswith('reimu-startup-benchmark-')
        shutil.rmtree(temporary)


if __name__ == '__main__':
    main()
