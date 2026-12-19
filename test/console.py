"""Headless UI regression test with only synthetic management responses."""
import json, hashlib, os
from pathlib import Path
from playwright.sync_api import sync_playwright

web = Path(__file__).resolve().parent.parent / "web"
page = (web / "console.html").read_text().replace("{{STYLE}}", (web / "console.css").read_text()).replace("{{SCRIPT}}", (web / "console.js").read_text()).replace("{{NONCE}}","test")
sc=hashlib.sha256(b"cli-proxy-api:caller-scope:v1\0sk-demo-123456789").hexdigest()
models=["gpt-6.1","gpt-6.2","gpt-6.3","claude-sonnet","claude-opus","claude-4.5"]
channels=[{"id":str(i)*64,"provider":n,"account":f"ab•••@example.com · #12dabe{i}0","models":models[:3] if i<2 else models[3:]} for i,n in enumerate(["codex","codex","claude","claude"])]
state={"channels":channels,"revision":1,"config":{"policies":{},"pricing":[]},"quotes":[{"channel":channels[0]["id"],"model":"gpt-6.3","source":"unpriced","at":1797680747},{"channel":channels[2]["id"],"model":"claude-sonnet","source":"upstream","input":2,"output":10,"cost":.031,"at":1797680747}],"keys":{sc:{"totals":{"requests":482,"tokens":2818379,"unpriced":4,"cost":2.18}}}}

def respond(route):
    path=route.request.url.split('/')[-1]
    if path=="console":
        route.fulfill(body=page,content_type='text/html',headers={"Content-Security-Policy":"default-src 'none'; script-src 'nonce-test'; style-src 'nonce-test'; connect-src 'self'; img-src data:"})
        return
    if path=="history":
        q = route.request.post_data_json
        item = dict(at_ms=1797680747000,scope=sc,channel='0'*64,provider="codex",model="sample",upstream="sample",latency_ms=12,input=10,output=5,cache_read=0,cache_write=0,cost=.25,source="historical")
        rows = [] if q["status"]=="failed" else [item]
        route.fulfill(json=dict(count=len(rows),calls=rows,cost=.25,failed=0,unpriced=0,page_size=50))
        return
    if path=="policy":
        state['config']=route.request.post_data_json
        state['revision']+=1
    route.fulfill(json={"api-keys":["sk-demo-123456789","sk-demo-546798120","sk-other-key-123456"]} if path=="api-keys" else state)

with sync_playwright() as w:
    b=w.chromium.launch(executable_path=os.getenv('CHROME'))
    p=b.new_page(viewport={"width":1320,"height":945})
    errors=[]
    p.on("pageerror",lambda e: errors.append(str(e)))
    p.on("console",lambda e: errors.append(e.text) if e.type=="error" else None)
    p.route('**/*',respond)
    p.set_default_timeout(2500)
    p.goto('http://localhost/console')
    p.fill('#mgmt','fake')
    p.click('#connect')
    p.click('#mkOwn')
    root=p.locator('#keyPanel')
    root.locator('[data-f=label]').fill("研发组")
    root.locator('[data-f=accounts] select').select_option('selected')
    for i in (0,2):root.locator('.accountGrid input').nth(i).check()
    for field,word in [('allow','gpt'),('deny','sonnet')]:
        root.locator('[data-f='+field+'] .btn').click()
        p.fill('#findModel',word)
        p.click('#pickAll')
        p.click('#applyPick')
    root.locator('[data-f=addLimit]').click()
    root.locator('[data-a=pick]').click()
    p.select_option('#findChannel',channels[2]['id'])
    p.click('#pickAll')
    p.click('#applyPick')
    root.locator('[data-f=save]').click()
    p.wait_for_selector('#keyPanel [data-x=drop]')
    pol=state['config']['policies'][sc]
    assert pol['allow_channels']==['0'*64,'2'*64] and pol['allow_models']==models[:3] and pol['deny_models']==['claude-sonnet'] and pol['limits'][0]['models']==sorted(models[3:]),pol
    p.evaluate('window.scrollTo(0,0)')
    p.screenshot(path='/tmp/kq-desktop.png',full_page=True)
    p.set_viewport_size({'width':375,'height':800})
    assert p.evaluate('document.body.scrollWidth<=innerWidth')
    root.locator('[data-f=allow] .btn').click()
    p.screenshot(path='/tmp/kq-mobile.png')
    p.click('#cancelPick')
    p.click('[data-tab=pricing]')
    p.select_option('#quoteFilter','unpriced')
    assert p.locator('.quotes tbody tr:visible').count()==1
    p.click('#addPrice')
    p.select_option('#priceRows select','2'*64)
    p.fill('#priceRows [data-k=pattern]','claude-*')
    p.fill('#priceRows [data-k=input]','3')
    p.click('#priceSave')
    p.wait_for_selector('#priceSave:disabled')
    assert state['config']['pricing'][0]['channel']=='2'*64
    p.click('[data-tab=default]')
    p.check('#defOn')
    p.click('#tab-default [data-f=deny] .btn')
    p.click('#pickAll')
    p.click('#applyPick')
    p.click('#tab-default [data-f=save]')
    p.wait_for_selector('#tab-default [data-f=save]:disabled')
    assert state['config']['default']['deny_models']==sorted(models)
    p.click('[data-tab=history]')
    p.wait_for_selector('#historyRows tr')
    assert "历史报价" in p.inner_text('#historyRows')
    p.select_option('#historyKey',sc)
    p.select_option('#historyStatus','failed')
    p.wait_for_selector('text=暂无匹配记录')
    assert p.evaluate('document.body.scrollWidth<=innerWidth')
    assert not errors, errors
    print('UI passed')
    b.close()
