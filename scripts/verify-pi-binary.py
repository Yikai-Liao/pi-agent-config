"""Run with: export TMPDIR="$HOME/code/.tmp"; uv run --offline --no-project python scripts/verify-pi-binary.py /path/to/pi

Linux/bubblewrap: every run has an empty cwd, disposable home, no host network,
no real credentials or session store. Only the plugin and settings inputs are
mounted read-only for profile tests. Never dump RPC, terminal, or stderr data.
"""
import json
import os
from pathlib import Path
import pty
import select
import shutil
import signal
import subprocess as sp
import sys
import tempfile
import termios
import time

HOME = Path.home()
ROOT = Path(os.environ.get('PI_BINARY_OUTPUT', HOME / 'code/.build/pi-binary')).resolve()
TMP = os.environ.get('TMPDIR', str(HOME / 'code/.tmp'))
PLUGINS = Path(os.environ.get('PI_BINARY_PLUGINS', Path(__file__).resolve().parents[1])).resolve()
SANDBOX = Path(__file__).with_name('pi-binary-sandbox.sh').resolve()
FIXTURE = Path(__file__).with_name('pi-binary-fixture.mjs').resolve()
RPC = ['--offline', '--no-session', '--mode', 'rpc']


def require(condition, what):
    if not condition:
        raise SystemExit('FAILED: ' + what)


def command(package, cache, *, profile=False, baseline=False, fixture=False):
    # No /usr/bin, host Bun, npm package, or Node in binary tests. Only the
    # comparison process gets Node and the original package as /pi.
    home = cache.parent / 'home'
    args = [SANDBOX, '--perms', '0755', '--dir', '/usr', '--ro-bind', '/usr/lib', '/usr/lib',
            '--ro-bind', package, '/pi', '--dir', '/empty', '--chdir', '/empty',
            '--bind', home, '/home', '--setenv', 'HOME', '/home',
            '--bind', cache, '/scratch', '--setenv', 'TMPDIR', '/scratch',
            '--setenv', 'PI_OFFLINE', '1', '--setenv', 'TERM', 'xterm-256color', '--setenv', 'PATH', '/tools:/usr/bin']
    if profile:
        args.extend(['--perms', '0755', '--dir', '/plugins'])
        for name in ('package.json', 'node_modules', 'extensions', 'agents', 'skills'):
            args.extend(['--ro-bind', PLUGINS / name, '/plugins/' + name])
        args.extend(['--setenv', 'OPENAI_API_KEY', 'offline-test'])
    if baseline:
        args.extend(['--perms', '0755', '--dir', '/tools', '--ro-bind', shutil.which('node'), '/tools/node'])
    if fixture:
        args.extend(['--ro-bind', FIXTURE, '/fixture.mjs', '--setenv', 'PI_BINARY_TEST', 'isolated'])
    return args + ['--'] + (['/tools/node', '/pi/dist/bundle/cli.js'] if baseline else ['/pi/pi'])


def discovery(cmd, label):
    data = b'{"id":"c","type":"get_commands"}\n{"id":"s","type":"get_state"}\n'
    start = time.monotonic()
    run = sp.run(cmd + RPC, input=data, capture_output=True, timeout=120)
    elapsed = time.monotonic() - start
    require(run.returncode == 0 and not run.stderr.strip(), label + ' startup/diagnostic')
    events = [json.loads(line) for line in run.stdout.split(b'\n') if line]
    require(not any(e['type'] == 'extension_error' for e in events), label + ' extension error')
    replies = {e['id']: e['data'] for e in events if e['type'] == 'response' and e.get('success')}
    names = sorted(c['name'] for c in replies['c']['commands'])
    state = replies['s']
    require('goal' not in names and all(names.count(n) == 1 for n in
            ['memory', 'effort', 'subagents', 'zentui', 'websearch']), label + ' commands')
    require((state['model']['provider'], state['model']['id'], state['thinkingLevel']) ==
            ('openai', 'gpt-6.3-astra', 'medium'), label + ' model or effort')
    print(f'{label}: {len(names)} commands, openai/gpt-6.3-astra medium; {elapsed:.3f}s incl. exit', flush=True)
    return names


