import json
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

mode = 'invalid'
logins = logouts = 0
def expiry():
    return (datetime.now(timezone.utc) + timedelta(hours=8)).isoformat().replace('+00:00', 'Z')

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def reply(self, data, status=200):
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def do_POST(self):
        global mode, logins, logouts
        data = json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0))) or '{}')
        if self.path == '/test/mode':
            mode = data['mode']
            return self.reply({})
        if self.path == '/api/desktop/auth/start':
            return self.reply({'authorizationURL': f'http://127.0.0.1:{self.server.server_port}/auth/desktop/start', 'transactionId': 'expected'})
        if self.path == '/api/desktop/auth/exchange':
            logins += 1
            return self.reply({'token': 'test-only-token', 'deviceId': 'device', 'name': 'Test Employee', 'authentication': 'feishu', 'expiresAt': expiry()})
        if self.headers.get('Authorization') != 'Bearer test-only-token':
            return self.reply({'error': '请先登录'}, 401)
        if self.path == '/api/client/logout':
            logouts += 1
            return self.reply({})
        if self.path == '/api/client/session/renew':
            if mode == 'network':
                return self.reply({'error': '服务暂时不可用'}, 503)
            if mode == 'revoked':
                return self.reply({'error': '设备已停用'}, 403)
            return self.reply({'authentication': 'feishu', 'name': 'Test Employee', 'deviceId': 'device', 'expiresAt': expiry()})
        self.reply({})
    def do_GET(self):
        if self.path == '/test/stats':
            return self.reply({'logins': logins, 'logouts': logouts})
        if self.path == '/api/client/policy':
            node = {'type': 'http', 'tag': 'route', 'server': '127.0.0.1', 'server_port': self.server.server_port}
            if mode == 'invalid':
                node.update(type='socks', tls={'enabled': True})
            return self.reply({'authentication': 'feishu', 'revision': 1, 'expiresAt': expiry(), 'config': {'outbounds': [node]}})
        self.reply({}, 404)

server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
print(server.server_port, flush=True)
server.serve_forever()
