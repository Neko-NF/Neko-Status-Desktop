use super::*;
use std::{cell::Cell, io::Cursor};

fn grant() -> Scope {
    Scope {
        title: true,
        screen: true,
        excluded: vec!["Secret.exe".into()],
    }
}

fn raw(width: usize, height: usize) -> Thumbnail {
    Thumbnail {
        width,
        height,
        pixels: Zeroizing::new([30, 128, 254, 255].repeat(width * height)),
    }
}

#[derive(Default)]
struct Source {
    locked_on: Option<u32>,
    blocked: bool,
    switched: bool,
    title_changed: bool,
    bad_frame: bool,
    reads: Cell<u32>,
    title_reads: Cell<u32>,
    images: Cell<u32>,
    lock_checks: Cell<u32>,
}

impl Capture for Source {
    fn locked(&self) -> bool {
        self.lock_checks.set(self.lock_checks.get() + 1);
        Some(self.lock_checks.get()) == self.locked_on
    }
    fn foreground(&self, scope: &Scope, first: Option<&Foreground>) -> Option<Foreground> {
        self.reads.set(self.reads.get() + 1);
        let name = if self.blocked {
            "SECRET.exe"
        } else {
            "Editor.exe"
        };
        let id = if self.switched && self.reads.get() > 1 {
            "next"
        } else {
            "first"
        };
        observe(scope, first, id.into(), name.into(), || {
            self.title_reads.set(self.title_reads.get() + 1);
            let title = if self.title_changed && self.reads.get() > 1 {
                "changed"
            } else {
                "sample"
            };
            Some(title.into())
        })
    }
    fn thumbnail(&self) -> Result<Thumbnail, Issue> {
        self.images.set(self.images.get() + 1);
        if self.bad_frame {
            Err(Issue::Unavailable)
        } else {
            Ok(raw(241, 159))
        }
    }
}

#[test]
fn no_foreground_on_base_retry_or_already_locked() {
    let source = Source {
        locked_on: Some(1),
        ..Default::default()
    };
    for (scope, retry, title, screen) in [
        (Scope::default(), false, Title::Off, Frame::Off),
        (grant(), true, Title::Retry, Frame::Retry),
        (grant(), false, Title::Locked, Frame::Locked),
    ] {
        let item = collect(&scope, &source, retry);
        assert_eq!(item.selection, Selection { title, screen });
        assert!(item.png.is_none() && item.app.is_none());
    }
    assert_eq!(source.reads.get() + source.images.get(), 0);
    assert_eq!(source.lock_checks.get(), 1);
}

#[test]
fn simulator_uses_the_real_classifier() {
    let scope = grant();
    let source = Source {
        blocked: true,
        ..Default::default()
    };
    let sample = collect(&scope, &source, false);
    assert_eq!(sample.selection, example(&scope, Example::Private));
    assert_eq!(sample.selection.title, Title::Excluded);
    assert_eq!(sample.selection.screen, Frame::Excluded);
    assert_eq!(source.images.get(), 0);
    assert_eq!(example(&scope, Example::Unavailable), unavailable(&scope));
    assert_eq!(
        example(&scope, Example::Regular),
        Selection {
            title: Title::Shared,
            screen: Frame::Mosaic
        }
    );
    let malformed = Scope {
        excluded: vec!["*".into()],
        ..scope
    };
    assert_eq!(
        example(&malformed, Example::Regular),
        unavailable(&malformed)
    );
}

#[test]
fn fixed_examples_are_independent_of_rule_order_and_empty_captions() {
    let mut scope = grant();
    let allowed = example(&scope, Example::Regular);
    assert_eq!(example(&scope, Example::Notes), allowed);
    let reader = example(&scope, Example::Untitled);
    assert_eq!(reader.title, Title::Unavailable);
    assert_eq!(reader.screen, Frame::Mosaic);
    scope.excluded.push("nOTES.exe".into());
    for _ in 0..2 {
        let notes = example(&scope, Example::Notes);
        assert_eq!(notes.title, Title::Excluded);
        assert_eq!(notes.screen, Frame::Excluded);
        assert_eq!(example(&scope, Example::Regular), allowed);
        assert_eq!(example(&scope, Example::Untitled), reader);
        scope.excluded.reverse();
    }
    scope.excluded.push("READER.EXE".into());
    let denied = example(&scope, Example::Untitled);
    assert_eq!(denied.title, Title::Excluded);
    assert_eq!(denied.screen, Frame::Excluded);
}

#[test]
fn a_disallowed_or_changed_window_never_requests_a_caption() {
    for scope in [
        grant(),
        Scope {
            excluded: vec!["*".into()],
            ..grant()
        },
    ] {
        let blocked = Source {
            blocked: true,
            ..Default::default()
        };
        let result = collect(&scope, &blocked, false);
        assert!(result.app.is_none() && result.png.is_none());
        assert_eq!(blocked.title_reads.get(), 0);
        assert_eq!(blocked.images.get(), 0);
    }
    let switched = Source {
        switched: true,
        ..Default::default()
    };
    let result = collect(&grant(), &switched, false);
    assert_eq!(result.selection, unavailable(&grant()));
    assert_eq!(switched.title_reads.get(), 1);

    let first = Foreground {
        name: "Editor.exe".into(),
        id: "original".into(),
        title: "caption".into(),
    };
    for (id, name, prior) in [
        ("", "Editor.exe", None),
        ("original", "Other.exe", Some(&first)),
        ("original", "Editor\u{200b}.exe", None),
    ] {
        assert!(
            observe(&grant(), prior, id.into(), name.into(), || panic!(
                "caption"
            ))
            .is_none()
        );
    }
    let scope = Scope {
        excluded: vec!["*".into()],
        ..grant()
    };
    assert!(
        observe(&scope, None, "id".into(), "Editor.exe".into(), || panic!(
            "bad rule"
        ))
        .is_none()
    );
}

