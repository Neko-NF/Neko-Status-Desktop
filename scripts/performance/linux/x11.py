"""Minimal X11 driver for a private Xvfb with no window manager or other client.

It examines map state and dimensions only. It does not read titles, pixels,
clipboard contents or key events from the desktop.
"""
import ctypes as c
import os
import time

I, U, L, W, P = c.c_int, c.c_uint, c.c_long, c.c_ulong, c.c_void_p
window = c.POINTER(W)


class Attributes(c.Structure):
    _fields_ = [
        ('x', I), ('y', I), ('width', I), ('height', I), ('border', I), ('depth', I),
        ('visual', P), ('root', W), ('window_class', I), ('bit_gravity', I), ('win_gravity', I),
        ('backing_store', I), ('backing_planes', W), ('backing_pixel', W), ('save_under', I),
        ('colormap', W), ('map_installed', I), ('map_state', I), ('all_masks', L),
        ('masks', L), ('other_masks', L), ('override_redirect', I), ('screen', P),
    ]


class ClientMessage(c.Structure):
    _fields_ = [('type', I), ('serial', W), ('send_event', I), ('display', P),
                ('window', W), ('message_type', W), ('format', I), ('data', L * 5)]


class Event(c.Union):
    _fields_ = [('client', ClientMessage), ('pad', L * 24)]


def function(lib, name, result, *args):
    fn = getattr(lib, name)
    fn.argtypes = args
    fn.restype = result
    return fn


class Desktop:
    def __init__(self):
        if os.environ.get('DISPLAY') != ':88' or os.getpid() != 1 or os.uname().nodename != 'neko-bench':
            raise RuntimeError('private Xvfb required')
        x = c.CDLL('libX11.so.6')
        xtest = c.CDLL('libXtst.so.6')
        self.d = function(x, 'XOpenDisplay', P, c.c_char_p)(b':88')
        if not self.d:
            raise RuntimeError('private Xvfb unavailable')
        self.root = function(x, 'XDefaultRootWindow', W, P)(self.d)
        self.close = function(x, 'XCloseDisplay', I, P)
        self.free = function(x, 'XFree', I, P)
        self.tree = function(x, 'XQueryTree', I, P, W, window, window, c.POINTER(window), c.POINTER(U))
        self.attrs = function(x, 'XGetWindowAttributes', I, P, W, c.POINTER(Attributes))
        self.send = function(x, 'XSendEvent', I, P, W, I, L, c.POINTER(Event))
        self.resize = function(x, 'XMoveResizeWindow', I, P, W, I, I, U, U)
        self.sync = function(x, 'XSync', I, P, I)
        self.focus = function(x, 'XSetInputFocus', I, P, W, I, W)
        self.key = function(xtest, 'XTestFakeKeyEvent', I, P, U, I, W)
        self.button = function(xtest, 'XTestFakeButtonEvent', I, P, U, I, W)
        self.move = function(xtest, 'XTestFakeMotionEvent', I, P, I, I, I, W)
        self.symbol = function(x, 'XStringToKeysym', W, c.c_char_p)
        self.code = function(x, 'XKeysymToKeycode', c.c_ubyte, P, W)
        atom = function(x, 'XInternAtom', W, P, c.c_char_p, I)
        self.protocols = atom(self.d, b'WM_PROTOCOLS', 0)
        self.delete = atom(self.d, b'WM_DELETE_WINDOW', 0)
        # The target may be destroyed between XQueryTree and GetWindowAttributes.
        error = c.CFUNCTYPE(I, P, P)
        self.ignore_gone = error(lambda _d, _event: 0)
        function(x, 'XSetErrorHandler', P, error)(self.ignore_gone)

    def shutdown(self):
        self.close(self.d)

    def visible(self):
        root, parent, children, count = W(), W(), window(), U()
        if not self.tree(self.d, self.root, c.byref(root), c.byref(parent), c.byref(children), c.byref(count)):
            raise RuntimeError('could not enumerate isolated windows')
        try:
            for index in reversed(range(count.value)):
                attrs = Attributes()
                if (self.attrs(self.d, children[index], c.byref(attrs)) and attrs.map_state == 2 and
                        attrs.width >= 300 and attrs.height >= 400 and not attrs.override_redirect):
                    return children[index], attrs
        finally:
            if children:
                self.free(children)
        return None

    def prepare(self, fixed):
        win, attrs = self.visible()
        if fixed:
            self.resize(self.d, win, 160, 80, 1280, 840)
        self.focus(self.d, win, 1, 0)
        self.sync(self.d, 0)

    def dismiss(self):
        win, _ = self.visible()
        event = Event()
        event.client = ClientMessage(33, 0, 1, self.d, win, self.protocols, 32, (L * 5)(self.delete, 0))
        if not self.send(self.d, win, 0, 0, c.byref(event)):
            raise RuntimeError('close request failed')
        self.sync(self.d, 0)

    def click(self, x, y):
        win, attrs = self.visible()
        if not (0 <= x < attrs.width and 0 <= y < attrs.height):
            raise ValueError('click outside the test application')
        self.focus(self.d, win, 1, 0)
        self.move(self.d, 0, attrs.x + x, attrs.y + y, 0)
        for pressed in (1, 0):
            self.button(self.d, 1, pressed, 0)
        self.sync(self.d, 0)

    def keys(self, *names):
        codes = [self.code(self.d, self.symbol(name.encode('ascii'))) for name in names]
        if not all(codes):
            raise ValueError('key unavailable')
        for code in codes:
            self.key(self.d, code, 1, 0)
        for code in reversed(codes):
            self.key(self.d, code, 0, 0)
        self.sync(self.d, 0)

    def _text(self, text):
        for char in text:
            if char == ':':
                self.keys('Shift_L', 'semicolon')
            else:
                self.keys({'.': 'period', '-': 'minus', '/': 'slash'}.get(char, char))

    def actions(self, steps, origin):
        # Only the fixture origin and fixed fake key can be typed as text.
        for step in steps:
            match step:
                case ['click', int(x), int(y)]:
                    self.click(x, y)
                case ['key', *keys] if 0 < len(keys) <= 3:
                    self.keys(*keys)
                case ['wait', int(ms)] if 0 <= ms <= 10000:
                    time.sleep(ms / 1000)
                case ['type', 'key']:
                    self._text('neko-test-only')
                case ['type', 'origin']:
                    self._text(origin)
                case _:
                    raise ValueError('unsupported isolated action')
            time.sleep(0.08)
