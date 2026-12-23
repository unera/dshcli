#!/usr/bin/env python3
"""End-to-end CLI tests against the fake host (test/serve-fake.mjs).

Run: python3 test/cli_test.py
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
CLI = os.path.join(ROOT, 'cli', 'dshcli')
FAKE = os.path.join(HERE, 'serve-fake.mjs')
with open(os.path.join(ROOT, 'package.json')) as _fh:
    PKG_VERSION = json.load(_fh)['version']

tmp = tempfile.mkdtemp(prefix='dshcli-cli-test-')
SOCK = os.path.join(tmp, 'dshcli.sock')
FAILED = []
PASSED = 0


def run(args, stdin=None, sock=SOCK, timeout=20, env_extra=None):
    env = dict(os.environ, DSHCLI_SOCKET=sock)
    if env_extra:
        env.update(env_extra)
    proc = subprocess.run([CLI] + args, input=stdin, capture_output=True, text=True, env=env, timeout=timeout)
    return proc.returncode, proc.stdout, proc.stderr


def check(cond, what):
    global PASSED
    if cond:
        PASSED += 1
    else:
        FAILED.append(what)
        print('FAIL:', what)


def eq(actual, expected, what):
    check(actual == expected, f'{what}: expected {expected!r}, got {actual!r}')


def has(text, needle, what):
    check(needle in text, f'{what}: missing {needle!r} in {text!r}')


fake = subprocess.Popen(['node', FAKE, SOCK], env=dict(os.environ, FAKE_LIFETIME_MS='120000'))
for _ in range(100):
    if os.path.exists(SOCK):
        break
    time.sleep(0.05)
if not os.path.exists(SOCK):
    sys.exit('fake host did not start')

try:
    # ping
    rc, out, err = run(['ping'])
    eq(rc, 0, 'ping exit')
    eq(out.strip().split()[1], PKG_VERSION, 'ping version matches package.json')
    rc, out, err = run(['-V'])
    eq(rc, 0, 'version exit')
    eq(out.strip(), PKG_VERSION, 'CLI version matches package.json')
    rc, out, err = run(['ping', '-o', 'json'])
    eq(json.loads(out)['name'], 'dshcli', 'ping json')

    # ls
    rc, out, err = run(['ls'])
    eq(rc, 0, 'ls exit')
    has(out, 'session-aaa', 'ls text id')
    has(out, 'Alpha', 'ls text title')
    rc, out, err = run(['ls', '-o', 'json'])
    eq(json.loads(out)['items'][0]['title'], 'Alpha', 'ls json title')
    rc, out, err = run(['-o', 'yaml', 'ls'])
    eq(rc, 0, 'ls yaml exit')
    has(out, 'sessionId: session-aaa', 'ls yaml id')

    # session show
    rc, out, err = run(['session', 'show', 'aaa', '-o', 'json'])
    eq(json.loads(out)['item']['sessionId'], 'session-aaa', 'show by prefix')
    rc, out, err = run(['session', 'show', 'nope'])
    eq(rc, 1, 'show unknown session exit')
    has(err, 'session-not-found', 'show unknown error')

    # session new
    rc, out, err = run(['session', 'new', 'Мой тест', '--cwd', '/home/dsh/work', '-o', 'json'])
    eq(rc, 0, 'new exit')
    made = json.loads(out)
    eq(made.get('sessionId'), 'session-new-1', 'new sessionId')
    eq(made.get('title'), 'Мой тест', 'new title')
    rc, out, err = run(['session', 'new', '-i', 'json', '-o', 'json'],
                       stdin='{"title":"Из JSON","cwd":"/tmp","agentPreset":"assistant"}')
    eq(rc, 0, 'new -i json exit')
    made = json.loads(out)
    eq(made.get('title'), 'Из JSON', 'new -i title')
    eq(made.get('agentPreset'), 'assistant', 'new -i preset')
    rc, out, err = run(['session', 'new', '-i', 'json', '-o', 'json'], stdin='{"preset":"assistant"}')
    eq(rc, 0, 'new -i preset alias exit')
    eq(json.loads(out).get('agentPreset'), 'assistant', 'new -i preset alias')
    rc, out, err = run(['session', 'new', '-i', 'json'], stdin='{"cwd":"/tmp","workspace":"w1"}')
    eq(rc, 1, 'new cwd+workspace conflict exit')
    has(err, 'mutually exclusive', 'new cwd+workspace conflict message')

    # rename
    rc, out, err = run(['session', 'rename', 'aaa', 'Новое имя'])
    eq(rc, 0, 'rename exit')
    has(out, 'Новое имя', 'rename text')

    # message
    rc, out, err = run(['session', 'message', 'aaa', 'привет', '-o', 'json'])
    eq(rc, 0, 'message exit')
    res = json.loads(out)
    eq(res['mode'], 'queue', 'message mode')
    eq(res['accepted'], True, 'message accepted')
    check(isinstance(res['turn'], int), 'message turn is int')
    check(bool(res['messageId']), 'message id present')
    rc, out, err = run(['session', 'message', 'aaa', '--mode', 'steer', 'x', '-o', 'json'])
    eq(json.loads(out)['mode'], 'steer', 'steer mode')
    rc, out, err = run(['session', 'message', 'aaa'], stdin='из stdin')
    eq(rc, 0, 'message stdin exit')
    has(out, 'ok session-aaa', 'message text')
    rc, out, err = run(['session', 'message', 'aaa', '   '])
    eq(rc, 1, 'message empty text exit')
    rc, out, err = run(['session', 'message', 'aaa', '-i', 'yaml', '-o', 'json'],
                       stdin='sessionId: aaa\ntext: из yaml\nmode: steer\n')
    eq(json.loads(out)['mode'], 'steer', 'message -i yaml')
    rc, out, err = run(['session', 'message', 'aaa', '--', '-o'])
    eq(rc, 0, 'message text starting with dash via -- exit')
    rc, out, err = run(['session', 'note', 'aaa', '--', '-h'])
    eq(rc, 0, 'note text -h via -- exit')
    rc, out, err = run(['session', 'show', 'aaa', '--', '-o'], env_extra={'LANG': 'C', 'LC_ALL': '', 'LC_MESSAGES': '', 'DSHCLI_LANG': ''})
    eq(rc, 1, 'show rejects extra positional after --')
    has(err, 'session show <session>', 'show extra positional after --')

    # note (waking and quiet)
    rc, out, err = run(['session', 'note', 'aaa', 'записка', '-o', 'json'])
    eq(rc, 0, 'note exit')
    res = json.loads(out)
    eq(res['wake'], True, 'note wake')
    eq(res['accepted'], True, 'note accepted')
    check(isinstance(res['turn'], int), 'note turn is int')
    rc, out, err = run(['session', 'note', 'aaa', 'контекст', '--no-wake', '-o', 'json'])
    res = json.loads(out)
    eq(res['wake'], False, 'note no-wake')
    eq(res['pending'], True, 'note no-wake pending')
    rc, out, err = run(['session', 'note', 'aaa'], stdin='записка из stdin')
    eq(rc, 0, 'note stdin exit')
    has(out, 'note ', 'note text')
    rc, out, err = run(['session', 'note', 'aaa', '   '])
    eq(rc, 1, 'note empty exit')

    # access levels forwarded from DSH_ACCESS / DSH_SESSION_ID
    ro_env = {'DSH_ACCESS': 'ro', 'DSH_SESSION_ID': 'session-aaa'}
    rc, out, err = run(['ls'], env_extra=ro_env)
    eq(rc, 0, 'ro allows ls')
    rc, out, err = run(['session', 'message', 'aaa', 'x'], env_extra=ro_env)
    eq(rc, 1, 'ro forbids message')
    has(err, 'forbidden', 'ro message error code')
    rc, out, err = run(['session', 'new', 'x'], env_extra=ro_env)
    eq(rc, 1, 'ro forbids session new')
    has(err, 'forbidden', 'ro create error code')
    rc, out, err = run(['session', 'unarchive', 'session-hidden-1'], env_extra=ro_env)
    eq(rc, 1, 'ro forbids unarchive')
    rc, out, err = run(['prompt', 'aaa'], env_extra=ro_env)
    eq(rc, 0, 'ro allows prompt')
    rw_env = {'DSH_ACCESS': 'rw', 'DSH_SESSION_ID': 'session-aaa'}
    rc, out, err = run(['session', 'note', 'aaa', 'заметка', '--no-wake'], env_extra=rw_env)
    eq(rc, 0, 'rw allows note to own session')
    rc, out, err = run(['session', 'new', 'x'], env_extra=rw_env)
    eq(rc, 1, 'rw forbids session new')
    has(err, 'forbidden', 'rw create error code')
    rc, out, err = run(['session', 'message', 'session-bbb', 'x'], env_extra=rw_env)
    eq(rc, 1, 'rw forbids message to foreign session')
    has(err, 'forbidden', 'rw foreign message error code')
    rc, out, err = run(['tools', 'call', 'echo'], stdin='{"text":"hi"}', env_extra=rw_env)
    eq(rc, 1, 'rw forbids unscoped tool_call')
    rc, out, err = run(['tools', 'call', 'echo', '--session', 'aaa'], stdin='{"text":"hi"}', env_extra=rw_env)
    eq(rc, 0, 'rw allows tool_call in own session')
    rc, out, err = run(['session', 'note', 'aaa', 'x'], env_extra={'DSH_ACCESS': 'rw'})
    eq(rc, 1, 'rw without caller session cannot write')
    rc, out, err = run(['ls'], env_extra={'DSH_ACCESS': 'god'})
    eq(rc, 1, 'invalid DSH_ACCESS value rejected')
    has(err, 'bad-request', 'invalid access error code')

    # archive / unarchive
    rc, out, err = run(['session', 'archive', 'aaa'])
    eq(rc, 1, 'archive active session without stop exit')
    has(err, 'workspace/session-active', 'archive active session error code')
    rc, out, err = run(['session', 'archive', 'aaa', '--stop'])
    eq(rc, 0, 'archive with --stop exit')
    has(out, 'archived', 'archive text')
    rc, out, err = run(['ls', '-o', 'json'])
    eq(json.loads(out)['items'][0]['archived'], True, 'ls shows archived flag')
    rc, out, err = run(['ls'])
    has(out, '[archived]', 'ls text marks archived')
    rc, out, err = run(['session', 'unarchive', 'aaa'])
    eq(rc, 0, 'unarchive exit')
    has(out, 'unarchived', 'unarchive text')
    rc, out, err = run(['ls', '-o', 'json'])
    eq(json.loads(out)['items'][0]['archived'], False, 'ls archived false after unarchive')
    rc, out, err = run(['session', 'unarchive', 'session-hidden-1'])
    eq(rc, 0, 'unarchive raw id fallback exit')
    rc, out, err = run(['help', 'session archive'])
    eq(rc, 0, 'help session archive exit')
    has(out, 'archivedSessionIds', 'help session archive text')

    # cancel / search
    rc, out, err = run(['session', 'cancel', 'aaa'])
    eq(rc, 0, 'cancel exit')
    has(out, 'cancelled', 'cancel text')
    rc, out, err = run(['session', 'search', 'hit', '-o', 'json'])
    eq(json.loads(out)['items'][0]['snippet'], 'hit hit', 'search result')
    rc, out, err = run(['session', 'search', 'hit'])
    has(out, 'session-aaa: hit hit', 'search text')

    # tools
    rc, out, err = run(['tools', 'list'])
    eq(rc, 0, 'tools list exit')
    has(out, 'echo:', 'tools list text')
    rc, out, err = run(['tools', 'list', '--session', 'aaa'])
    has(out, 'scoped:', 'tools list session')
    rc, out, err = run(['tools', 'show', 'echo', '-o', 'json'])
    eq(json.loads(out)['name'], 'echo', 'tools show json')
    rc, out, err = run(['tools', 'show', 'echo'])
    has(out, 'Echo the text back.', 'tools show text')
    has(out, 'parameters:', 'tools show parameters')
    rc, out, err = run(['tools', 'show', 'nope'])
    eq(rc, 1, 'tools show unknown exit')
    rc, out, err = run(['tools', 'call', 'echo'], stdin='{"text":"hi"}')
    eq(rc, 0, 'tools call exit')
    has(out, 'echo:{"text":"hi"}', 'tools call text')
    rc, out, err = run(['tools', 'call', 'echo', '-i', 'yaml', '--session', 'aaa', '-o', 'json'],
                       stdin='text: hi\n')
    res = json.loads(out)
    eq(res['isError'], False, 'tools call session ok')
    eq(res['sessionId'], 'session-aaa', 'tools call session id')
    eq(res['meta']['agent'], 'session-aaa', 'tools call ran under the agent')
    rc, out, err = run(['tools', 'call', 'echo', '{"text":"fail"}'])
    eq(rc, 1, 'tools call error exit')
    has(err, 'ECHO_FAIL', 'tools call error stderr')
    rc, out, err = run(['tools', 'call', 'nope'])
    eq(rc, 1, 'tools call unknown exit')
    rc, out, err = run(['tools', 'call', 'dshcli', '--session', 'aaa', '-o', 'json'], stdin='{"command":"ls"}')
    eq(rc, 0, 'native dshcli tool call exit')
    dshcli_call = json.loads(out)
    eq(dshcli_call['isError'], False, 'native tool not error')
    eq(dshcli_call['value']['command'], 'ls', 'native tool command echo')
    eq(dshcli_call['value']['result']['items'][0]['sessionId'], 'session-aaa', 'native tool result')
    rc, out, err = run(['tools', 'call', 'dshcli', '--session', 'aaa', '{"command":"show"}'])
    eq(rc, 0, 'native tool show default session exit')
    has(out, 'session-aaa', 'native tool show output')
    rc, out, err = run(['tools', 'call', 'dshcli', '--session', 'aaa', '{"command":"nope"}'])
    eq(rc, 1, 'native tool bad command exit')

    # prompt
    rc, out, err = run(['prompt'])
    eq(rc, 0, 'prompt global exit')
    has(out, 'dshcli', 'prompt global has dshcli section')
    rc, out, err = run(['prompt', 'aaa', '-o', 'json'])
    res = json.loads(out)
    eq(res['sessionId'], 'session-aaa', 'prompt session id')
    eq([s['name'] for s in res['sections']], ['harness:identity', 'dshcli'], 'prompt section names')
    has(res['sections'][1]['text'], 'session-aaa', 'prompt session-scoped section')
    rc, out, err = run(['prompt', 'aaa', '--sections'])
    has(out, '=== dshcli (order 5200) ===', 'prompt --sections')
    rc, out, err = run(['prompt', 'aaa', '-o', 'yaml'])
    has(out, 'name: harness:identity', 'prompt yaml attribution')

    # cat
    rc, out, err = run(['cat', 'aaa'])
    eq(rc, 0, 'cat exit')
    has(out, '== user [', 'cat user')
    has(out, '== assistant [', 'cat assistant')
    has(out, '-- tool call bash ', 'cat tool call')
    has(out, '[image: pic.png image/png 2x2 8B id=att-1]', 'cat image ref')
    has(out, '-- tool result ', 'cat tool result')
    rc, out, err = run(['cat', 'aaa', '--reasoning'])
    has(out, '[reasoning] думаю', 'cat reasoning')
    rc, out, err = run(['cat', 'aaa', '--all'])
    has(out, 'turn/end', 'cat --all')
    rc, out, err = run(['cat', 'aaa', '-o', 'json'])
    eq(len(json.loads(out)['records']), 6, 'cat json records')
    attdir = os.path.join(tmp, 'att')
    rc, out, err = run(['cat', 'aaa', '--attachments', attdir])
    eq(rc, 0, 'cat attachments exit')
    with open(os.path.join(attdir, 'pic.png'), 'rb') as fh:
        eq(fh.read(), b'PNGDATA1', 'cat attachment bytes')
    has(out, os.path.join(attdir, 'pic.png'), 'cat attachment path in text')

    # rpc / help / errors
    rc, out, err = run(['rpc', 'methods'])
    has(out, 'session.message', 'rpc methods')
    rc, out, err = run(['rpc', 'session.list', '{}'])
    eq(rc, 0, 'rpc session.list exit')
    rc, out, err = run(['rpc', 'session.message', '{"sessionId":"aaa","text":"x","mode":"round"}'])
    eq(rc, 1, 'rpc invalid mode exit')
    has(err, 'bad-request', 'rpc invalid mode code')
    rc, out, err = run(['nope'])
    eq(rc, 1, 'unknown command exit')
    rc, out, err = run(['ls', '--bogus'])
    eq(rc, 1, 'unknown option exit')
    rc, out, err = run(['ping'], sock=os.path.join(tmp, 'missing.sock'))
    eq(rc, 1, 'no socket exit')
    rc, out, err = run(['help', 'cat'])
    eq(rc, 0, 'help cat exit')
    has(out, 'dshcli cat <session>', 'help cat text')
    rc, out, err = run(['help', 'nope'])
    eq(rc, 1, 'help unknown exit')
    for topic in ('session', 'session message', 'session note', 'tools', 'prompt', 'completion', 'list' if False else 'watch'):
        rc, out, err = run(['help'] + topic.split())
        eq(rc, 0, f'help {topic} exit')
        check(len(out) > 40, f'help {topic} non-empty')
    rc, out, err = run(['--help'], env_extra={'LANG': 'C', 'LC_ALL': '', 'LC_MESSAGES': '', 'DSHCLI_LANG': ''})
    eq(rc, 0, '--help exit')
    has(out, 'usage: dshcli', '--help text')
    rc, out, err = run(['--timeout', '-1', 'ping'])
    eq(rc, 1, 'negative timeout exit')
    rc, out, err = run(['--timeout', 'nan', 'ping'])
    eq(rc, 1, 'nan timeout exit')
    notdir = os.path.join(tmp, 'notadir')
    with open(notdir, 'w') as fh:
        fh.write('x')
    rc, out, err = run(['cat', 'aaa', '--attachments', notdir])
    eq(rc, 1, 'attachments dir is a file exit')
    has(err, 'dshcli:', 'attachments dir error is a CliError, not a traceback')
    check('Traceback' not in err, 'no python traceback on attachments dir error')

    # localization: locale ru -> Russian help/messages, C/POSIX -> English
    rc, out, err = run(['help'], env_extra={'LANG': 'ru_RU.UTF-8', 'LC_ALL': '', 'LC_MESSAGES': '', 'DSHCLI_LANG': ''})
    has(out, 'использование:', 'ru help')
    rc, out, err = run(['session', 'message', 'aaa', '   '], env_extra={'LANG': 'ru_RU.UTF-8', 'LC_ALL': '', 'LC_MESSAGES': '', 'DSHCLI_LANG': ''})
    eq(rc, 1, 'ru error exit')
    has(err, 'текст пуст', 'ru error message')
    rc, out, err = run(['help'], env_extra={'LANG': 'C', 'LC_ALL': '', 'LC_MESSAGES': '', 'DSHCLI_LANG': ''})
    has(out, 'usage: dshcli', 'en help')
    rc, out, err = run(['help', 'cat'], env_extra={'DSHCLI_LANG': 'ru'})
    has(out, 'Печатает всю историю сессии', 'ru topic help override')
    rc, out, err = run(['help'], env_extra={'LANG': 'ru_RU.UTF-8', 'DSHCLI_LANG': 'en'})
    has(out, 'usage: dshcli', 'DSHCLI_LANG overrides locale')

    # completions
    def comp(words, with_desc=False):
        prefix = ['__complete'] + (['--with-desc'] if with_desc else []) + ['--']
        rc, out, err = run(prefix + words)
        eq(rc, 0, f'complete {words} exit')
        eq(err, '', f'complete {words} stderr')
        return [line.split('\t')[0] for line in out.splitlines() if line]

    eq(comp(['']), ['ls', 'session', 'tools', 'cat', 'prompt', 'watch', 'ping', 'rpc', 'completion', 'mcp', 'help'], 'complete top')
    has(comp(['se']), 'session', 'complete top prefix')
    eq(comp(['session', '']), ['list', 'show', 'new', 'rename', 'message', 'steer', 'note', 'cancel', 'archive', 'unarchive', 'search'], 'complete session sub')
    has(comp(['tools', '']), 'show', 'complete tools sub')
    has(comp(['cat', 'session-a']), 'session-aaa', 'complete session by id prefix')
    has(comp(['session', 'note', '4af'] if False else ['session', 'note', 'session-b']), 'session-bbb', 'complete session bare prefix')
    has(comp(['watch', 'session.t']), 'session.title', 'complete watch event')
    has(comp(['session', 'new', '--']), '--cwd', 'complete new option')
    has(comp(['session', 'note', '--']), '--no-wake', 'complete note --no-wake')
    has(comp(['session', 'ar']), 'archive', 'complete session archive')
    has(comp(['session', 'archive', '--']), '--stop', 'complete archive --stop')
    has(comp(['session', 'message', '--']), '--mode', 'complete message --mode')
    has(comp(['cat', 'aaa' if False else 'aa']), 'session-aaa', 'complete session bare prefix')
    has(comp(['tools', 'call', '--session', 'aaa', 'sco']), 'scoped', 'complete tool with session')
    eq(comp(['-o', '']), ['text', 'json', 'yaml'], 'complete -o values')
    eq(comp(['--mode', '']), ['queue', 'steer'], 'complete mode values')
    desc = run(['__complete', '--with-desc', '--', ''])[1]
    has(desc, 'session\tsession commands', 'complete descriptions')
    rc, out, err = run(['completion', 'bash'])
    eq(rc, 0, 'completion bash exit')
    has(out, 'complete -o default -F _dshcli_completions dshcli', 'bash script')
    rc, out, err = run(['completion', 'zsh'])
    eq(rc, 0, 'completion zsh exit')
    has(out, '_describe -t dshcli', 'zsh script')
    rc, out, err = run(['completion', 'fish'])
    eq(rc, 1, 'completion unknown shell exit')

    # stdio MCP bridge: raw JSON-RPC over stdin/stdout to the same socket
    env = dict(os.environ, DSHCLI_SOCKET=SOCK)
    bridge = subprocess.Popen([CLI, 'mcp'], env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    def bridge_send(frame):
        bridge.stdin.write(json.dumps(frame) + '\n')
        bridge.stdin.flush()
        return json.loads(bridge.stdout.readline())
    initr = bridge_send({'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {'protocolVersion': '2025-06-18', 'capabilities': {}, 'clientInfo': {'name': 't', 'version': '1'}}})
    eq(initr['result']['serverInfo']['name'], 'dshcli', 'mcp bridge initialize')
    tools = bridge_send({'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list', 'params': {}})
    has(json.dumps(tools), 'session_message', 'mcp bridge tools/list')
    called = bridge_send({'jsonrpc': '2.0', 'id': 3, 'method': 'tools/call', 'params': {'name': 'session_list', 'arguments': {}}})
    eq(called['result']['structuredContent']['items'][0]['sessionId'], 'session-aaa', 'mcp bridge tools/call')
    bridge.stdin.close()
    bridge.wait(timeout=5)
    eq(bridge.returncode, 0, 'mcp bridge exits cleanly on stdin EOF')

    # watch: the fake host emits session.created (~0.6s) and session.title (~1.2s)
    env = dict(os.environ, DSHCLI_SOCKET=SOCK)
    watcher = subprocess.Popen([CLI, '--timeout', '1', 'watch', 'session.title'], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    time.sleep(2.0)
    check(watcher.poll() is None, 'watch survives longer than --timeout once subscribed')
    watcher.terminate()
    out, err = watcher.communicate(timeout=5)
    has(out, 'session.title {"sessionId": "session-aaa", "title": "Renamed ', 'watch line')
finally:
    fake.terminate()
    try:
        fake.wait(timeout=5)
    except subprocess.TimeoutExpired:
        fake.kill()
    shutil.rmtree(tmp, ignore_errors=True)

print(f'passed: {PASSED}, failed: {len(FAILED)}')
sys.exit(1 if FAILED else 0)
