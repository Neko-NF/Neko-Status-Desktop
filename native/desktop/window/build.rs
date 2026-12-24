//! Share artwork and palette with the other two windows. Only pre-rendered
//! bytes and color constants reach the executable. No web runtime or build
//! tool, external SVG images, or fonts are needed to generate the scenes.
use resvg::{tiny_skia, usvg};
use std::{collections::BTreeMap, env, fs, path::PathBuf};

const SVG: &str = include_str!("../../../client/assets/landscape.svg");
const CSS: &str = include_str!("../../../client/web/style.css");

fn colors(selector: &str) -> BTreeMap<&'static str, &'static str> {
    let (_, body) = CSS.split_once(selector).expect("theme selector");
    let (body, _) = body.split_once('}').expect("theme block");
    body.split(';')
        .filter_map(|line| line.trim().strip_prefix("--")?.split_once(':'))
        .map(|(name, value)| (name, value.trim()))
        .collect()
}

fn main() {
    println!("cargo:rerun-if-changed=../../../client/assets/symbols.json");
    println!("cargo:rerun-if-changed=../../../client/assets/landscape.svg");
    println!("cargo:rerun-if-changed=../../../client/assets/neko.ico");
    println!("cargo:rerun-if-changed=../../../client/assets/neko.png");
    println!("cargo:rerun-if-changed=../../../client/web/style.css");
    println!("cargo:rerun-if-changed=app.manifest");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    icons(&out);
    let mut palette = String::new();
    for dark in [false, true] {
        let base = colors(if dark {
            ":root[data-theme=\"dark\"] {"
        } else {
            ":root {"
        });
        let mut alert = base.clone();
        alert.extend(colors(if dark {
            "[data-theme=\"dark\"] .caution {"
        } else {
            "\n.caution {"
        }));
        for warning in [false, true] {
            let theme = if warning { &alert } else { &base };
            // Unknown values must fail the build rather than paint black.
            let mut scene = SVG
                .replace(
                    "xmlns=",
                    "xmlns:xlink=\"http://www.w3.org/1999/xlink\" xmlns=",
                )
                .replace(" href=", " xlink:href=");
            for (&key, &value) in theme {
                let value = if value == "transparent" {
                    "none"
                } else {
                    value
                };
                scene = scene.replace(&format!("var(--{key})"), value);
            }
            assert!(!scene.contains("var("));
            let index = 4 * u8::from(dark) + 2 * u8::from(warning);
            let mut code = format!("const P{index}: Palette = Palette {{ dark: {dark},");
            for key in [
                "paper",
                "wash",
                "field",
                "ink",
                "soft",
                "quiet",
                "edge",
                "rule",
                "field-edge",
                "accent",
                "action",
                "press",
                "on",
                "tint",
                "focus",
                "alert",
                "advice",
                "danger",
                "chart",
                "chart-b",
                "sky",
            ] {
                let value = theme[key].strip_prefix('#').unwrap();
                assert!(value.len() == 6 && value.bytes().all(|c| c.is_ascii_hexdigit()));
                code.push_str(&format!("{}:rgb(0x{value}),", key.replace('-', "_")));
            }
            palette.push_str(&code);
            palette.push_str("};\n");
            for private in [false, true] {
                let mut svg = scene.clone();
                for (class, visible) in [
                    ("starlight", dark && !warning),
                    ("birds", !dark && !warning),
                    ("sleep", private),
                    ("rain", warning),
                    ("eyes", !private),
                    ("crater", dark),
                ] {
                    if !visible {
                        svg = svg.replace(&format!("class=\"{class}\""), "display=\"none\"");
                    }
                }
                if dark {
                    svg = svg.replace("class=\"crater\"", "opacity=\".42\"");
                }
                let blind = if private { -3 } else { -35 };
                let sun = if private { 13 } else { 0 };
                let opacity = if warning { ".58" } else { "1" };
                svg = svg
                    .replace(
                        "class=\"blind\"",
                        &format!("transform=\"translate(0 {blind})\""),
                    )
                    .replace(
                        "class=\"sky-body\"",
                        &format!("transform=\"translate(0 {sun})\" opacity=\"{opacity}\""),
                    );
                let tree = usvg::Tree::from_str(&svg, &usvg::Options::default()).unwrap();
                let mut pixmap = tiny_skia::Pixmap::new(684, 368).unwrap();
                resvg::render(
                    &tree,
                    tiny_skia::Transform::from_scale(2., 2.),
                    &mut pixmap.as_mut(),
                );
                let id = index + u8::from(private);
                pixmap.save_png(out.join(format!("{id}.png"))).unwrap();
            }
        }
    }
    fs::write(out.join("palette.rs"), palette).unwrap();
    if env::var_os("CARGO_CFG_WINDOWS").is_some() {
        winresource::WindowsResource::new()
            .set("ProductName", "Neko Next Native")
            .set("FileDescription", "Neko Next Native")
            .set("OriginalFilename", "NekoNextNative.exe")
            .set("InternalName", "NekoNextNative")
            .set_language(0x409)
            .set_icon("../../../client/assets/neko.ico")
            .set_manifest_file("app.manifest")
            .compile_for("NekoNextNative")
            .expect("compile Windows application resources");
    }
}

fn icons(out: &std::path::Path) {
    let icons: BTreeMap<String, String> =
        serde_json::from_str(include_str!("../../../client/assets/symbols.json")).unwrap();
    let mut atlas = String::from(
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="192" height="192" stroke="white" color="white" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">"#,
    );
    assert!(icons.len() <= 64);
    let mut slots = String::from("fn slot(name: &str) -> u8 { match name {");
    for (i, (name, paths)) in icons.iter().enumerate() {
        slots.push_str(&format!("{name:?} => {i},"));
        atlas.push_str(&format!(
            r#"<g transform="translate({} {})">{paths}</g>"#,
            i % 8 * 24,
            i / 8 * 24
        ));
    }
    atlas.push_str("</svg>");
    slots.push_str("_ => panic!(\"unknown symbol {name}\"), } }\n");
    let tree = usvg::Tree::from_str(&atlas, &usvg::Options::default()).unwrap();
    let mut pixmap = tiny_skia::Pixmap::new(384, 384).unwrap();
    resvg::render(
        &tree,
        tiny_skia::Transform::from_scale(2., 2.),
        &mut pixmap.as_mut(),
    );
    pixmap.save_png(out.join("icons.png")).unwrap();
    fs::write(out.join("icons.rs"), slots).unwrap();
}
