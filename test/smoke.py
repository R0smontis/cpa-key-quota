"""Run in the network namespace of a disposable CPA with test/config.yaml."""
import hashlib, json, threading, time
import urllib.request, urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

calls = []
fail = False
class Mock(BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        calls.append(self.headers["Authorization"])
        stream = req.get("stream")
        self.send_response(503 if fail else 200)
        self.send_header("Content-Type", "text/event-stream" if stream else "application/json")
        if req["model"] == "sample":
            self.send_header("X-Input-Price-Per-1M-USD", "2" if calls[-1]=="Bearer first" else "5")
            self.send_header("X-Output-Price-Per-1M-USD", "9")
        self.end_headers()
        if fail:
            self.wfile.write(b'{"error":{"message":"offline"}}')
            return
        d = {"id":"mock","model":req["model"],"object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120}}
        if stream:
            d['object'] += '.chunk'
            d['choices'][0]['delta']=d['choices'][0].pop('message')
        raw = json.dumps(d).encode()
        self.wfile.write(b'data: '+raw+b'\n\ndata: [DONE]\n\n' if stream else raw)

server=ThreadingHTTPServer(('127.0.0.1',9123),Mock)
threading.Thread(target=server.serve_forever,daemon=True).start()
base = '/v0/management/plugins/key-quota/'
scope = hashlib.sha256(b"cli-proxy-api:caller-scope:v1\0client1").hexdigest()
def api(path,body,key="local-fake-mgmt",method="POST"):
    req=urllib.request.Request('http://127.0.0.1:8317/'+path.lstrip('/'),json.dumps(body).encode(),{"Authorization":"Bearer "+key,"Content-Type":"application/json"},method=method)
    try:
        with urllib.request.urlopen(req,timeout=9) as r:
            raw=r.read()
            return json.loads(raw) if path.startswith(base) else r.status
    except urllib.error.HTTPError as e:
        print(e.code,e.read()[:170])
        return e.code

def state(): return api(base+"state",{"scopes":[scope]})
def setpolicy(ids,**opts):
    return api(base+'policy',{'policies':{scope:{'allow_channels':ids,**opts}}},method="PUT")
def chat(model="sample",stream=False,key="client1"):
    return api("v1/chat/completions",{"model":model,"messages":[{"role":"user","content":"test"}],"stream":stream},key)

a,b=[c['id'] for c in state()['channels']]
assert a != b
before = state()["keys"][scope]["totals"]
seen = []
for selected in ([a],[b]):
    setpolicy(selected)
    calls.clear()
    assert chat()==200 and chat(stream=True)==200
    assert len(calls)==2 and len(set(calls))==1, calls
    seen.append(calls[0])
assert set(seen)=={"Bearer first","Bearer second"},seen
for selected in ([],['0'*64]):
    setpolicy(selected)
    calls.clear()
    assert chat()==403 and chat(stream=True)==403 and not calls
setpolicy([a,b],allow_models=["sample*"],deny_models=["sample2"])
assert chat("sample2")==403 and not calls
assert chat()==200 and chat(stream=True)==200
assert sorted(calls)==sorted(seen),calls
setpolicy([a],limits=[dict(id="count",metric="requests",window="total",max=1)])
assert chat("sample2")==200 and chat()==429
setpolicy([a])
time.sleep(.5)
st=state()
totals=st['keys'][scope]['totals']
assert totals['requests']-before['requests']==7,totals
assert totals['unpriced']-before.get('unpriced',0)==1,totals
assert abs(totals['cost']-before['cost']-.00318)<1e-9,totals
assert {q['input'] for q in st['quotes'] if q['model']=='sample'}=={2,5}
assert any(q['source']=='unpriced' for q in st['quotes'] if q['model']=='sample2')
calls.clear()
fail=True
assert chat()>=400 and calls and set(calls)=={seen[0]},calls
print("CPA integration passed: scoped routing, retry, stream, deny, quotas, pricing, unpriced")
time.sleep(.3)
history = api(base+'history',{'scope':scope})
assert history['count']>=8 and history['failed']>=1 and history['unpriced']>=1, history['count']
assert all(x['scope']==scope and 'api_key' not in x for x in history['calls'])
paid = api(base+'history',{'scope':scope,'status':'priced','query':'sample'})
assert paid['count']>=6 and abs(paid['cost']-totals['cost']) < 1e-8,paid['cost']
print('history passed')
