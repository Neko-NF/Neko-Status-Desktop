//! Only primary-monitor pixels, only as a tiny top-down DIB. No unscaled
//! image is transferred to CPU memory. The privacy module reduces it again.
use super::{Issue, Thumbnail};
use std::{mem::size_of, ptr::null_mut, slice};
use windows_sys::Win32::{
    Foundation::INVALID_HANDLE_VALUE,
    Graphics::Gdi::{
        BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, CreateDIBSection, DIB_RGB_COLORS,
        DeleteDC, DeleteObject, GdiFlush, GetDC, HALFTONE, HBITMAP, HDC, HGDIOBJ, ReleaseDC,
        SRCCOPY, SelectObject, SetBrushOrgEx, SetStretchBltMode, StretchBlt,
    },
    UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN},
};
use zeroize::{Zeroize, Zeroizing};

const WIDTH: i32 = 96;
const HEIGHT: i32 = 60;
const BYTES: usize = (WIDTH * HEIGHT * 4) as usize;

struct Display(HDC);
impl Drop for Display {
    fn drop(&mut self) {
        // SAFETY: this non-null DC was acquired for the entire display on
        // the current thread. Release with the original null HWND.
        unsafe {
            ReleaseDC(null_mut(), self.0);
        }
    }
}

struct Canvas {
    dc: HDC,
    bitmap: HBITMAP,
    original: HGDIOBJ,
    bits: *mut u8,
    bytes: usize,
}

impl Canvas {
    fn new(source: HDC, width: i32, height: i32) -> Result<Self, Issue> {
        if !(1..=512).contains(&width) || !(1..=512).contains(&height) {
            return Err(Issue::Unavailable);
        }
        // SAFETY: initialized BITMAPINFO, valid source HDC (or null for a
        // synthetic memory surface), non-shared DIB with a 32-bit row stride
        // of width * 4. The returned pixel region lives until DeleteObject.
        unsafe {
            let mut info: BITMAPINFO = std::mem::zeroed();
            info.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
            info.bmiHeader.biWidth = width;
            info.bmiHeader.biHeight = -height;
            info.bmiHeader.biPlanes = 1;
            info.bmiHeader.biBitCount = 32;
            info.bmiHeader.biCompression = BI_RGB;
            let mut owned = Self {
                dc: CreateCompatibleDC(source),
                bitmap: null_mut(),
                original: null_mut(),
                bits: null_mut(),
                bytes: (width * height * 4) as usize,
            };
            if owned.dc.is_null() {
                return Err(Issue::Unavailable);
            }
            let mut bits = null_mut();
            owned.bitmap =
                CreateDIBSection(owned.dc, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
            if owned.bitmap.is_null() || bits.is_null() {
                return Err(Issue::Unavailable);
            }
            owned.bits = bits.cast();
            owned.bits.write_bytes(0, owned.bytes);
            let original = SelectObject(owned.dc, owned.bitmap);
            if original.is_null() || original == INVALID_HANDLE_VALUE {
                return Err(Issue::Unavailable);
            }
            owned.original = original;
            Ok(owned)
        }
    }
}

impl Drop for Canvas {
    fn drop(&mut self) {
        // SAFETY: no handles escape the capture. Drop runs on the creating
        // thread even after a partial failure. Flush GDI before accessing
        // the uniquely held DIB, restore the original bitmap then destroy.
        unsafe {
            if !self.original.is_null() {
                SelectObject(self.dc, self.original);
            }
            if !self.dc.is_null() {
                DeleteDC(self.dc);
            }
            if !self.bits.is_null() {
                GdiFlush();
                slice::from_raw_parts_mut(self.bits, self.bytes).zeroize();
            }
            if !self.bitmap.is_null() {
                DeleteObject(self.bitmap);
            }
        }
    }
}

fn shrink(source: HDC, width: i32, height: i32) -> Result<Thumbnail, Issue> {
    if width < WIDTH || height < HEIGHT {
        return Err(Issue::Unavailable);
    }
    let target = Canvas::new(source, WIDTH, HEIGHT)?;
    // SAFETY: source and destination DCs are both live on this thread.
    // No access to the pixel region until all pending drawing is flushed.
    let mut pixels = unsafe {
        if SetStretchBltMode(target.dc, HALFTONE) == 0
            || SetBrushOrgEx(target.dc, 0, 0, null_mut()) == 0
            || StretchBlt(
                target.dc, 0, 0, WIDTH, HEIGHT, source, 0, 0, width, height, SRCCOPY,
            ) == 0
            || GdiFlush() == 0
        {
            return Err(Issue::Unavailable);
        }
        Zeroizing::new(slice::from_raw_parts(target.bits, BYTES).to_vec())
    };
    // In BI_RGB the last byte is reserved, not an alpha channel.
    for px in pixels.as_chunks_mut::<4>().0 {
        px[3] = 255;
    }
    Ok(Thumbnail {
        width: WIDTH as usize,
        height: HEIGHT as usize,
        pixels,
    })
}

pub(in super::super) fn thumbnail() -> Result<Thumbnail, Issue> {
    // SAFETY: these calls require no pointers to application data. Acquire
    // the display DC only after the caller's desktop and permission checks.
    let (width, height, dc) = unsafe {
        (
            GetSystemMetrics(SM_CXSCREEN),
            GetSystemMetrics(SM_CYSCREEN),
            GetDC(null_mut()),
        )
    };
    if dc.is_null() {
        return Err(Issue::Unavailable);
    }
    let display = Display(dc);
    shrink(display.0, width, height)
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::{
        Graphics::Gdi::{BLACKNESS, PatBlt, WHITENESS},
        System::Threading::{GR_GDIOBJECTS, GetCurrentProcess, GetGuiResources},
    };

    fn objects() -> u32 {
        // SAFETY: the process pseudo-handle is borrowed for one query.
        unsafe { GetGuiResources(GetCurrentProcess(), GR_GDIOBJECTS) }
    }

    #[test]
    fn synthetic_dib_is_top_down_opaque_bounded_and_released() {
        // This never calls GetDC. The source is a private memory-only
        // rectangle whose upper and lower halves are white and black.
        let width = 2 * WIDTH;
        let height = 2 * HEIGHT;
        let source = Canvas::new(null_mut(), width, height).unwrap();
        // SAFETY: both rectangles are within the owned memory surface.
        unsafe {
            assert_ne!(PatBlt(source.dc, 0, 0, width, height, BLACKNESS), 0);
            assert_ne!(PatBlt(source.dc, 0, 0, width, height / 2, WHITENESS), 0);
        }
        assert!(shrink(source.dc, WIDTH - 1, HEIGHT).is_err());
        assert!(shrink(source.dc, WIDTH, HEIGHT - 1).is_err());
        let before = objects();
        for _ in 0..40 {
            let result = shrink(source.dc, width, height).unwrap();
            assert_eq!(
                (result.width, result.height, result.pixels.len()),
                (96, 60, 23_040)
            );
            assert!(
                result.pixels[..BYTES / 2]
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .all(|p| *p == [255, 255, 255, 255])
            );
            assert!(
                result.pixels[BYTES / 2..]
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .all(|p| *p == [0, 0, 0, 255])
            );
        }
        // Some shims do not implement the resource counter. This bound
        // also allows process-wide GDI initialization by concurrent tests.
        assert!(objects() <= before + 4);
    }
}
