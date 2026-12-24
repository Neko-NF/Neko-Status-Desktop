//! Offline worker for scripts/performance/privacy. No desktop or protocol adapter.
use base64::{Engine, engine::general_purpose::STANDARD};
use neko_core::{
    model::{Example, Frame, Issue, Scope, Title},
    privacy::{Capture, Foreground, Thumbnail, choose, collect, example, protect},
};
use serde_json::json;
use std::{
    cell::Cell,
    hint::black_box,
    io::{self, BufRead},
    time::Instant,
};
use zeroize::Zeroizing;

fn pixels(width: usize, height: usize, seed: usize) -> Thumbnail {
    let mut data = Zeroizing::new(Vec::with_capacity(width * height * 4));
    for y in 0..height {
        for x in 0..width {
            // A 6×6 block and its corresponding single pixel quantize identically.
            let (a, b) = if width == 96 { (x / 6, y / 6) } else { (x, y) };
            data.extend_from_slice(&[
                (((a * 73 + b * 17 + seed * 37) & 224) | ((x * 7 + y * 3 + seed * 17) & 31)) as u8,
                (((a * 13 + b * 127 + seed * 23) & 224) | ((y * 11 + (x ^ y) + seed * 37) & 31))
                    as u8,
                (((a * 137 + b * 53 + seed * 73) & 224) | ((x * 5 + y * 3 + seed * 29) & 31)) as u8,
                255,
            ]);
        }
    }
    Thumbnail {
        width,
        height,
        pixels: data,
    }
}

fn focus(excluded: bool) -> Foreground {
    Foreground {
        id: "fixture".into(),
        name: if excluded {
            "ITEM-63.EXE"
        } else {
            "Editor.exe"
        }
        .into(),
        title: "示例笔记".into(),
    }
}

struct Synthetic {
    frames: [Thumbnail; 2],
    excluded: bool,
    locks: Cell<usize>,
    reads: Cell<usize>,
    copies: Cell<usize>,
}

impl Capture for Synthetic {
    fn locked(&self) -> bool {
        self.locks.set(self.locks.get() + 1);
        false
    }

    fn foreground(&self, scope: &Scope, _: Option<&Foreground>) -> Option<Foreground> {
        assert!(scope.title);
        self.reads.set(self.reads.get() + 1);
        Some(focus(self.excluded))
    }

