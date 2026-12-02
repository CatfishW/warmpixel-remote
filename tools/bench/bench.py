import subprocess as sp, time, json, sys, os, urllib.request as url, pathlib, tempfile, websocket, statistics, base64
root=pathlib.Path('/qa')
hostver,clientver=sys.argv[1:3]
lab=pathlib.Path(tempfile.mkdtemp())
env=dict(os.environ,DISPLAY=':74',WPR_ALLOW_MULTI='1')
children=[]
def launch(args,log):
    f=open(lab/log,'wb');proc=sp.Popen(list(map(str,args)),env=env,stdout=f,stderr=f);children.append(proc);return proc
def rss(pid):
    return int(next(x for x in pathlib.Path(f'/proc/{pid}/status').read_text().splitlines() if x.startswith('VmRSS:')).split()[1])/1024
def waitfor(f, timeout=25):
    end=time.monotonic()+timeout
    while time.monotonic()<end:
        try:
            got=f()
            if got:return got
        except (FileNotFoundError,ConnectionError,ValueError,OSError): pass
        time.sleep(.12)
    raise RuntimeError('Timeout waiting for fixture')
try:
    high=bool(os.getenv('HIGH_HZ'))
    if high: launch(['Xorg',':74','-config','/qa/dummy.conf','-nolisten','tcp','-noreset','-logfile',str(lab/'xorg.log')],'x.log')
    else: launch(['Xvfb',':74','-screen','0','1920x1080x24','-nolisten','tcp'],'x.log')
    waitfor(lambda: pathlib.Path('/tmp/.X11-unix/X74').exists())
    if high:
        mode=sp.check_output(['xrandr','--current'],env=env,text=True)
        if '3440x1440_120' not in mode: raise RuntimeError('120 Hz capture mode unavailable')
        sp.run(['xrandr','--output','DUMMY0','--mode','3440x1440_120'],env=env,check=True)
    launch([root/'motion'],'motion.log')
    server=launch([root/'server','-listen','127.0.0.1:18472','-turn-listen=','-db',lab/'registry.db','-web',root/clientver/'web'],'server.log')
    waitfor(lambda:url.urlopen('http://127.0.0.1:18472/api/health').status==200)
    host=launch([root/hostver/'warmpixel-remote','-server','http://127.0.0.1:18472','-ui=','-open=false','-data',lab/'host'],'host.log')
    def hostdata():
        d=json.loads((lab/'host/host.json').read_text());return d if d.get('deviceId') else None
    cfg=waitfor(hostdata);idle=rss(host.pid)
    chrome=launch(['google-chrome','--no-sandbox','--disable-dev-shm-usage','--headless=new','--disable-background-networking','--disable-background-timer-throttling','--disable-renderer-backgrounding','--remote-debugging-address=127.0.0.1','--remote-debugging-port=19225','--remote-allow-origins=http://localhost:19225','--autoplay-policy=no-user-gesture-required','--window-size=1920,1080','--force-device-scale-factor=1','--user-data-dir='+str(lab/'chrome'),'about:blank'],'chrome.log')
    tab=waitfor(lambda:next(t['webSocketDebuggerUrl'] for t in json.load(url.urlopen('http://127.0.0.1:19225/json')) if t['type']=='page'))
    ws=websocket.create_connection(tab,origin='http://localhost:19225',timeout=10)
    serial=0
    def call(method,params):
        global serial
        serial+=1;ws.send(json.dumps(dict(id=serial,method=method,params=params)))
        while True:
            r=json.loads(ws.recv())
            if r.get('id')==serial:return r.get('result',{})
    def js(expr):
        r=call('Runtime.evaluate',{'expression':expr,'returnByValue':True,'awaitPromise':True})
        if r.get('exceptionDetails'): raise RuntimeError(r['exceptionDetails']['text'])
        return r.get('result',{}).get('value')
    call('Page.enable',{})
    call('Page.addScriptToEvaluateOnNewDocument',{'source':"""
    if(location.protocol==='http:') {
      localStorage.setItem('wpr.server',location.origin);
      localStorage.setItem('wpr.prefs',JSON.stringify({fps:60,quality:'hd',codec:'H264',audio:false,clipboard:false,name:'Display fixture'}));
      window.samples=[]; window.peers=[];
      const create=RTCPeerConnection.prototype.createDataChannel;
      RTCPeerConnection.prototype.createDataChannel=function(label,options) {
        let ch=create.call(this,label,options); if(label==='ctl'){
          window.peers.push(this);
          ch.addEventListener('message',e=>{try{let v=JSON.parse(typeof e.data==='string'?e.data:new TextDecoder().decode(e.data)); if(v.t==='hstats')window.samples.push(v)}catch{}});
        }return ch;
      };
    }"""})
    if high:
        call('Emulation.setDeviceMetricsOverride',{'width':3440,'height':1440,'deviceScaleFactor':1,'mobile':False})
        call('Page.addScriptToEvaluateOnNewDocument',{'source':"if(location.protocol==='http:'){let prefs=JSON.parse(localStorage.getItem('wpr.prefs'));Object.assign(prefs,{quality:'auto',fps:120});localStorage.setItem('wpr.prefs',JSON.stringify(prefs))}"})
    call('Page.navigate',{'url':'http://127.0.0.1:18472/'})
    waitfor(lambda:js("!!document.querySelector('input[placeholder=\"000 000 000\"]') && !document.querySelector('.btn.primary.lg').disabled"))
    for selector,val in [('input[placeholder="000 000 000"]',cfg['deviceId']),('input[placeholder*="6 位"]',cfg['tempPassword'])]:
        js('(()=>{const el=document.querySelector('+json.dumps(selector)+');el.value='+json.dumps(val)+';el.dispatchEvent(new Event("input",{bubbles:true}));return true})()')
    js('document.querySelector(".btn.primary.lg").click()')
    try: waitfor(lambda:js("document.querySelector('video')?.videoWidth > 0"),28)
    except RuntimeError:
        print('UI state',js("document.body.innerText.slice(-240).replace(/[0-9]{3,}/g,'…')"),flush=True)
        print('host errors',[l[:220] for l in (lab/'host.log').read_text(errors='replace').splitlines() if any(x in l for x in ['error','mismatch','failed','capture running','capture start','connected'])][-8:],flush=True)
        raise
    time.sleep(3);js('window.samples=[]')
    values=[];last=None
    browser_pss=[]; displays=[]
    for _ in range(24 if high else 14):
        time.sleep(1)
        obs=js("""(async()=>{const pc=window.peers.at(-1);const r=await pc.getStats();
        const v=Array.from(r.values()).find(s=>s.type==='inbound-rtp'&&s.kind==='video');
        return v&&{ts:v.timestamp,frames:v.framesDecoded,ms:v.totalDecodeTime,freeze:v.freezeCount||0,w:v.frameWidth,h:v.frameHeight}})()""")
        try:
            total=0
            ids=[chrome.pid]
            while ids:
                pid=ids.pop()
                children_file=pathlib.Path(f'/proc/{pid}/task/{pid}/children')
                ids.extend(map(int,children_file.read_text().split()))
                total+=int(next(l for l in pathlib.Path(f'/proc/{pid}/smaps_rollup').read_text().splitlines() if l.startswith('Pss:')).split()[1])
            browser_pss.append(total/1024)
        except OSError: pass
        if obs and [obs['w'],obs['h']] not in displays:displays.append([obs['w'],obs['h']])
        if obs and last and obs['frames']>last['frames']:
            values.append(dict(fps=1000*(obs['frames']-last['frames'])/(obs['ts']-last['ts']),rss=rss(host.pid),decode=(obs['ms']-last['ms'])*1000/(obs['frames']-last['frames'])))
        last=obs
    samples=js('window.samples') or []
    def percent(vals,q):
        v=sorted(vals); return round(v[round((len(v)-1)*q)],2) if v else None
    out=dict(browserMiBPss=percent(browser_pss,.5),sizes=displays,target=120 if high else 60,host=hostver,client=clientver,display=[last['w'],last['h']],samples=len(values),fpsMedian=percent([x['fps'] for x in values],.5),hostMsP50=percent([x['hostMs'] for x in samples if 'hostMs'in x],.5),hostMsP95=percent([x['hostMs'] for x in samples if 'hostMs'in x],.95),encodeMs=percent([x['encMs'] for x in samples if 'encMs'in x],.5),decodeMs=percent([x['decode'] for x in values],.5),idleHostMiB=round(idle,2),sessionHostMiB=percent([x['rss'] for x in values],.5),freeze=last['freeze'],queueDrops=sum(x.get('queueDrops',0) for x in samples))
    print(json.dumps(out),flush=True)
    if len(values)<8 or not samples:raise RuntimeError('insufficient samples')
finally:
    for p in children[::-1]: p.terminate()
    for p in children[::-1]:
        try:p.wait(3)
        except sp.TimeoutExpired:p.kill()
