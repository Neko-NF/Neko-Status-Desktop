//! Same capability boundary for a WebView invocation and a native command.
use crate::model::*;
use serde_json::Value;
use std::collections::HashSet;
use url::Url;

fn require(ok: bool) -> Result<(), Issue> {
    ok.then_some(()).ok_or(Issue::Invalid)
}

fn text(value: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&value.encode_utf16().count())
        && !value.chars().any(|c| c.is_ascii_control())
}

pub fn endpoint(input: &str) -> Result<String, Issue> {
    service_endpoint(input, false)
}

pub fn service_endpoint(input: &str, isolated: bool) -> Result<String, Issue> {
    require(text(input, 1, 255))?;
    let (authority, tls) = if let Some(host) = input.strip_prefix("https://") {
        (host, true)
    } else {
        (input.strip_prefix("http://").ok_or(Issue::Invalid)?, false)
    };
    let host = authority.strip_suffix('/').unwrap_or(authority);
    require(
        host.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".-:[]".contains(&b)),
    )?;
    if host.starts_with('[') {
        require(host.bytes().all(|b| !b.is_ascii_uppercase()))?;
    }
    let url = Url::parse(input).map_err(|_| Issue::Invalid)?;
    // The lab never resolves a hostname, even one normally mapped to loopback.
    if isolated {
        require(matches!(url.host_str(), Some("127.0.0.1" | "[::1]")))?;
    }
    let loopback = matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"));
    require((tls || loopback) && url.port() != Some(0))?;
    // Reject alternate IPv4 notations, normalized paths, ambiguous default or
    // duplicate ports and credentials, even if URL parsing would accept them.
    let normalized = url.origin().ascii_serialization();
    let exact = input
        .strip_suffix('/')
        .unwrap_or(input)
        .to_ascii_lowercase();
    let default_port = if tls { ":443" } else { ":80" };
    require(exact == normalized || exact.strip_suffix(default_port) == Some(&normalized))?;
    Ok(normalized)
}

pub fn valid_key(value: &str) -> bool {
    (1..=2048).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_graphic())
}

// Match Unicode Default_Ignorable_Code_Point in client/shared/validate.ts,
// plus controls and the two line/paragraph separators. Never remove them and
// accidentally turn one process name into a different rule.
fn hidden_in_name(c: char) -> bool {
    c.is_control()
        || matches!(c as u32,
        0x00ad | 0x034f | 0x061c | 0x115f..=0x1160 | 0x17b4..=0x17b5 |
        0x180b..=0x180f | 0x200b..=0x200f | 0x2028..=0x202e |
        0x2060..=0x206f | 0x3164 | 0xfe00..=0xfe0f | 0xfeff | 0xffa0 |
        0xfff0..=0xfff8 | 0x1bca0..=0x1bca3 | 0x1d173..=0x1d17a |
        0xe0000..=0xe0fff)
}

pub fn valid_rule(value: &str) -> bool {
    (5..=128).contains(&value.encode_utf16().count())
        && !value.chars().any(hidden_in_name)
        && value == value.trim()
        && value.to_ascii_lowercase().ends_with(".exe")
        && !value.contains(['/', '\\', '<', '>', ':', '"', '|', '?', '*'])
}

pub fn validate_rules(values: &[String]) -> Result<(), Issue> {
    require(values.len() <= 64)?;
    let mut unique = HashSet::with_capacity(values.len());
    require(
        values
            .iter()
            .all(|name| valid_rule(name) && unique.insert(name.to_lowercase())),
    )
}

pub fn validate_preferences(prefs: &Preferences) -> Result<(), Issue> {
    require(INTERVALS.contains(&prefs.interval))
}