    fn thumbnail(&self) -> Result<Thumbnail, Issue> {
        let i = self.copies.get();
        self.copies.set(i + 1);
        let input = &self.frames[i % 2];
        Ok(Thumbnail {
            width: input.width,
            height: input.height,
            pixels: input.pixels.clone(),
        })
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Job {
    Off,
    Empty,
    Preview,
    Rule,
    Blocked,
    TitleOnly,
    Wipe,
    Cells,
    Protect,
    Frame,
    Limit,
}

struct Lab {
    job: Job,
    scope: Scope,
    item: Foreground,
    source: Synthetic,
}

impl Lab {
    fn new(job: Job) -> Self {
        let (w, h) = if job == Job::Limit {
            (512, 512)
        } else if job == Job::Cells {
            (16, 10)
        } else {
            (96, 60)
        };
        Self {
            job,
            scope: Scope {
                title: job != Job::Off,
                screen: !matches!(job, Job::Off | Job::TitleOnly),
                excluded: if job == Job::Empty {
                    Vec::new()
                } else {
                    (0..64).map(|i| format!("item-{i:02}.exe")).collect()
                },
            },
            item: focus(true),
            source: Synthetic {
                frames: [pixels(w, h, 0), pixels(w, h, 1)],
                excluded: job == Job::Blocked,
                locks: Cell::new(0),
                reads: Cell::new(0),
                copies: Cell::new(0),
            },
        }
    }

    fn batch(&self, n: usize) {
        let mut bytes = 0;
        let mut valid = 0;
        let t = Instant::now();
        for i in 0..n {
            let scope = black_box(&self.scope);
            let ok = match self.job {
                Job::Empty | Job::Preview => {
                    let s = example(scope, Example::Regular);
                    s.title == Title::Shared && s.screen == Frame::Mosaic
                }
                Job::Rule => {
                    let s = choose(scope, Some(black_box(&self.item)));
                    s.title == Title::Excluded && s.screen == Frame::Excluded
                }
                Job::Wipe => {
                    // Reproduce the synthetic input allocation and zeroizing drop alone.
                    let raw = self.source.thumbnail().unwrap();
                    black_box(&raw.pixels).len() == 96 * 60 * 4
                }
                Job::Cells | Job::Protect | Job::Limit => {
                    let image = protect(black_box(&self.source.frames[i % 2])).unwrap();
                    let size = black_box(image.bytes()).len();
                    bytes += size;
                    size > 0
                }
                _ => {
                    let result = collect(scope, black_box(&self.source), false);
                    let s = result.selection;
                    let size = result
                        .png
                        .as_ref()
                        .map_or(0, |image| black_box(image.bytes()).len());
                    bytes += size;
                    match self.job {
                        Job::Off => {
                            s.title == Title::Off
                                && s.screen == Frame::Off
                                && result.app.is_none()
                                && size == 0
                        }
                        Job::Blocked => {
                            s.title == Title::Excluded
                                && s.screen == Frame::Excluded
                                && result.app.is_none()
                                && size == 0
                        }
                        Job::TitleOnly => {
                            s.title == Title::Shared
                                && s.screen == Frame::Off
                                && result.app.is_some()
                                && size == 0
                        }
                        Job::Frame => {
                            s.title == Title::Shared
                                && s.screen == Frame::Mosaic
                                && result.app.is_some()
                                && size > 0
                        }
                        _ => unreachable!(),
                    }
                }
            };
            valid += usize::from(ok);
        }
        let ns = t.elapsed().as_nanos();
        let calls = [
            self.source.locks.take(),
            self.source.reads.take(),
            self.source.copies.take(),
        ];
        println!("{}", json!([ns, valid, bytes, calls]));
    }
}

fn proof() {
    let lab = Lab::new(Job::Frame);
    for (seed, raw) in lab.source.frames.iter().enumerate() {
        let direct = protect(raw).unwrap();
        let full = collect(&lab.scope, &lab.source, false).png.unwrap();
        assert_eq!(direct.bytes(), full.bytes());
        assert_eq!(
            direct.bytes(),
            protect(&pixels(16, 10, seed)).unwrap().bytes()
        );
        println!("{}", STANDARD.encode(direct.bytes()));
    }
    for seed in 0..2 {
        let image = protect(&pixels(512, 512, seed)).unwrap();
        println!("{}", STANDARD.encode(image.bytes()));
    }
    let mut transparent = pixels(96, 60, 0);
    *transparent.pixels.last_mut().unwrap() = 127;
    assert!(protect(&transparent).is_err());
    assert!(protect(&pixels(513, 10, 0)).is_err());
}

fn main() {
    if cfg!(debug_assertions) {
        panic!("release worker only");
    }
    let job = match std::env::args().nth(1).as_deref() {
        Some("off") => Job::Off,
        Some("empty") => Job::Empty,
        Some("preview") => Job::Preview,
        Some("rule") => Job::Rule,
        Some("blocked") => Job::Blocked,
        Some("title") => Job::TitleOnly,
        Some("wipe") => Job::Wipe,
        Some("cells") => Job::Cells,
        Some("protect") => Job::Protect,
        Some("frame") => Job::Frame,
        Some("limit") => Job::Limit,
        Some("proof") => return proof(),
        _ => panic!("expected a synthetic workload"),
    };
    let lab = Lab::new(job);
    println!("ready");
    for line in io::stdin().lock().lines() {
        let count: usize = line.unwrap().parse().unwrap();
        assert!((2..=16384).contains(&count) && count.is_multiple_of(2));
        lab.batch(count);
    }
}
