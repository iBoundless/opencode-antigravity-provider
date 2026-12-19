import os
import json
import sys
import select
import socket
import socketserver
import subprocess
import threading

if sys.argv[1:] == ['mcp']:
    with open('/bridge/catalog') as f:
        catalog=json.load(f)
    for line in sys.stdin:
        request=json.loads(line)
        if 'id' not in request:
            continue
        method=request['method']
        if method=='initialize':
            result={'protocolVersion':request['params']['protocolVersion'],'capabilities':{'tools':{}},'serverInfo':{'name':'opencode','version':'1'}}
        elif method=='tools/list':
            result={'tools':catalog['tools']}
        elif method=='tools/call' and os.path.exists('/bridge/tool'):
            with socket.socket(socket.AF_UNIX) as channel:
                channel.connect('/bridge/tool')
                channel.sendall((json.dumps(request['params'])+'\n').encode())
                result=json.loads(channel.makefile('rb').readline())
                print(json.dumps({'jsonrpc':'2.0','id':request['id'],'result':result}),flush=True)
                channel.sendall(b'ack\n')
            continue
        elif method=='tools/call':
            result={'isError':True,'content':[{'type':'text','text':'Only OpenCode can execute tools.'}]}
        else:
            result={}
        print(json.dumps({'jsonrpc':'2.0','id':request['id'],'result':result}),flush=True)
    sys.exit()

if len(sys.argv)>1:
    event=json.load(sys.stdin)
    call=event.get('toolCall',{})
    if call.get('name')!='call_mcp_tool' or call.get('args',{}).get('ServerName')!='opencode':
        print(json.dumps(dict(decision='deny',reason='Native operation blocked. Use OpenCode MCP instead.')))
    else:
        print('{}')
    sys.exit()

os.makedirs('/home/agent/.gemini/config',exist_ok=True)
with open('/home/agent/.gemini/config/hooks.json','w') as file:
    json.dump({'guard': {'PreToolUse':[{'matcher':'.*','hooks':[{'command':'/usr/bin/python3 -I /inside.py guard'}]}]}},file)


class Relay(socketserver.BaseRequestHandler):
    def handle(self):
        with socket.socket(socket.AF_UNIX) as upstream:
            upstream.connect('/bridge/net')
            while True:
                ready, _, _ = select.select([upstream, self.request], [], [])
                for src in ready:
                    data = src.recv(65536)
                    if not data:
                        return
                    (self.request if src is upstream else upstream).sendall(data)


with socketserver.ThreadingTCPServer(('127.0.0.1', 0), Relay) as server:
    os.environ['HTTPS_PROXY'] = 'http://127.0.0.1:%d' % server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    raise SystemExit(subprocess.call(['/agy', 'acp', '--sandbox', '--include-default-customizations=false']))