pub fn validate(cmd: &Command) -> Result<(), Issue> {
    require(cmd.context().is_none_or(|n| n <= 9_007_199_254_740_991))?;
    match cmd {
        Command::Pair(p) => {
            endpoint(&p.endpoint)?;
            require(match p.method {
                Method::Login => text(&p.user, 1, 128) && text(&p.secret, 1, 2048),
                Method::Key => p.user.is_empty() && valid_key(&p.secret),
            })
        }
        Command::Start { scope, minutes, .. } => {
            require(LIMITS.contains(minutes))?;
            validate_rules(&scope.excluded)
        }
        Command::Preview { scope, .. } => validate_rules(&scope.excluded),
        Command::Rules { excluded, .. } => validate_rules(excluded),
        Command::Settings { prefs, .. } => validate_preferences(prefs),
        Command::Migrate { review_id, .. } => {
            require(uuid::Uuid::parse_str(review_id).is_ok_and(|id| {
                id.get_version_num() == 4
                    && id.get_variant() == uuid::Variant::RFC4122
                    && id.to_string() == *review_id
            }))
        }
        _ => Ok(()),
    }
}

pub fn parse(raw: Value) -> Result<Command, Issue> {
    // serde also accepts positional arrays for certain structs. The window
    // vocabulary is deliberately narrower and always requires named fields.
    require(
        raw.is_object()
            && raw.get("scope").is_none_or(Value::is_object)
            && raw.get("prefs").is_none_or(Value::is_object),
    )?;
    let command = serde_json::from_value(raw).map_err(|_| Issue::Invalid)?;
    validate(&command)?;
    Ok(command)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn same_command_fixtures_as_window() {
        let cases: Value =
            serde_json::from_str(include_str!("../../../../tests/next/commands.json")).unwrap();
        for (group, valid) in [("valid", true), ("invalid", false)] {
            for (i, value) in cases[group].as_array().unwrap().iter().enumerate() {
                assert_eq!(parse(value.clone()).is_ok(), valid, "{group} {i}");
            }
        }
    }

    #[test]
    fn scalar_limits_are_shared_with_js() {
        assert!(valid_rule("工作笔记.EXE"));
        for value in [
            "\u{feff}test.exe",
            " .exe",
            ".exe",
            "a/b.exe",
            "a?\n.exe",
            "a:.exe",
        ] {
            assert!(!valid_rule(value));
        }
        assert!(!valid_rule(&format!("{}.exe", "🐈".repeat(63))));
        assert!(!valid_key("two words"));
        assert!(
            validate_rules(&(0..65).map(|i| format!("app{i}.exe")).collect::<Vec<_>>()).is_err()
        );
        assert!(parse(json!({"kind":"forget", "context":9007199254740992_u64})).is_err());
        assert!(
            parse(json!({"kind":"start","scope":[true,true,[]],"minutes":15,"context":0})).is_err()
        );
        assert!(
            parse(
                json!({"kind":"pair","endpoint":"https://demo.example","user":"","method":"key",
            "secret":"unused","context":0,"remember":false,"raw":true})
            )
            .is_err()
        );
    }

    #[test]
    fn only_unambiguous_origins() {
        assert_eq!(
            endpoint("https://Demo.Example:443/").unwrap(),
            "https://demo.example"
        );
        assert_eq!(endpoint("http://[::1]:4356").unwrap(), "http://[::1]:4356");
        assert_eq!(endpoint("http://127.0.0.1:80").unwrap(), "http://127.0.0.1");
        for input in [
            "file:///dev/null",
            "https://a@demo.example",
            "http://192.168.1.1",
            "https://a.b/#key",
            "http://0x7f000001",
            "http://127.1",
            "https://demo.example:0",
            "https://a.b/path",
            "https://a.b?q=x",
            "https://example.com\\@test.example",
            "http://localhost.example",
            " http://localhost",
            "https://demo.example:",
            "https://a.example:8443:443",
            "https://example.com/../",
            "https://example.com//",
            "https://tést.example",
        ] {
            assert_eq!(endpoint(input), Err(Issue::Invalid), "{input}");
        }
    }

    #[test]
    fn version_matches_client() {
        let data: Value =
            serde_json::from_str(include_str!("../../../../client/version.json")).unwrap();
        assert_eq!(VERSION, data["version"]);
    }
}
