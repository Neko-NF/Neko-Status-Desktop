"""Run from this directory with Python 3, playwright and Chromium. No live accounts or external requests."""
import json
from datetime import datetime, timedelta, timezone
import os
import shutil
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent
OUT = ROOT / 'evidence'
OUT.mkdir(exist_ok=True)


class Assets(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def send_head(self):
        if urlsplit(self.path).path not in ('/index.html', '/daily.css', '/daily.js'):
            self.send_response(204)
            self.end_headers()
            return
        return super().send_head()

    def log_message(self, *args):
        pass


with ThreadingHTTPServer(('127.0.0.1', 0), Assets) as server, sync_playwright() as pw:
    threading.Thread(target=server.serve_forever, daemon=True).start()
    browser = pw.chromium.launch(executable_path=os.getenv('CHROMIUM') or shutil.which('chromium'))
    page = browser.new_page(viewport={'width': 700, 'height': 780})
    page.set_default_timeout(2500)
    issues = []
    page.on('pageerror', lambda err: issues.append(str(err)))
    page.on('request', lambda req: issues.append('external') if urlsplit(req.url).hostname != '127.0.0.1' else None)
    page.goto(f'http://127.0.0.1:{server.server_port}/index.html')
    page.clock.install()
    page.clock.pause_at(datetime.now(timezone.utc) + timedelta(seconds=1))
    ev = page.evaluate
    clock = page.clock.fast_forward

    def click(*names):
        for name in names:
            page.locator('#' + name).click()

    def scenario(name):
        page.select_option('#scene', name)
        assert ev('state.scene') == name

    def shot(name, full=False):
        (page if full else page.locator('#flyout')).screenshot(path=OUT / (name + '.png'), animations='disabled')

    def check(status):
        assert ev('state.status') == status, (ev('state.status'), status)

    check('active')
    assert page.locator('.scope').all_inner_texts()[1].split() == ['整屏截图', '开启']
    shot('daily', True)
    page.keyboard.press('Escape')
    assert ev('flyout.hidden && document.activeElement.id === "tray"')
    page.keyboard.press('Enter')
    page.keyboard.press('Shift+Tab')
    assert ev('document.activeElement.id') == 'pause'
    page.keyboard.press('Enter')
    check('pausing')
    clock(430)
    check('paused')
    assert not ev('state.pending')
    shot('paused')
    click('inspect', 'raw')
    assert '周末' in page.locator('.notes').inner_text()
    click('safe')
    assert '周末' not in page.locator('.notes').inner_text()
    shot('protection')
    click('field-full', 'hide', 'tray')
    assert ev('state.page==="privacy" && !state.draft.full && document.activeElement.id==="field-full"')
    click('agree')
    check('awaiting')
    clock(1200)
    check('active')
    assert ev('state.trace').count('send-device') == 1 and not ev('state.grant.full')
    click('inspect', 'revokeAll')
    clock(450)
    check('revoked')
    assert not ev('chosen(state.grant)')
    scenario('offline')
    page.select_option('#mode', 'dark')
    shot('offline-dark')
    click('retry')
    check('connecting')
    clock(700)
    check('awaiting')
    assert ev('state.confirmed') == '14:32:08'
    shot('waiting-dark')
    clock(1200)
    clock(31000)
    assert ev('state.trace') == ['connecting', 'send-device', 'confirmed']
    assert ev('state.confirmed') == '14:35:21'
    shot('recovered-dark')
    click('reset')
    clock(30001)
    check('connecting')
    click('pause')
    clock(460)
    clock(31000)
    assert ev('state.trace') == ['connecting', 'cancel-pending', 'paused']
    click('reset', 'retry')
    clock(700)
    click('pause')
    clock(1200)
    check('paused')
    assert ev('state.confirmed') == '14:32:08'
    scenario('stale')
    assert '不可用' in page.locator('.metrics').inner_text()
    click('retry')
    clock(1200)
    check('active')
    scenario('unsafe')
    click('inspect')
    assert page.locator('.notes').count() == 0
    click('revoke-full')
    assert not ev('state.grant.full')
    scenario('first')
    page.select_option('#mode', 'light')
    page.set_viewport_size({'width': 320, 'height': 620})
    assert not ev('chosen(state.grant)')
    click('inspect')
    assert page.locator('#agree').is_disabled()
    assert page.locator('#field-full').is_disabled() and page.locator('#field-thumb').is_disabled()
    click('field-device', 'field-full', 'field-device')
    assert not ev('chosen(state.draft)') and page.locator('#agree').is_disabled()
    click('field-device', 'field-full', 'raw')
    assert ev('state.trace') == []
    shot('compact-pass2', True)
    assert ev("document.querySelector('#field-thumb').getBoundingClientRect().bottom < document.querySelector('footer').getBoundingClientRect().top")
    click('back')
    assert not ev('chosen(state.grant)')
    page.emulate_media(forced_colors='active', reduced_motion='reduce')
    for name in ['wide', 'first', 'unsafe', 'offline', 'daily']:
        scenario(name)
        for width in [320, 400, 560, 1024]:
            page.set_viewport_size({'width': width, 'height': 660})
            assert ev("['body','#content','footer'].every(s=>{const e=document.querySelector(s);return e.scrollWidth<=e.clientWidth})")
    assert not issues, issues
    print(json.dumps({'engine': browser.version, 'status': 'passed', 'errors': issues,
                      'local_source_bytes': sum((ROOT/f).stat().st_size for f in ['daily.js','daily.css','index.html']),
                      'simulated_recovery': ['connecting','send-device','confirmed']}, indent=2))
    browser.close()
    server.shutdown()
