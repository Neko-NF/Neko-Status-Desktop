"""Independent verification of synthetic 16 x 10 PNG output. No image files."""
import base64
import hashlib
import struct
import zlib


def need(condition, message):
    if not condition:
        raise ValueError(message)


def decode(png):
    need(png[:8] == b'\x89PNG\r\n\x1a\n', 'invalid signature')
    i, chunks = 8, []
    while i < len(png):
        n, = struct.unpack('>I', png[i:i + 4])
        data = png[i + 4:i + 8 + n]
        checksum, = struct.unpack('>I', png[i + 8 + n:i + 12 + n])
        need(zlib.crc32(data) == checksum, 'invalid CRC')
        chunks.append((data[:4], data[4:]))
        i += 12 + n
    need(chunks[0] == (b'IHDR', struct.pack('>IIBBBBB', 16, 10, 8, 2, 0, 0, 0)), 'unexpected pixel format')
    need(chunks[-1] == (b'IEND', b''), 'missing end marker')
    need(all(name == b'IDAT' for name, _ in chunks[1:-1]), 'unexpected metadata')
    decoder = zlib.decompressobj()
    scan = decoder.decompress(b''.join(d for _, d in chunks[1:-1]), 491)
    need(decoder.eof and not decoder.unused_data and len(scan) == 490, 'unexpected scanlines')
    rgb = bytearray()
    for offset in range(0, 490, 49):
        method = scan[offset]
        need(method <= 4, 'unknown filter')
        for x, raw in enumerate(scan[offset + 1:offset + 49]):
            left = rgb[-3] if x >= 3 else 0
            up = rgb[-48] if offset else 0
            corner = rgb[-51] if offset and x >= 3 else 0
            p = left + up - corner
            paeth = min((left, up, corner), key=lambda v: abs(v - p))
            predicted = (0, left, up, (left + up) // 2, paeth)[method]
            rgb.append((predicted + raw) % 256)
    return bytes(rgb)


def expected(width, seed):
    # The high 3 bits are constant within each 6 x 6 block of the 96 x 60 image.
    # For the 512 case compute every cell average, including non-divisible rows.
    out = bytearray()
    for row in range(10):
        for col in range(16):
            if width == 96:
                channels = (col * 137 + row * 53 + seed * 73,
                            col * 13 + row * 127 + seed * 23,
                            col * 73 + row * 17 + seed * 37)
            else:
                red = green = blue = n = 0
                for y in range(row * width // 10, (row + 1) * width // 10):
                    for x in range(col * width // 16, (col + 1) * width // 16):
                        red += (x * 137 + y * 53 + seed * 73) % 256 // 32 * 32 + (x * 5 + y * 3 + seed * 29) % 32
                        green += (x * 13 + y * 127 + seed * 23) % 256 // 32 * 32 + (y * 11 + (x ^ y) + seed * 37) % 32
                        blue += (x * 73 + y * 17 + seed * 37) % 256 // 32 * 32 + (x * 7 + y * 3 + seed * 17) % 32
                        n += 1
                channels = (red // n, green // n, blue // n)
            out.extend((value % 256 // 32) * 32 + 16 for value in channels)
    return bytes(out)


def verify(output, references):
    lines = output.splitlines()
    need(len(lines) == 4, 'missing proof')
    pngs = [base64.b64decode(line, validate=True) for line in lines]
    decoded = [decode(png) for png in pngs]
    need(decoded == references, 'incorrect protected cells')
    return {'pngBytes': list(map(len, pngs)), 'rgbSha256': [hashlib.sha256(rgb).hexdigest() for rgb in decoded]}
