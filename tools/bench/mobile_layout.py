"""Run after scripts/prepare-web.sh with Python Playwright and Chromium installed."""

import os
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import sync_playwright


class Assets(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


# Exercise the bundled view with fictitious local records. Native system-bar
# and keyboard insets still need an Android device or emulator.
FIXTURE = """
window.WPRNative = { platform: () => 'android', session() {} };
window.WebSocket = class { constructor() { throw Error('offline fixture'); } };
localStorage.setItem('wpr.account', JSON.stringify({
  user: 'long.account.name.for.small.phone.screens@example.invalid',
  base: 'https://example.invalid'
}));
localStorage.setItem('wpr.devices', JSON.stringify([
  {id: '000000001', name: 'Studio-MacBook-Pro.local', os: 'darwin', version: '0.5.2', last: 2},
  {id: '000000002', name: 'A-very-long-Windows-device-name-that-needs-truncation', os: 'windows', last: 1}
]));
"""

BOUNDS = """root => {
  const issues = [];
  function separate(parent, selector) {
    const elements = [...parent.querySelectorAll(selector)];
    for (const [i, element] of elements.entries()) {
      const a = element.getBoundingClientRect();
      for (const other of elements.slice(i + 1)) {
        const b = other.getBoundingClientRect();
        if (Math.min(a.right, b.right) > Math.max(a.left, b.left) + 0.5 &&
            Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top) + 0.5) {
          issues.push(element.className + ' overlaps ' + other.className);
        }
      }
    }
  }
  separate(root, '.brand, .status-chip, .hero-tools button');
  for (const tile of root.querySelectorAll('.tile')) {
    separate(tile, '.tile-name, .tile-status, .tile-ic, .tile-go, .tile-meta, .tile-actions button');
  }
  for (const e of root.querySelectorAll('.hero-top, .hero-tools button, .tile, .tile-actions button, .codebox, .modal')) {
    const rect = e.getBoundingClientRect();
    if (rect.left < 0 || rect.right > innerWidth + 0.5 || e.scrollWidth > e.clientWidth + 1) {
      issues.push(e.className + ' clipped');
    }
  }
  return issues;
}"""


def main():
    web = Path(__file__).resolve().parents[2] / 'web' / 'dist'
    with ThreadingHTTPServer(('127.0.0.1', 0), partial(Assets, directory=web)) as server, sync_playwright() as pw:
        Thread(target=server.serve_forever, daemon=True).start()
        base = f'http://127.0.0.1:{server.server_port}/'
        browser = pw.chromium.launch(executable_path=os.environ.get('CHROME'))
        page = browser.new_page(is_mobile=True, has_touch=True, reduced_motion='reduce')
        page.route('**/*', lambda route: route.continue_() if route.request.url.startswith(base) else route.abort())
        page.add_init_script(FIXTURE)
        page.goto(base)
        page.locator('.tile').first.wait_for()
        page.evaluate('document.fonts.ready')
        for width, height in [(320, 568), (360, 792), (412, 915), (792, 312), (840, 1024)]:
            page.set_viewport_size({'width': width, 'height': height})
            for label in ('我的设备', '输入代码'):
                page.get_by_role('button', name=label, exact=True).click()
                issues = page.locator('.home').evaluate(BOUNDS)
                assert not issues, (width, height, label, issues)
        page.get_by_role('button', name='我的设备', exact=True).click()
        page.get_by_role('button', name='只观看', exact=True).last.click()
        assert page.locator('.connect-card [aria-pressed=true]').inner_text() == '只观看'
        assert page.locator('.codebox-native').input_value().replace(' ', '') == '000000002'
        browser.close()
        server.shutdown()


if __name__ == '__main__':
    main()