def hooks(cmd):
    # Keep stdin open while Pi runs, and wait for protocol events, not guessed sleeps.
    with sp.Popen(cmd + RPC + ['-e', '/fixture.mjs'], stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE) as proc:
        def send(kind, **fields):
            proc.stdin.write((json.dumps(dict(id=kind, type=kind, **fields)) + '\n').encode())
            proc.stdin.flush()

        def until(kind, *, doctor=False):
            async_available = False
            for line in proc.stdout:
                event = json.loads(line)
                require(event['type'] != 'extension_error' and event.get('success') is not False,
                        'extension/RPC error while waiting for ' + kind)
                if event['type'] == 'message_end':
                    require(event['message'].get('stopReason') != 'error', 'offline SSE')
                    if doctor and b'async support: available' in line:
                        async_available = True
                if event['type'] == kind or (event['type'] == 'response' and event['id'] == kind):
                    if doctor:
                        require(event['data'].get('disposition') == 'handled' and async_available,
                                'subagent runner preflight')
                    return event.get('data')
            raise SystemExit('FAILED: early EOF waiting for ' + kind)

        signal.alarm(90)
        try:
            send('prompt', message='probe')
            until('agent_start')
            send('steer', message='pause this task')
            until('agent_settled')
            # A separate, synthetic long turn leaves an evictable prefix for the
            # real self-compact hook without modifying any compaction settings.
            send('prompt', message='padding ' * 12000)
            until('agent_settled')
            send('compact', customInstructions='offline test')
            result = until('compact')
            require(result['details']['kind'] == 'warm-prefix-summary' and
                    result['details']['metrics']['hook'] == 'session_before_compact', 'self-compact')
            # Read-only runner preflight; never launch a child agent.
            send('prompt', message='/subagents-doctor')
            until('prompt', doctor=True)
            proc.stdin.close()
            diagnostics = proc.stderr.read().splitlines()
            for marker in ('tools', 'photon', 'memory', 'quickjs', 'steer'):
                require(('probe:' + marker).encode() in diagnostics, marker)
            require(proc.wait(timeout=4) == 0, 'fixture exit')
        finally:
            signal.alarm(0)
            if proc.poll() is None:
                proc.kill()
    print('Mock SSE: Code Mode/QuickJS, memory, steer, compact passed; Photon resize and subagent preflight passed')


def terminal(cmd):
    master, slave = pty.openpty()
    termios.tcsetwinsize(slave, (40, 140))
    with sp.Popen(cmd + ['--offline', '--no-session', '--no-approve'], stdin=slave, stdout=slave, stderr=slave) as proc:
        os.close(slave)
        output = bytearray()
        ready = False
        deadline = time.monotonic() + 35
        try:
            while time.monotonic() < deadline and proc.poll() is None:
                if not select.select([master], [], [], 0.25)[0]:
                    continue
                try:
                    output.extend(os.read(master, 65536))
                except OSError:
                    break
                if not ready and b'gpt-6.3-astra' in output and b'\x1b[' in output:
                    ready = True
                    os.write(master, b'\x04')  # Ctrl-D at the empty prompt
            require(ready and proc.wait(timeout=3) == 0, 'TUI draw / Ctrl-D exit')
        finally:
            os.close(master)
            if proc.poll() is None:
                proc.kill()
    print('PTY: model rendered; Ctrl-D exit passed')


def main(binary):
    require(os.environ.get('TMPDIR') == TMP and binary.name == 'pi' and binary.is_relative_to(ROOT), 'path or TMPDIR')
    with binary.open('rb') as f:
        require(f.read(4) == b'\x7fELF', 'not ELF')
    with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
        node_cache, bun_cache = Path(tmp) / 'node', Path(tmp) / 'bun'
        node_cache.mkdir()
        bun_cache.mkdir()
        agent = Path(tmp) / 'home/.pi/agent'
        agent.mkdir(parents=True)
        empty = command(binary.parent, bun_cache)
        version = sp.run(empty + ['--version'], capture_output=True, timeout=10)
        require(version.returncode == 0 and version.stdout.strip() == b'1.12.0', 'version')
        print('ELF: 1.12.0, empty profile')
        pkg = Path(os.environ.get('PI_NPM_CLI') or shutil.which('pi')).resolve().parents[2]
        (agent / 'settings.json').write_text(json.dumps({
            'packages': ['/plugins'], 'defaultProvider': 'openai', 'defaultModel': 'gpt-6.3-astra',
            'defaultThinkingLevel': 'medium', 'defaultTools': ['+codemode'], 'codemode': {'mode': 'on'},
            'compaction': {'keepRecentTokens': 8000},
        }))
        reference = command(pkg, node_cache, profile=True, baseline=True)
        expected = discovery(reference, 'npm fresh Jiti')
        require(discovery(reference, 'npm reused Jiti') == expected, 'unstable npm reference')
        actual = command(binary.parent, bun_cache, profile=True)
        for label in ('binary fresh Jiti', 'binary reused Jiti'):
            require(discovery(actual, label) == expected, 'command names differ from npm reference')
        hooks(command(binary.parent, bun_cache, profile=True, fixture=True))
        terminal(actual)


if __name__ == '__main__':
    signal.signal(signal.SIGALRM, lambda *_: sys.exit('FAILED: RPC deadline'))
    try:
        main(Path(sys.argv[1]).resolve())
    except Exception as error:
        sys.exit('FAILED: ' + type(error).__name__ + ' (raw diagnostics suppressed)')
