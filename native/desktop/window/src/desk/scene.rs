//! Synthetic desktop for the consent trial. Foreground hit testing, painting
//! and the input to the privacy filter all follow the same layer order.
use super::{widgets::rect, *};

// The array expression is valid JSON and Rust. The first rectangle of a
// window is its shadow. Only the second (opaque body) receives clicks.
const LAYERS: &[[u8; 7]; 42] = &include!("../../../../../client/assets/trial.json");

fn order(kind: Example) -> [Example; 3] {
    use Example::*;
    match kind {
        Regular | Unavailable => [Untitled, Notes, Regular],
        Notes | Private => [Untitled, Regular, Notes],
        Untitled => [Notes, Regular, Untitled],
    }
}

fn window(kind: Example) -> &'static [[u8; 7]] {
    match kind {
        Example::Untitled => &LAYERS[3..18],
        Example::Notes | Example::Private => &LAYERS[18..25],
        Example::Regular => &LAYERS[25..37],
        Example::Unavailable => &[],
    }
}

fn body(frame: Rect, kind: Example) -> Option<Rect> {
    let [x, y, w, h, ..] = *window(kind).get(1)?;
    let sx = frame.width() / 160.;
    let sy = frame.height() / 100.;
    Some(rect(
        frame.left() + sx * f32::from(x),
        frame.top() + sy * f32::from(y),
        sx * f32::from(w),
        sy * f32::from(h),
    ))
}

pub(super) fn hit(frame: Rect, kind: Example, pos: Pos2) -> Option<Example> {
    order(kind).into_iter().rev().find(|candidate| {
        body(frame, *candidate).is_some_and(|r| {
            pos.x >= r.left() && pos.x < r.right() && pos.y >= r.top() && pos.y < r.bottom()
        })
    })
}

// The four radio buttons remain the keyboard and screen reader controls.
// The surface is a redundant pointer shortcut, never another Tab stop.
pub(super) fn activate(ui: &mut Ui, frame: Rect, kind: Example) -> Option<Example> {
    let target = ui.interact(
        frame,
        ui.id().with("synthetic-windows"),
        Sense::click() - Sense::focusable_noninteractive(),
    );
    if target
        .hover_pos()
        .and_then(|p| hit(frame, kind, p))
        .is_some()
    {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    if target.clicked() {
        hit(frame, kind, target.interact_pointer_pos()?)
    } else {
        None
    }
}

pub(super) fn mark(ui: &Ui, frame: Rect, kind: Example) {
    if let Some(bounds) = body(frame, kind) {
        let outline = bounds.expand(frame.width() / 160.);
        let painter = ui.painter().with_clip_rect(ui.clip_rect().intersect(frame));
        for (width, color) in [
            (3., Color32::from_rgb(22, 48, 90)),
            (1.5_f32, Color32::WHITE),
        ] {
            painter.rect_stroke(outline, 1., Stroke::new(width, color), StrokeKind::Middle);
        }
    }
}

pub(super) fn pixels(kind: Example) -> Option<neko_core::privacy::Thumbnail> {
    let mut pixels = Zeroizing::new(vec![0; 160 * 100 * 4]);
    let layers = LAYERS[..3]
        .iter()
        .chain(order(kind).into_iter().flat_map(window))
        .chain(&LAYERS[37..]);
    for &[x, y, w, h, r, g, b] in layers {
        let [x, y, w, h] = [x, y, w, h].map(usize::from);
        if w == 0 || h == 0 || x + w > 160 || y + h > 100 {
            return None;
        }
        for row in y..y + h {
            let start = (row * 160 + x) * 4;
            pixels[start..start + w * 4]
                .as_chunks_mut::<4>()
                .0
                .fill([b, g, r, 255]);
        }
    }
    Some(neko_core::privacy::Thumbnail {
        width: 160,
        height: 100,
        pixels,
    })
}

// Display the actual RGB cells from the production encoder. Any error
// suppresses the image. There is no fallback to the unprotected source.
pub(super) fn mosaic(source: &neko_core::privacy::Thumbnail) -> Option<egui::ColorImage> {
    let protected = neko_core::privacy::protect(source).ok()?;
    let decoder = png::Decoder::new(std::io::Cursor::new(protected.bytes()));
    let mut reader = decoder.read_info().ok()?;
    let mut rgb = [0; 16 * 10 * 3];
    let info = reader.next_frame(&mut rgb).ok()?;
    if (info.width, info.height) != (16, 10)
        || info.color_type != png::ColorType::Rgb
        || info.bit_depth != png::BitDepth::Eight
    {
        return None;
    }
    Some(egui::ColorImage::from_rgb([16, 10], &rgb))
}

// At most three fixed foregrounds and their protected counterparts.
// No user data, permissions, rule names or decisions are cached.
pub(super) fn texture(ui: &Ui, kind: Example, protected: bool) -> Option<egui::TextureHandle> {
    let id = Id::new(("trial-art", order(kind)[2] as u8, protected));
    if let Some(texture) = ui.data_mut(|data| data.get_temp(id)) {
        return Some(texture);
    }
    let mut source = pixels(kind)?;
    let image = if protected {
        mosaic(&source)?
    } else {
        for pixel in source.pixels.as_chunks_mut::<4>().0 {
            pixel.swap(0, 2);
        }
        egui::ColorImage::from_rgba_unmultiplied([160, 100], &source.pixels)
    };
    let texture = ui
        .ctx()
        .load_texture("trial", image, egui::TextureOptions::NEAREST);
    ui.data_mut(|data| data.insert_temp(id, texture.clone()));
    Some(texture)
}
