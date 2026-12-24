"""Walk through the synthetic prototype. Requires Python Playwright and Chromium."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from shutil import which
from threading import Thread
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent
FILES = {"/index.html", "/incident.js", "/incident.css"}


class PrototypeFiles(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        if self.path in FILES:
            return super().do_GET()
        self.send_error(404)


def run_tests(browser, base):
    screenshots = ROOT / "evidence"
    screenshots.mkdir(exist_ok=True)
    errors, requests = [], []
    page = browser.new_page(viewport={"width": 1100, "height": 820}, color_scheme="light")
    page.set_default_timeout(3500)
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("request", lambda request: requests.append(request.url))
    page.route("**/*", lambda route: route.continue_() if
               route.request.url in {base + path for path in FILES} else route.abort())
    page.goto(base + "/index.html")
    loc = page.locator
    click = page.click
    key = page.keyboard.press
    value = page.evaluate
    scene = lambda name: click('[data-scene="' + name + '"]')

    def shot(name):
        page.screenshot(path=screenshots / (name + ".png"), full_page=True)

    def has(selector, text):
        actual = loc(selector).inner_text()
        assert text in actual, (selector, actual, text)

    def fits():
        assert value("document.documentElement.scrollWidth <= innerWidth"), page.viewport_size
        assert not value("""[...document.querySelectorAll('.frame span, .frame time, .row-labels span, button, dialog[open]')]
          .filter(e => e.clientWidth && e.scrollWidth > e.clientWidth + 1)
          .map(e => e.outerHTML.slice(0,140))"""), page.viewport_size

    print("Chromium", browser.version)
    has("#headline", "整屏截图共享已开启")
    has("#connection", "14:35:12")
    has("#connection", "每 30 秒")
    has(".local", "14:35:20")
    has(".local", "9.4 / 16.0 GB")
    assert loc(".frame").count() == 6
    assert len(requests) == 3, requests
    fits()
    shot("online")

    # One-step pause, explicit resume and cancellation. Selection returns from the simulated tray.
    click("#pause-now")
    has("#headline", "已暂停全部分享")
    has("#rule", "已停止截屏")
    has("#connection", "暂停已生效")
    shot("paused")
    click("#pause-now")
    assert loc("#access").is_visible() and loc("#allow-screen").is_checked()
    key("Escape")
    assert value("document.activeElement.id") == "pause-now"
    has("#headline", "已暂停")
    click("#pause-now")
    click("#commit")
    has("#headline", "已开启")
    assert value("state.lastDispatch === state.now")
    loc(".selected").focus()
    key("Home")
    key("ArrowRight")
    has("#details", "保护失败")
    assert value("document.activeElement.classList.contains('selected')")
    previous = loc("#details").inner_text()
    click("#hide")
    has("#tray-label", "已开启")
    shot("tray")
    key("Enter")
    assert loc("#details").inner_text() == previous
    assert value("document.activeElement.classList.contains('selected')")
    click("#hide")
    click("#tray-pause")
    has("#tray-label", "暂停全部分享")
    click("#open-app")
    has("#headline", "已暂停")
    print("PASS pause, cancel/confirm resume, keyboard navigation, protection failure and tray return")

    # An ambiguous request, a skipped attempt and an unsent intention are separate.
    scene("offline")
    has("#connection", "14:32:08")
    has("#connection", "30 秒后重试")
    has("#connection", "已过期")
    has("#details", "可能已送达")
    has(".selected", "结果未知")
    shot("offline")
    click("#latest")
    has(".selected", "待发送")
    has("#details", "未留存截图")
    key("ArrowLeft")
    has(".selected", "仅本机")
    key("Home")
    key("ArrowRight")
    key("ArrowRight")
    has(".selected", "结果未知")
    click("#trial")
    assert not loc("#allow-screen").is_checked()
    has("#preview", "不采集")
    shot("preview")
    click("#cancel")
    assert value("state.screenshots")
    assert value("document.activeElement.id") == "trial"
    click("#trial")
    click("#commit")
    has("#headline", "已关闭")
    has("#details", "附带已模糊")
    # Two rapid activations must produce only one new mark, never a replay.
    value("document.querySelector('#retry-now').click(); document.querySelector('#retry-now').click()")
    loc('#connection').filter(has_text='新发 1 份').wait_for()
    has("#connection", "新发 1 份")
    has(".selected", "未采集")
    assert value("state.retryCount === 1 && state.entries.length === 6")
    assert value("state.entries.filter(e => e.result === 'unknown').length === 1")
    assert value("!state.entries.some(e => e.result === 'waiting')")
    shot("recovered")
    print("PASS offline states, reversible preview, historical boundary, one fresh request without screenshot")

    # Through the same path, pause must win against a delayed reconnect.
    scene("offline")
    value("document.querySelector('#retry-now').click(); document.querySelector('#pause-now').click()")
    page.wait_for_timeout(550)
    assert value("state.offline && state.paused && state.lastDispatch === null && !state.connecting")
    has("#strip", "已取消")
    assert not loc("#retry-now").is_visible()
    click("#pause-now")
    click("#commit")
    has("#connection", "上次成功 14:32:08")
    click("#trial")
    click("#dialog-pause")
    has("#connection", "暂停已生效")
    assert value("state.screenshots && state.paused && !state.entries.some(e => e.result === 'waiting')")
    click("#permissions")
    loc("#allow-state").uncheck()
    assert not loc("#allow-screen").is_checked()
    click("#commit")
    assert value("!state.screenshots && !state.allowed && !state.entries.length")
    has("#empty", "已清除")
    print("PASS pause during retry, emergency pause from preview and local purge after full withdrawal")

    scene("fresh")
    has("#rule", "未配置")
    shot("fresh")
    click("#pause-now")
    assert loc("#commit").is_disabled() and not loc("#allow-state").is_checked()
    assert not loc("#allow-screen").is_checked() and loc("#allow-screen").is_disabled()
    loc("#allow-state").check()
    assert not loc("#allow-screen").is_checked()
    loc("#allow-screen").check()
    has("#preview", "模糊后发送")
    key("Escape")
    assert value("!state.configured && !state.entries.length")
    click("#pause-now")
    loc("#allow-state").check()
    click("#commit")
    has("#headline", "已关闭")
    has(".selected", "未采集")
    print("PASS first use, independent screenshot grant, cancel, state-only setup")

    scene("offline")
    page.emulate_media(color_scheme="dark", reduced_motion="reduce")
    assert value("getComputedStyle(document.documentElement).colorScheme") == "dark"
    shot("dark")
    loc("#theme").select_option("light")
    assert value("getComputedStyle(document.documentElement).colorScheme") == "light"
    page.emulate_media(forced_colors="active")
    assert value("getComputedStyle(document.querySelector('.selected')).outlineWidth") == "3px"
    page.emulate_media(forced_colors="none")
    for width in (320, 375, 420, 580, 581, 620, 840, 841, 920, 1024, 1366):
        page.set_viewport_size({"width": width, "height": 780})
        value("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))")
        assert value("""document.querySelectorAll('.frame').length ===
          Math.max(2, Math.min(6, Math.floor(document.querySelector('#strip').clientWidth /
            (innerWidth <= 580 ? 76 : 100))))""")
        fits()
        if width == 375:
            assert loc(".local").bounding_box()["y"] < 150
            shot("narrow")
        click("#trial")
        fits()
        key("Escape")
    assert sorted(requests) == sorted(base + path for path in FILES), requests
    assert not errors, errors
    print("PASS themes, reduced motion, forced colors, 11 widths with dialog, no application network traffic")
    print("Loaded", sum((ROOT / path[1:]).stat().st_size for path in FILES), "uncompressed bytes")
    page.close()


if __name__ == "__main__":
    with ThreadingHTTPServer(("127.0.0.1", 0), partial(PrototypeFiles, directory=ROOT)) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            with sync_playwright() as pw:
                browser = pw.chromium.launch(executable_path=which("chromium"))
                run_tests(browser, f"http://127.0.0.1:{server.server_port}")
                browser.close()
        finally:
            server.shutdown()
