#!/usr/bin/env python3
"""Default exe launch (no --no-open): real browser executes an isolated page.

Uses a temporary app profile and an HTTP beacon. Does not change browser
associations, settings, or the user's conversations. The test page closes its
own tab when the browser permits it; its unique title supports precise cleanup.
"""
import argparse
import ctypes
from ctypes import wintypes
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import urllib.request
import uuid


def main():
    if os.name != 'nt':
        raise SystemExit('Windows-only integration test')
    parser = argparse.ArgumentParser()
    parser.add_argument('--exe', type=Path, default=Path(__file__).resolve().parent.parent/'dist/rikkahub-pc.exe')
    args = parser.parse_args()
    exe = args.exe.resolve(strict=True)
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    advapi = ctypes.WinDLL('advapi32', use_last_error=True)
    kernel.SetErrorMode.argtypes = [wintypes.UINT]
    kernel.SetErrorMode.restype = wintypes.UINT
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    advapi.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
    advapi.GetTokenInformation.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
    advapi.GetSidSubAuthorityCount.argtypes = [ctypes.c_void_p]
    advapi.GetSidSubAuthorityCount.restype = ctypes.POINTER(ctypes.c_ubyte)
    advapi.GetSidSubAuthority.argtypes = [ctypes.c_void_p, wintypes.DWORD]
    advapi.GetSidSubAuthority.restype = ctypes.POINTER(wintypes.DWORD)

    def integrity(pid):
        process = kernel.OpenProcess(0x1000, False, pid)
        if not process:
            raise ctypes.WinError(ctypes.get_last_error())
        token = wintypes.HANDLE()
        try:
            if not advapi.OpenProcessToken(process, 8, ctypes.byref(token)):
                raise ctypes.WinError(ctypes.get_last_error())
            buffer = ctypes.create_string_buffer(4096)
            size = wintypes.DWORD()
            if not advapi.GetTokenInformation(token, 25, buffer, len(buffer), ctypes.byref(size)):
                raise ctypes.WinError(ctypes.get_last_error())
            sid = ctypes.c_void_p.from_buffer(buffer).value
            count = advapi.GetSidSubAuthorityCount(sid)[0]
            return advapi.GetSidSubAuthority(sid, count-1)[0]
        finally:
            if token:
                kernel.CloseHandle(token)
            kernel.CloseHandle(process)

    visited = threading.Event()
    nonce = uuid.uuid4().hex
    title = 'Reimu browser smoke ' + nonce

    class Beacon(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path != '/' + nonce:
                self.send_error(404)
                return
            visited.set()
            self.send_response(200)
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()
            self.wfile.write(b'ok')

        def log_message(self, *args):
            pass

    beacon = ThreadingHTTPServer(('127.0.0.1', 0), Beacon)
    thread = threading.Thread(target=beacon.serve_forever, daemon=True)
    thread.start()
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        port = listener.getsockname()[1]
    temporary = Path(tempfile.mkdtemp(prefix='reimu-browser-startup-')).resolve()
    data, web = temporary/'data', temporary/'web'
    data.mkdir()
    web.mkdir()
    (data/'state.json').write_text(json.dumps({'settings': {'sandboxRestricted': True}}), encoding='utf-8')
    (data/'ui-origin.json').write_text(json.dumps({'v': 1, 'origin': f'http://localhost:{port}', 'updatedAt': int(time.time()*1000)}), encoding='utf-8')
    (web/'index.html').write_text(f'''<!doctype html><html><head><title>{title}</title></head>
<body>Browser startup verified. This isolated test tab can be closed.
<script>fetch('http://127.0.0.1:{beacon.server_port}/{nonce}')
.then(()=>setTimeout(()=>window.close(),300));</script></body></html>''', encoding='utf-8')
    env = dict(os.environ, RIKKAHUB_PC_DATA_DIR=str(data), RIKKAHUB_WEBUI_DIR=str(web), RIKKAHUB_ANALYTICS='0', PORT=str(port))
    for key in ('RIKKAHUB_SANDBOX', 'RIKKAHUB_SANDBOX_LAUNCHED', 'RIKKAHUB_SANDBOX_SUPERVISED', 'RIKKAHUB_SHELL', 'RIKKAHUB_SHELL_JOB_NAME'):
        env.pop(key, None)
    old_error_mode = kernel.SetErrorMode(3)
    process = None
    report = None
    try:
        with open(temporary/'launch.log', 'wb') as log:
            # Deliberately no --no-open and no outer kill Job: launching the
            # user's browser must never put that browser in a test resource Job.
            process = subprocess.Popen([str(exe)], cwd=exe.parent, env=env, stdout=log, stderr=log)
            deadline = time.monotonic()+20
            while time.monotonic() < deadline:
                try:
                    with urllib.request.urlopen(f'http://127.0.0.1:{port}/api/health', timeout=1) as response:
                        health = json.load(response)
                    with urllib.request.urlopen(f'http://127.0.0.1:{port}/api/app/sandbox', timeout=1) as response:
                        sandbox = json.load(response)
                    break
                except Exception:
                    time.sleep(.05)
            else:
                raise AssertionError('Sandbox backend did not start')
            assert visited.wait(15), 'Default browser did not execute the automatically opened page'
            output = (temporary/'launch.log').read_text(encoding='utf-8', errors='replace')
            assert f'普通权限启动进程打开(pid {process.pid})' in output, output
            assert integrity(process.pid) >= 0x2000, 'Browser owner is not a normal desktop process'
            assert integrity(health['pid']) == 0x1000, 'Backend lost Low integrity protection'
            assert sandbox['boundaryActive'] and sandbox['resources']['processLimit'] == 4096, sandbox
            report = {'result': 'PASS', 'automaticBrowserPageExecuted': True, 'browserOwnerIntegrity': 'Medium',
                      'backendIntegrity': 'Low', 'sandboxActive': True, 'browserTabTitle': title}
    finally:
        if process:
            try:
                request = urllib.request.Request(f'http://127.0.0.1:{port}/api/app/shutdown', method='POST')
                with urllib.request.urlopen(request, timeout=3):
                    pass
            except Exception:
                pass
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.terminate()
                process.wait(timeout=5)
        kernel.SetErrorMode(old_error_mode)
        beacon.shutdown()
        beacon.server_close()
        subprocess.run(['icacls', str(data), '/setintegritylevel', '(OI)(CI)M'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        assert temporary.parent == Path(tempfile.gettempdir()).resolve() and temporary.name.startswith('reimu-browser-startup-')
        for attempt in range(30):
            try:
                shutil.rmtree(temporary)
                break
            except PermissionError:
                if attempt == 29:
                    raise
                time.sleep(.1)
    print(json.dumps(report))


if __name__ == '__main__':
    main()
