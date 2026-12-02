#!/usr/bin/env python3
"""Actual container startup/stop/restart regression, with isolated volumes.

Run on the Linux Docker host. Creates only reimu-qa-* containers and temporary
directories; does not alter existing deployments or daemon configuration.
"""
import argparse
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import time
import urllib.request


def docker(*args):
    return subprocess.check_output(['docker', *args], text=True).strip()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--image', default='rikkahub-desktop-plus:0.2.2')
    options = parser.parse_args()
    name = f'reimu-qa-startup-{os.getpid()}'
    with tempfile.TemporaryDirectory(prefix='reimu-docker-startup-') as temp:
        root = Path(temp)
        data, readonly, tools = root/'data', root/'readonly', root/'bin'
        root.chmod(0o755)
        for path in (data, readonly, tools):
            path.mkdir()
            path.chmod(0o755)
        os.chown(data, 1000, 1000)
        (readonly/'canary').write_text('original')
        for command in ('open', 'xdg-open'):
            path = tools/command
            path.write_text('#!/bin/sh\necho unexpected-browser > /app/pc-data/browser-unexpected\n')
            path.chmod(0o755)
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]
        password = secrets.token_urlsafe(24)
        auth = None
        def request(path, body=None):
            headers = {'Authorization': f'Bearer {auth}'} if auth else {}
            if body is not None:
                headers['Content-Type'] = 'application/json'
            query = urllib.request.Request(f'http://127.0.0.1:{port}/api/{path}',
                data=json.dumps(body).encode() if body is not None else None, headers=headers)
            with urllib.request.urlopen(query, timeout=2) as response:
                return json.load(response)
        def ready():
            nonlocal auth
            deadline = time.monotonic()+30
            while time.monotonic()<deadline:
                try:
                    health = request('health')
                    auth = request('auth/token', {'password': password})['token']
                    sandbox = request('app/sandbox')
                    assert sandbox['mechanism']=='container_mounts' and sandbox['boundaryActive'], sandbox
                    return health, sandbox
                except Exception:
                    time.sleep(.1)
            raise AssertionError('Container did not become ready')
        def inspect():
            return json.loads(docker('inspect', name))[0]
        def remaining_tasks():
            output=docker('top',name,'-eo','pid')
            return [int(line.strip()) for line in output.splitlines() if line.strip().isdigit()]
        def running_host_pid(pid):
            try:
                return Path(f'/proc/{pid}/stat').read_text().rsplit(')',1)[1].split()[0]!='Z'
            except FileNotFoundError:
                return False
        try:
            # Deliberately override ENTRYPOINT to omit --no-open and give a fake
            # desktop. Container detection must still suppress desktop launch.
            docker('run','-d','--name',name,'--read-only','--user','1000:1000','--cap-drop','ALL',
                   '--security-opt','no-new-privileges:true','--init','--pids-limit','8192',
                   '--tmpfs','/tmp:rw,nosuid,size=256m','-v',f'{data}:/app/pc-data:rw',
                   '-v',f'{readonly}:/readonly:ro','-v',f'{tools}:/test-bin:ro',
                   '-p',f'127.0.0.1:{port}:11451','-e',f'RIKKAHUB_PASSWORD={password}',
                   '-e','RIKKAHUB_SANDBOX=restricted','-e','DISPLAY=:reimu-test',
                   '-e','PATH=/test-bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
                   '--entrypoint','/app/rikkahub-pc', options.image)
            health,sandbox=ready()
            time.sleep(.3)
            assert not (data/'browser-unexpected').exists(), 'Container attempted to launch a desktop browser without no-open'
            host=inspect()['HostConfig']
            assert host['ReadonlyRootfs'] and host['Memory']==0 and host['NanoCpus']==0 and host['PidsLimit']==8192
            assert sandbox['resources']['processLimit']==8192 and sandbox['resources']['memoryBytes'] is None
            assert sandbox['syscalls']=={'filtered':True,'noNewPrivileges':True}
            command='''test "$(id -u)" = 1000 && touch /app/pc-data/allowed && ! touch /app/outside && ! touch /readonly/escape'''
            subprocess.run(['docker','exec',name,'sh','-c',command],check=True,capture_output=True)
            code=docker('exec',name,'curl','-s','-o','/tmp/restart-result','-w','%{http_code}','-X','POST','http://127.0.0.1:11451/api/app/restart')
            assert code=='400', 'Container internal restart should require container restart'
            assert request('health')['pid']==health['pid']
            checks=['container suppresses browser launch even with a desktop environment and no no-open',
                    'read-only root/non-root/seccomp/mounts/resources remain enforced',
                    'internal restart is explicitly rejected without stopping service']
            docker('exec',name,'sh','-c','sleep 120 >/dev/null 2>&1 &')
            tasks=remaining_tasks()
            docker('stop','-t','15',name)
            assert inspect()['State']['ExitCode']==0, 'Container did not stop cleanly'
            assert not (data/'pc-server.lock').exists(), 'Clean Docker stop left a data lock'
            assert not any(running_host_pid(pid) for pid in tasks), 'Container stop left a process alive'
            docker('start',name)
            health,_=ready()
            checks.append('normal stop reaps all container tasks and removes the instance lock; start succeeds')
            docker('exec',name,'sh','-c','sleep 120 >/dev/null 2>&1 &')
            tasks=remaining_tasks()
            docker('kill',name)
            assert inspect()['State']['ExitCode']==137
            assert not any(running_host_pid(pid) for pid in tasks), 'Forced container stop left a process alive'
            docker('start',name)
            health,_=ready()
            checks.append('forced container stop reaps tasks; restart recovers the stale lock')
            assert (readonly/'canary').read_text()=='original'
            assert not (data/'browser-unexpected').exists()
            print(json.dumps({'result':'PASS','checks':checks,'image':options.image,'architecture':'amd64'}))
        finally:
            subprocess.run(['docker','stop','-t','15',name],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            subprocess.run(['docker','rm','-f',name],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)


if __name__=='__main__':
    main()
