//! The landscape has two independent states. The blind reflects consent and
//! the weather indicates an outstanding problem. Neither proves delivery.
use egui::{
    Color32, ColorImage, Context, FontData, FontDefinitions, FontFamily, FontId, Painter, Pos2,
    Rect, TextureHandle, TextureOptions, pos2, vec2,
};
use neko_core::model::Snapshot;
use std::{io::Cursor, sync::Arc};

#[derive(Clone, Copy)]
pub struct Palette {
    pub dark: bool,
    pub paper: Color32,
    pub wash: Color32,
    pub field: Color32,
    pub ink: Color32,
    pub soft: Color32,
    pub quiet: Color32,
    pub edge: Color32,
    pub rule: Color32,
    pub field_edge: Color32,
    pub accent: Color32,
    pub action: Color32,
    pub press: Color32,
    pub on: Color32,
    pub tint: Color32,
    pub focus: Color32,
    pub alert: Color32,
    pub advice: Color32,
    pub danger: Color32,
    pub chart: Color32,
    pub chart_b: Color32,
    pub sky: Color32,
}
const fn rgb(v: u32) -> Color32 {
    Color32::from_rgb((v >> 16) as u8, (v >> 8) as u8, v as u8)
}
include!(concat!(env!("OUT_DIR"), "/palette.rs"));
include!(concat!(env!("OUT_DIR"), "/icons.rs"));

impl Palette {
    pub fn new(dark: bool, warning: bool) -> Self {
        match (dark, warning) {
            (false, false) => P0,
            (false, true) => P2,
            (true, false) => P4,
            (true, true) => P6,
        }
    }

    #[cfg(any(windows, test))]
    pub fn contrast(
        background: Color32,
        text: Color32,
        selection: Color32,
        selected: Color32,
    ) -> Self {
        let luminance = |color: Color32| egui::Rgba::from(color).intensity();
        Self {
            dark: luminance(background) < luminance(text),
            paper: background,
            wash: background,
            field: background,
            ink: text,
            soft: text,
            quiet: text,
            edge: text,
            rule: text,
            field_edge: text,
            accent: text,
            action: selection,
            press: selection,
            on: selected,
            tint: background,
            focus: text,
            alert: text,
            advice: background,
            danger: text,
            chart: text,
            chart_b: text,
            sky: background,
        }
    }
}

pub fn regular(size: f32) -> FontId {
    FontId::proportional(size)
}
pub fn bold(size: f32) -> FontId {
    FontId::new(size, FontFamily::Name("Strong".into()))
}

pub fn decode(bytes: &[u8]) -> ColorImage {
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().expect("built-in asset");
    let mut buf = vec![0; reader.output_buffer_size().unwrap()];
    let info = reader.next_frame(&mut buf).expect("image data");
    let size = [info.width as usize, info.height as usize];
    let bytes = &buf[..info.buffer_size()];
    match info.color_type {
        png::ColorType::Rgba => ColorImage::from_rgba_unmultiplied(size, bytes),
        png::ColorType::Rgb => ColorImage::from_rgb(size, bytes),
        _ => unreachable!("only RGB(A) assets"),
    }
}

pub fn icon() -> ColorImage {
    decode(include_bytes!("../../../../client/assets/neko.png"))
}

fn fonts(extra: bool) -> FontDefinitions {
    let mut fonts = FontDefinitions::default();
    fonts.font_data.insert(
        "Interface".into(),
        Arc::new(FontData::from_static(include_bytes!(
            "../assets/regular.otf"
        ))),
    );
    fonts.font_data.insert(
        "Display".into(),
        Arc::new(FontData::from_static(include_bytes!("../assets/bold.otf"))),
    );
    let mut normal = fonts.families[&FontFamily::Proportional].clone();
    // Do not bring a multi-megabyte CJK collection into a normal startup.
    // For unusual device names or user-entered text, consult system fonts
    // only. Never download fonts, look up the string or scan font folders.
    if extra && let Some(data) = system_font() {
        fonts.font_data.insert("System".into(), Arc::new(data));
        normal.insert(0, "System".into());
    }
    let mut strong = normal.clone();
    normal.insert(0, "Interface".into());
    strong.insert(0, "Display".into());
    fonts.families.insert(FontFamily::Proportional, normal);
    fonts
        .families
        .insert(FontFamily::Name("Strong".into()), strong);
    fonts
}
fn system_font() -> Option<FontData> {
    #[cfg(windows)]
    let paths = {
        let root = std::path::PathBuf::from(std::env::var_os("WINDIR")?).join("Fonts");
        [
            (root.join("msyh.ttc"), 0),
            (root.join("simsun.ttc"), 0),
            (root.join("segoeui.ttf"), 0),
        ]
    };
    #[cfg(not(windows))]
    let paths = [
        ("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", 2),
        ("/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc", 0),
    ];
    paths.into_iter().find_map(|(path, index)| {
        let mut font = FontData::from_owned(std::fs::read(path).ok()?);
        font.index = index;
        Some(font)
    })
}

