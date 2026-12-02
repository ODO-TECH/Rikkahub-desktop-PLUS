#!/usr/bin/env python3
"""Windows exe regression: enable, relaunch, restart, close, and reopen sandbox.

Uses an isolated temporary profile and a test-owned kill-on-close Job; no real
settings, conversations or unrelated application processes are touched.
"""
import argparse
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request


def main():
    if os.name != 'nt':
        raise SystemExit('Windows-only integration test')
    root = Path(__file__).resolve().parent.parent
    parser = argparse.ArgumentParser()
    parser.add_argument('--exe', type=Path, default=root/'dist/rikkahub-pc.exe')
    args = parser.parse_args()
    exe = args.exe.resolve(strict=True)
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    kernel.CreateJobObjectW.restype = wintypes.HANDLE
    kernel.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel.WaitForSingleObject.restype = wintypes.DWORD
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        port = listener.getsockname()[1]
    temporary = Path(tempfile.mkdtemp(prefix='reimu-sandbox-startup-')).resolve()
    data = temporary/'data'
    data.mkdir()
    env = dict(os.environ, RIKKAHUB_PC_DATA_DIR=str(data), RIKKAHUB_ANALYTICS='0', PORT=str(port))
    for key in ['RIKKAHUB_SANDBOX', 'RIKKAHUB_SANDBOX_LAUNCHED', 'RIKKAHUB_SANDBOX_SUPERVISED',
                'RIKKAHUB_SANDBOX_STARTUP_FILE', 'RIKKAHUB_SHELL', 'RIKKAHUB_SHELL_JOB_NAME']:
        env.pop(key, None)
    jobs = []
    launched = []
    observations = []

    def request(path, body=None):
        request = urllib.request.Request(f'http://127.0.0.1:{port}/api/{path}',
            data=json.dumps(body).encode() if body is not None else None,
            headers={'Content-Type': 'application/json'} if body is not None else {})
        with urllib.request.urlopen(request, timeout=1) as response:
            return json.load(response)

    def ready(previous=None):
        deadline = time.monotonic()+15
        while time.monotonic() < deadline:
            try:
                health = request('health')
                if health.get('pid') and health['pid'] != previous:
                    sandbox = request('app/sandbox')
                    return health, sandbox
            except Exception:
                pass
            time.sleep(.05)
        traces = [(path.name, path.read_text(encoding='utf-8')) for path in (data/'logs').glob('*.log')]
        raise AssertionError(f'Backend did not become ready: {traces}')

    def start():
        job = kernel.CreateJobObjectW(None, None)
        if not job:
            raise ctypes.WinError(ctypes.get_last_error())
        jobs.append(job)
        info = (ctypes.c_ubyte*144)()
        ctypes.c_uint32.from_buffer(info, 16).value = 0x2000
        if not kernel.SetInformationJobObject(job, 9, info, 144):
            raise ctypes.WinError(ctypes.get_last_error())
        log = open(temporary/f'launcher-{len(launched)}.log', 'wb')
        process = subprocess.Popen([str(exe), '--no-open'], cwd=exe.parent, env=env, stdout=log, stderr=log)
        if not kernel.AssignProcessToJobObject(job, wintypes.HANDLE(int(process._handle))):
            process.terminate()
            raise ctypes.WinError(ctypes.get_last_error())
        launched.append((process, log))
        return process

    def process_handle(pid):
        handle = kernel.OpenProcess(0x100000, False, pid)
        if not handle:
            raise ctypes.WinError(ctypes.get_last_error())
        return handle

    def stop(process, backend_pid):
        handle = process_handle(backend_pid)
        try:
            request('app/shutdown', {})
            assert kernel.WaitForSingleObject(handle, 10000) == 0, 'Backend did not exit'
            assert process.wait(timeout=10) == 0
            assert not (data/'pc-server.lock').exists(), 'Data lock survived clean shutdown'
        finally:
            kernel.CloseHandle(handle)

    try:
        normal = start()
        health, _ = ready()
        assert health['pid'] == normal.pid
        request('settings/sandbox-restricted', {'sandboxRestricted': True})
        stop(normal, health['pid'])

        supervisor = start()
        health, sandbox = ready()
        assert sandbox['boundaryActive'] and sandbox['resources']['processLimit'] == 4096
        assert supervisor.poll() is None, 'Startup command exited while the hidden sandbox backend remained alive'
        assert health['pid'] != supervisor.pid
        # The real startup markers must reach the visible command/Tauri transport.
        output = (temporary/'launcher-1.log').read_text(encoding='utf-8', errors='replace')
        assert f'RIKKAHUB_PORT:{port}' in output, 'Sandbox startup was not relayed to launcher stdout'
        observations.append('enable -> manual relaunch keeps the visible launcher alive and reports startup')

        # This path includes both the Medium preparer and the Low runtime's
        # cold start. An observed 13.7s correct lock failure exceeded the old
        # 12s budget; retain a bounded wait and assert the actual failure below.
        duplicate = subprocess.run([str(exe), '--no-open'], cwd=exe.parent, env=env,
                                   capture_output=True, timeout=30)
        duplicate_output = duplicate.stdout.decode('utf-8', errors='replace')
        assert duplicate.returncode == 3, f'Duplicate startup lost its failure exit code: {duplicate.returncode}'
        assert 'RIKKAHUB_FATAL:3:' in duplicate_output, 'Child startup failure was not relayed to visible launcher'
        assert request('health')['pid'] == health['pid'], 'Duplicate startup disturbed the original backend'
        observations.append('duplicate startup reports the real lock error and preserves the running backend')

        prior_pid = health['pid']
        request('app/restart', {})
        health, sandbox = ready(prior_pid)
        assert sandbox['boundaryActive'] and supervisor.poll() is None
        observations.append('HTTP restart replaces Low backend while preserving the same visible supervisor')

        # Settings persistence is asynchronous. Restart must honor the in-memory
        # toggle immediately, before its updated state.json reaches disk.
        request('settings/sandbox-restricted', {'sandboxRestricted': False})
        try:
            request('app/restart', {})
            raise AssertionError('Disabling the active sandbox silently restarted')
        except urllib.error.HTTPError as error:
            assert error.code == 409
            assert json.load(error)['errorCode'] == 'restart_requires_medium_process'
        assert request('health')['pid'] == health['pid']
        request('settings/sandbox-restricted', {'sandboxRestricted': True})
        observations.append('restart observes the disabled sandbox toggle before asynchronous persistence completes')

        backend_handle = process_handle(health['pid'])
        try:
            supervisor.terminate()  # Simulates forced console/launcher closure.
            supervisor.wait(timeout=5)
            assert kernel.WaitForSingleObject(backend_handle, 5000) == 0, 'Closing the launcher left a hidden Low backend alive'
        finally:
            kernel.CloseHandle(backend_handle)
        observations.append('forced launcher closure terminates its restricted backend tree')

        reopened = start()
        health, sandbox = ready()
        assert sandbox['boundaryActive'] and reopened.poll() is None
        stop(reopened, health['pid'])
        observations.append('reopen after forced closure recovers the stale lock and starts successfully')
        print(json.dumps({'result': 'PASS', 'checks': observations}))
    except BaseException:
        for path in sorted(temporary.glob('launcher-*.log')):
            print(path.name + ':\n' + path.read_text(encoding='utf-8', errors='replace'))
        raise
    finally:
        for job in jobs:
            kernel.CloseHandle(job)
        for process, log in launched:
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.terminate()
                process.wait(timeout=5)
            log.close()
        subprocess.run(['icacls', str(data), '/setintegritylevel', '(OI)(CI)M'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        # All recursive cleanup is confined to this script's explicitly created profile.
        assert temporary.parent == Path(tempfile.gettempdir()).resolve() and temporary.name.startswith('reimu-sandbox-startup-')
        for attempt in range(30):
            try:
                shutil.rmtree(temporary)
                break
            except PermissionError:
                if attempt == 29:
                    raise
                time.sleep(.1)


if __name__ == '__main__':
    main()