#[test]
fn grants_are_independent() {
    let source = Source::default();
    let shot = collect(
        &Scope {
            title: false,
            ..grant()
        },
        &source,
        false,
    );
    assert_eq!(source.title_reads.get(), 0);
    assert_eq!(source.reads.get(), 2);
    assert!(shot.app.is_none() && shot.png.is_some());
    let caption = collect(
        &Scope {
            screen: false,
            ..grant()
        },
        &source,
        false,
    );
    assert_eq!(source.images.get(), 1);
    assert_eq!(source.title_reads.get(), 1);
    assert!(caption.app.is_some() && caption.png.is_none());
    let blocked = collect(
        &grant(),
        &Source {
            bad_frame: true,
            ..Default::default()
        },
        false,
    );
    assert_eq!(
        blocked.selection,
        Selection {
            title: Title::Shared,
            screen: Frame::Unavailable
        }
    );
    assert!(blocked.app.is_some() && blocked.png.is_none());
}

#[test]
fn discard_both_if_focus_title_or_desktop_changes() {
    for source in [
        Source {
            locked_on: Some(2),
            ..Default::default()
        },
        Source {
            locked_on: Some(3),
            ..Default::default()
        },
        Source {
            switched: true,
            ..Default::default()
        },
        Source {
            title_changed: true,
            ..Default::default()
        },
    ] {
        let item = collect(&grant(), &source, false);
        assert!(item.app.is_none() && item.png.is_none());
        if source.locked_on.is_some() {
            assert_eq!(
                item.selection,
                Selection {
                    title: Title::Locked,
                    screen: Frame::Locked
                }
            );
        } else {
            assert_eq!(item.selection, unavailable(&grant()));
        }
    }
    let late_lock = Source {
        locked_on: Some(2),
        ..Default::default()
    };
    let caption = collect(
        &Scope {
            screen: false,
            ..grant()
        },
        &late_lock,
        false,
    );
    assert!(caption.app.is_none());
    assert_eq!(caption.selection.title, Title::Locked);
}

#[test]
fn protected_png_contains_only_coarse_rgb_cells() {
    let mut input = raw(241, 157);
    // First cell is 15×15. Vary the input across the quantization boundary.
    for y in 0..15 {
        for x in 0..8 {
            let start = (y * 241 + x) * 4;
            input.pixels[start..start + 4].copy_from_slice(&[240, 0, 0, 255]);
        }
    }
    let image = protect(&input).unwrap();
    let mut reader = png::Decoder::new(Cursor::new(image.bytes()))
        .read_info()
        .unwrap();
    let mut pixels = [0; 480];
    let out = reader.next_frame(&mut pixels).unwrap();
    assert_eq!(
        (out.width, out.height, out.color_type),
        (16, 10, png::ColorType::Rgb)
    );
    assert_eq!(&pixels[..3], &[112, 48, 144]);
    assert!(
        pixels[3..]
            .as_chunks::<3>()
            .0
            .iter()
            .all(|p| *p == [240, 144, 16])
    );
    let mut cursor = &image.bytes()[8..];
    while !cursor.is_empty() {
        let size = u32::from_be_bytes(cursor[..4].try_into().unwrap()) as usize;
        assert!(matches!(&cursor[4..8], b"IHDR" | b"IDAT" | b"IEND"));
        cursor = &cursor[12 + size..];
    }
}

#[test]
fn malformed_or_transparent_pixels_fail_closed() {
    let mut input = raw(16, 10);
    input.pixels[639] = 127;
    assert!(protect(&input).is_err());
    input.pixels.pop();
    assert!(protect(&input).is_err());
    for (width, height) in [
        (0, 0),
        (15, 100),
        (32, 9),
        (513, 10),
        (16, 513),
        (usize::MAX, usize::MAX),
    ] {
        input.width = width;
        input.height = height;
        assert!(protect(&input).is_err());
    }
}

#[test]
fn invisible_names_cannot_authorize_a_foreground_or_an_exclusion_list() {
    for name in [
        "Editor\u{200b}.exe",
        "Editor\u{202e}.exe",
        "Editor\u{85}.exe",
    ] {
        let mut scope = grant();
        let ambiguous = Foreground {
            id: "foreground".into(),
            name: name.into(),
            title: "synthetic".into(),
        };
        assert_eq!(choose(&scope, Some(&ambiguous)), unavailable(&scope));
        scope.excluded = vec![name.into()];
        let source = Source::default();
        let result = collect(&scope, &source, false);
        assert_eq!(result.selection, unavailable(&scope));
        assert!(result.png.is_none() && result.app.is_none());
        assert_eq!(source.images.get(), 0);
    }
}
