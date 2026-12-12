"""Run with Python Playwright after scripts/build-client.sh and npm install in web."""
import os
import socket
import subprocess
import tempfile
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

WEB = Path(__file__).resolve().parents[2] / "web"
FIXTURE = """<!doctype html><div id="app"></div><script type="module">
import { h, render } from 'preact';
import './src/styles/pixel.css';
import { SessionView } from './src/ui/SessionView.tsx';
import { RemoteSession } from './src/net/session.ts';
import { loadPrefs } from './src/store.ts';
const noop = () => {};
window.sent = [];
const s = window.session = new RemoteSession('000000001', {});
s.ch.key = {readyState:'open', send:b => sent.push([...b])};
s.peer = {motion:(...args) => sent.push(['move', ...args])};
s.setVideo = noop;
const mode = location.search.slice(1);
window.hello = () => s.onCtl(JSON.stringify({t:'hello',host:{os:'windows'},caps:{viewOnly:mode==='view'}}));
if (mode !== 'pending') hello();
if (mode === 'early') s.onCtl(JSON.stringify({t:'cursor',w:1,h:1,scale:1,hx:0,hy:0,
  png:document.createElement('canvas').toDataURL().split(',')[1]}));
render(h(SessionView,{s,prefs:{...loadPrefs(),audio:false,clipboard:false},setPrefs:noop,onLeave:noop,onReselect:noop}),document.querySelector('#app'));
</script>"""


def check(browser, url, mode):
    page = browser.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.set_default_timeout(30000)
    page.goto(url + "?" + mode, wait_until="commit")
    page.wait_for_selector(".dock", state="attached")
    page.wait_for_timeout(150)
    if mode in ("pending", "view"):
        page.mouse.click(400, 300)
        page.keyboard.press("a")
        assert page.evaluate("sent") == []
        if mode == "pending":
            page.evaluate("hello()")
            page.wait_for_selector('[aria-label="快捷键 / 输入文字"]', state="attached")
            page.wait_for_timeout(100)
        else:
            assert page.get_by_text("只观看").is_visible()
    if mode != "view":
        page.mouse.move(401, 301)
        page.wait_for_function("sent.some(x => x[0] === 'move')")
        cursor = page.locator(".session").evaluate("e => getComputedStyle(e).cursor")
        assert cursor == ("none" if mode == "early" else "default"), cursor
        page.mouse.down()
        page.locator(".dock").dispatch_event("pointerup", {"button": 0})
        page.mouse.up()
        page.keyboard.press("a")
        events = page.evaluate("sent.filter(x => x[0] !== 'move')")
        assert [x[:3] for x in events[:2]] == [[16, 0, 1], [16, 0, 0]], events
        assert events[2:] == [[17, 4, 0, 1], [17, 4, 0, 0]], events
    assert not errors, errors
    page.close()
    print(mode, "passed")


if __name__ == "__main__":
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    with tempfile.NamedTemporaryFile(dir=WEB, suffix=".html", mode="w") as fixture:
        fixture.write(FIXTURE)
        fixture.flush()
        server = subprocess.Popen(["node_modules/.bin/vite", "--host", "127.0.0.1",
                                   "--port", str(port), "--strictPort"], cwd=WEB)
        try:
            for _ in range(100):
                with socket.socket() as sock:
                    if sock.connect_ex(("127.0.0.1", port)) == 0:
                        break
                time.sleep(0.05)
            with sync_playwright() as pw:
                browser = pw.chromium.launch(channel=os.getenv("WPR_BROWSER"))
                for mode in ("pending", "early", "view"):
                    check(browser, f"http://127.0.0.1:{port}/{Path(fixture.name).name}", mode)
                browser.close()
        finally:
            server.terminate()
            server.wait(timeout=10)