const TEXT: &str = include_str!("../assets/chars.txt");
fn missing(s: &str) -> bool {
    s.chars().any(|c| !c.is_ascii() && !TEXT.contains(c))
}
macro_rules! baked {
    ($name:literal) => {
        include_bytes!(concat!(env!("OUT_DIR"), "/", $name, ".png"))
    };
}
const SCENES: [&[u8]; 8] = [
    baked!("0"),
    baked!("1"),
    baked!("2"),
    baked!("3"),
    baked!("4"),
    baked!("5"),
    baked!("6"),
    baked!("7"),
];

pub struct Art {
    symbols: TextureHandle,
    sky: Option<(usize, TextureHandle)>,
    extra: bool,
}
impl Art {
    pub fn theme(ctx: &Context, theme: neko_core::model::Theme, contrast: Option<Palette>) {
        use egui::ThemePreference as Mode;
        use neko_core::model::Theme;
        let mode = match (contrast.map(|v| v.dark), theme) {
            (Some(true), _) | (None, Theme::Dark) => Mode::Dark,
            (Some(false), _) | (None, Theme::Light) => Mode::Light,
            (None, Theme::System) => Mode::System,
        };
        // Set this before beginning the frame. The font atlas selects a
        // different coverage curve for dark text on paper and light on ink.
        if ctx.options(|o| o.theme_preference) != mode {
            ctx.set_theme(mode);
        }
    }
    pub fn new(ctx: &Context) -> Self {
        ctx.set_fonts(fonts(false));
        ctx.options_mut(|o| o.zoom_with_keyboard = false);
        Self {
            symbols: ctx.load_texture("tools", decode(baked!("icons")), TextureOptions::LINEAR),
            sky: None,
            extra: false,
        }
    }

    pub fn check_text(&mut self, ctx: &Context, s: &Snapshot, typing: &str, user: &str) {
        if !self.extra
            && (missing(&s.device)
                || missing(typing)
                || missing(user)
                || s.scope.excluded.iter().any(|rule| missing(rule)))
        {
            self.extra = true;
            ctx.set_fonts(fonts(true));
        }
    }

    pub fn glyph(&self, painter: &Painter, at: Pos2, size: f32, key: &str, color: Color32) {
        let index = slot(key);
        let uv = Rect::from_min_size(
            pos2((index % 8) as f32 / 8., (index / 8) as f32 / 8.),
            vec2(0.125, 0.125),
        );
        painter.image(
            self.symbols.id(),
            Rect::from_center_size(at, vec2(size, size)),
            uv,
            color,
        );
    }

    pub fn landscape(
        &mut self,
        painter: &Painter,
        rect: Rect,
        dark: bool,
        warning: bool,
        private: bool,
    ) {
        let index = usize::from(dark) * 4 + usize::from(warning) * 2 + usize::from(private);
        if self.sky.as_ref().is_none_or(|(id, _)| *id != index) {
            let texture = painter.ctx().load_texture(
                "landscape",
                decode(SCENES[index]),
                TextureOptions::LINEAR,
            );
            self.sky = Some((index, texture));
        }
        let width = (rect.height() * 342. / 184.).min(rect.width() * 0.78);
        let origin = rect.right_bottom() - vec2(width, width * 184. / 342.);
        let target = Rect::from_min_max(origin, rect.right_bottom());
        painter.image(
            self.sky.as_ref().unwrap().1.id(),
            target,
            Rect::from_min_max(pos2(0., 0.), pos2(1., 1.)),
            Color32::WHITE,
        );
    }
}
