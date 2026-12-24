//! Permission decisions are shared by the simulator and desktop captures.
//! Nothing here starts a timer, writes to disk or knows how to upload a file.
use crate::model::{Example, Frame, Issue, Scope, Selection, Title};
use crate::validate::{valid_rule, validate_rules};
use zeroize::{Zeroize, Zeroizing};

pub struct Foreground {
    pub id: String,
    pub name: String,
    pub title: String,
}
impl Drop for Foreground {
    fn drop(&mut self) {
        self.id.zeroize();
        self.name.zeroize();
        self.title.zeroize();
    }
}

pub struct Thumbnail {
    pub width: usize,
    pub height: usize,
    pub pixels: Zeroizing<Vec<u8>>,
}

pub trait Capture {
    fn locked(&self) -> bool;
    fn foreground(&self, scope: &Scope, first: Option<&Foreground>) -> Option<Foreground>;
    fn thumbnail(&self) -> Result<Thumbnail, Issue>;
}

/// The constructor is private. The network adapter cannot pass a screenshot
/// through by accident, even if it happens to be a syntactically valid PNG.
pub struct Protected(Zeroizing<Vec<u8>>);

impl Protected {
    pub fn bytes(&self) -> &[u8] {
        &self.0
    }
}

pub struct Collection {
    pub selection: Selection,
    pub app: Option<Foreground>,
    pub png: Option<Protected>,
}

impl From<Selection> for Collection {
    fn from(selection: Selection) -> Self {
        Self {
            selection,
            app: None,
            png: None,
        }
    }
}

fn restrict(scope: &Scope, title: Title, screen: Frame) -> Selection {
    Selection {
        title: if scope.title { title } else { Title::Off },
        screen: if scope.screen { screen } else { Frame::Off },
    }
}

fn unavailable(scope: &Scope) -> Selection {
    restrict(scope, Title::Unavailable, Frame::Unavailable)
}

// None means we could not prove identity or interpret the rules. An
// explicit exclusion is distinct so the receipt can report it accurately.
fn permitted(scope: &Scope, item: &Foreground) -> Option<bool> {
    if item.id.is_empty() || !valid_rule(&item.name) || validate_rules(&scope.excluded).is_err() {
        return None;
    }
    let name = item.name.to_lowercase();
    Some(
        !scope
            .excluded
            .iter()
            .any(|rule| rule.to_lowercase() == name),
    )
}

// Never request even a caption length before the rules and, on the second
// read, the original window identity have authorized this exact application.
#[cfg(any(windows, test))]
pub(crate) fn observe(
    scope: &Scope,
    first: Option<&Foreground>,
    id: String,
    name: String,
    caption: impl FnOnce() -> Option<String>,
) -> Option<Foreground> {
    let mut item = Foreground {
        id,
        name,
        title: String::new(),
    };
    if first.is_some_and(|prior| prior.id != item.id || prior.name != item.name) {
        return None;
    }
    if permitted(scope, &item)? && scope.title {
        item.title = caption()?;
    }
    Some(item)
}

pub fn choose(scope: &Scope, foreground: Option<&Foreground>) -> Selection {
    let Some(item) = foreground else {
        return unavailable(scope);
    };
    match permitted(scope, item) {
        Some(true) => {}
        Some(false) => return restrict(scope, Title::Excluded, Frame::Excluded),
        None => return unavailable(scope),
    }
    let title = if (1..=191).contains(&item.title.encode_utf16().count()) {
        Title::Shared
    } else {
        Title::Unavailable
    };
    restrict(scope, title, Frame::Mosaic)
}

/// A fixed foreground and its synthetic caption. The legacy Private
/// selector intentionally follows the first rule, unlike Notes.
pub fn example_subject(scope: &Scope, example: Example) -> Option<(&str, &'static str)> {
    Some(match example {
        Example::Unavailable => return None,
        Example::Regular => ("Editor.exe", "夜航计划.txt · 编辑器"),
        Example::Notes => ("Notes.exe", "周末清单 · 便笺"),
        Example::Untitled => ("Reader.exe", ""),
        Example::Private => (
            scope
                .excluded
                .first()
                .map(String::as_str)
                .unwrap_or("Notes.exe"),
            "示例笔记",
        ),
    })
}

pub fn example(scope: &Scope, example: Example) -> Selection {
    let foreground = example_subject(scope, example).map(|(name, title)| Foreground {
        name: name.into(),
        title: title.into(),
        id: "sample".into(),
    });
    choose(scope, foreground.as_ref())
}

const WIDTH: usize = 16;
const HEIGHT: usize = 10;

/// Encode fresh RGB cells. No alpha, filenames or source chunks survive.
/// The largest sum fits in u32 even if every pixel landed in one cell.
pub fn protect(input: &Thumbnail) -> Result<Protected, Issue> {
    let (w, h) = (input.width, input.height);
    if !(WIDTH..=512).contains(&w)
        || !(HEIGHT..=512).contains(&h)
        || input.pixels.len() != w * h * 4
    {
        return Err(Issue::Unavailable);
    }
    let mut data = Zeroizing::new([0u8; WIDTH * HEIGHT * 3]);
    for row in 0..HEIGHT {
        for col in 0..WIDTH {
            let mut rgb = [0u32; 3];
            let mut count = 0;
            for y in (row * h / HEIGHT)..((row + 1) * h / HEIGHT) {
                for x in (col * w / WIDTH)..((col + 1) * w / WIDTH) {
                    let start = (y * w + x) * 4;
                    let pixel = &input.pixels[start..start + 4];
                    if pixel[3] < 128 {
                        return Err(Issue::Unavailable);
                    }
                    rgb[0] += pixel[2] as u32;
                    rgb[1] += pixel[1] as u32;
                    rgb[2] += pixel[0] as u32;
                    count += 1;
                }
            }
            for (i, sum) in rgb.iter().enumerate() {
                data[(row * WIDTH + col) * 3 + i] = ((sum / count / 32) * 32 + 16) as u8;
            }
        }
    }
    let mut bytes = Zeroizing::new(Vec::with_capacity(640));
    {
        let mut encoder = png::Encoder::new(&mut *bytes, WIDTH as u32, HEIGHT as u32);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().map_err(|_| Issue::Unavailable)?;
        writer
            .write_image_data(&data[..])
            .map_err(|_| Issue::Unavailable)?;
        writer.finish().map_err(|_| Issue::Unavailable)?;
    }
    Ok(Protected(bytes))
}

/// Call only after a successful preflight. The caller rechecks active consent
/// and its deadline once the blocking operation returns, *before* upload.
pub fn collect(scope: &Scope, source: &dyn Capture, retry: bool) -> Collection {
    if !scope.title && !scope.screen {
        return Selection {
            title: Title::Off,
            screen: Frame::Off,
        }
        .into();
    }
    if retry {
        return restrict(scope, Title::Retry, Frame::Retry).into();
    }
    let locked = || restrict(scope, Title::Locked, Frame::Locked).into();
    if source.locked() {
        return locked();
    }
    let Some(first) = source.foreground(scope, None) else {
        return unavailable(scope).into();
    };
    let mut selection = choose(scope, Some(&first));
    if selection.title != Title::Shared && selection.screen != Frame::Mosaic {
        return selection.into();
    }
    let mut png = None;
    if selection.screen == Frame::Mosaic {
        match source.thumbnail().and_then(|raw| protect(&raw)) {
            Ok(image) => png = Some(image),
            Err(_) => selection.screen = Frame::Unavailable,
        }
        if source.locked() {
            return locked();
        }
        let unchanged = source.foreground(scope, Some(&first)).is_some_and(|after| {
            first.id == after.id
                && first.name == after.name
                && (!scope.title || first.title == after.title)
        });
        if !unchanged {
            return unavailable(scope).into();
        }
    }
    if source.locked() {
        return locked();
    }
    let app = (selection.title == Title::Shared).then_some(first);
    Collection {
        selection,
        app,
        png,
    }
}

#[cfg(test)]
mod tests;
