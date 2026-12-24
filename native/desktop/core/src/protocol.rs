//! The six desktop endpoints on the explicitly paired origin.
//!
//! Each future owns one operation. The engine drops it on withdrawal and
//! performs a fresh preflight before collecting data for a new report.
use std::time::Duration;

use chrono::{SecondsFormat, Utc};
use reqwest::{Client, Method as HttpMethod, multipart};
use serde::Serialize;
use serde_json::Value;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::{
    model::{
        Auth, ExitSource, Fault, Frame, Identity, ImageResult, Issue, Method, PairCommand, Power,
        Title, VERSION,
    },
    privacy::Collection,
    validate::valid_key,
};

mod http;

const FINAL_TIMEOUT: Duration = Duration::from_millis(1200);

#[derive(Clone)]
pub struct Protocol {
    identity: Identity,
    client: Client,
    isolated: bool,
}

// Serialize borrowed values directly. Account credentials never enter a
// generic JSON map, activity record, or client-facing error.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Login<'a> {
    username: &'a str,
    password: &'a str,
    client_instance_id: &'a str,
    client_version: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Exchange<'a> {
    device_name: &'a str,
    platform: &'a str,
    device_fingerprint: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Logout<'a> {
    refresh_token: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report<'a> {
    device_key: &'a str,
    device_fingerprint: &'a str,
    client_version: &'a str,
    app_version: &'a str,
    runtime_session_id: &'a str,
    app_name: &'a str,
    package_name: &'a str,
    status: &'a str,
    battery_level: u8,
    is_charging: bool,
    screen_status: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Lifecycle<'a> {
    event_id: &'a str,
    event_type: &'a str,
    reason: &'a str,
    source: ExitSource,
    runtime_session_id: &'a str,
    occurred_at: String,
    client_version: &'a str,
}

struct Reply(Value);

/// A reported takeover can follow a committed write. It invalidates the
/// binding but is not a rejection of the submitted data.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ReportReceipt {
    Confirmed(ImageResult),
    Takeover,
}

impl Reply {
    fn accepted(&self) -> bool {
        self.0["success"] == true
            && ["ok", "accepted"]
                .iter()
                .all(|field| self.0.get(*field).is_none_or(|v| v == true))
    }
}

impl Drop for Reply {
    fn drop(&mut self) {
        // Best effort. The HTTP and TLS stacks own their own transient buffers.
        for field in ["token", "accessToken", "refreshToken", "deviceKey"] {
            if let Some(Value::String(secret)) = self.0.get_mut(field) {
                secret.zeroize();
            }
        }
    }
}

fn valid_token(value: &str) -> bool {
    (1..=8192).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_graphic())
}

fn present(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::String(s) => !s.is_empty(),
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::Array(_) | Value::Object(_) => true,
    }
}

impl Protocol {
    pub fn new(identity: Identity) -> Result<Self, Issue> {
        Ok(Self {
            identity,
            client: http::client()?,
            isolated: crate::platform::test_profile(),
        })
    }

    fn require_identity(&self) -> Result<(), Issue> {
        if self.identity.fingerprint.is_empty() {
            return Err(Issue::Unavailable);
        }
        Ok(())
    }

    pub async fn authorize(&self, auth: &Auth) -> Result<(), Fault> {
        self.validate_key(&auth.endpoint, &auth.key).await
    }

    async fn validate_key(&self, origin: &str, key: &str) -> Result<(), Fault> {
        self.require_identity()?;
        if !valid_key(key) {
            return Err(Issue::Invalid.into());
        }
        let request = self
            .request(HttpMethod::GET, origin, "/api/device/validate", Some(key))?
            .query(&[("fingerprint", &self.identity.fingerprint)]);
        let reply = self.perform(request).await?;
        let data = &reply.0;
        let mismatch = data["fingerprintMatch"] == false;
        if data["valid"] == false
            || present(&data["warning"])
            || present(&data["takeoverRequired"])
            || (mismatch && present(&data["boundFingerprint"]))
        {
            return Err(Issue::Denied.into());
        }
        // A missing field is NOT the explicit null of a never-bound key.
        let unbound = mismatch && data.get("boundFingerprint") == Some(&Value::Null);
        if !reply.accepted()
            || data["valid"] != true
            || !(data["fingerprintMatch"] == true || unbound)
        {
            return Err(Issue::Unconfirmed.into());
        }
        Ok(())
    }

    pub async fn pair(&self, cmd: &PairCommand) -> Result<Zeroizing<String>, Fault> {
        match cmd.method {
            Method::Key => {
                self.validate_key(&cmd.endpoint, &cmd.secret).await?;
                return Ok(cmd.secret.clone());
            }
            Method::Login => self.require_identity()?,
        }
        let request = self
            .request(HttpMethod::POST, &cmd.endpoint, "/api/auth/login", None)?
            .json(&Login {
                username: &cmd.user,
                password: &cmd.secret,
                client_instance_id: &self.identity.session,
                client_version: VERSION,
            });
        let login = self.perform(request).await?;
        let result = self.exchange(&cmd.endpoint, &login).await;
        // Try to end the temporary account session on both success and failure.
        // Cancellation drops this future and never starts a new request.
        if let Some(refresh_token) = login.0["refreshToken"].as_str().filter(|s| valid_token(s))
            && let Ok(logout) =
                self.request(HttpMethod::POST, &cmd.endpoint, "/api/auth/logout", None)
        {
            let _ = self
                .perform(
                    logout
                        .timeout(FINAL_TIMEOUT)
                        .json(&Logout { refresh_token }),
                )
                .await;
        }
        result
    }

    async fn exchange(&self, origin: &str, login: &Reply) -> Result<Zeroizing<String>, Fault> {
        if !login.accepted() || login.0["user"]["id"].is_null() {
            return Err(Issue::Denied.into());
        }
        let access = login
            .0
            .get("accessToken")
            .filter(|v| !v.is_null())
            .unwrap_or(&login.0["token"]);
        let jwt = access
            .as_str()
            .filter(|v| valid_token(v))
            .ok_or(Issue::Denied)?;
        let request = self
            .request(HttpMethod::POST, origin, "/api/auth/device-key", Some(jwt))?
            .json(&Exchange {
                device_name: &self.identity.device,
                platform: match std::env::consts::OS {
                    "windows" => "Windows",
                    "linux" => "Linux",
                    "macos" => "macOS",
                    other => other,
                },
                device_fingerprint: &self.identity.fingerprint,
            });
        let reply = self.perform(request).await?;
        if !reply.accepted() || present(&reply.0["warning"]) {
            return Err(Issue::Denied.into());
        }
        let key = reply.0["deviceKey"]
            .as_str()
            .filter(|s| valid_key(s))
            .ok_or(Issue::Denied)?;
        Ok(Zeroizing::new(key.to_owned()))
    }

    /// Single-shot callers must stop using this credential on denial.
    /// The session uses submit() to distinguish an ambiguous takeover from
    /// an explicit HTTP refusal when recording delivery history.
    pub async fn send(
        &self,
        auth: &Auth,
        capture: &Collection,
        power: Power,
    ) -> Result<ImageResult, Fault> {
        match self.submit(auth, capture, power).await? {
            ReportReceipt::Confirmed(image) => Ok(image),
            ReportReceipt::Takeover => Err(Issue::Denied.into()),
        }
    }

    pub(crate) async fn submit(
        &self,
        auth: &Auth,
        capture: &Collection,
        power: Power,
    ) -> Result<ReportReceipt, Fault> {
        self.require_identity()?;
        if !valid_key(&auth.key) {
            return Err(Issue::Invalid.into());
        }
        let app = capture
            .app
            .as_ref()
            .filter(|_| capture.selection.title == Title::Shared);
        let data = serde_json::to_string(&Report {
            device_key: &auth.key,
            // server-import clears history when rebinding to a conflicting
            // fingerprint. The GET preflight is separate and never grants takeover.
            device_fingerprint: "",
            client_version: VERSION,
            app_version: VERSION,
            runtime_session_id: &self.identity.session,
            app_name: app.map_or("隐身模式", |fg| &fg.title),
            package_name: app.map_or("", |fg| &fg.name),
            status: if power.away { "away" } else { "online" },
            battery_level: power.battery.unwrap_or(0),
            is_charging: power.ac.unwrap_or(false),
            screen_status: "on",
        })
        .map_err(|_| Issue::Invalid)?;
        let mut form = multipart::Form::new().text("data", data);
        let attach = capture.selection.screen == Frame::Mosaic;
        if attach {
            // Protected has no public constructor or deserializer.
            let image = capture.png.as_ref().ok_or(Issue::Invalid)?;
            let part = multipart::Part::bytes(image.bytes().to_vec())
                .file_name("screenshot.png")
                .mime_str("image/png")
                .map_err(|_| Issue::Invalid)?;
            form = form.part("screenshot", part);
        }
        let request = self
            .request(
                HttpMethod::POST,
                &auth.endpoint,
                "/api/v2/status/report",
                Some(&auth.key),
            )?
            .multipart(form);
        let reply = self.perform(request).await?;
        if present(&reply.0["takeover"]["occurred"]) {
            return Ok(ReportReceipt::Takeover);
        }
        if !reply.accepted() {
            return Err(Issue::Unconfirmed.into());
        }
        let image = &reply.0["screenshot"];
        let result = if !attach {
            ImageResult::None
        } else if present(&image["error"]) || image["uploaded"] == false {
            ImageResult::Failed
        } else if image["uploaded"] == true {
            ImageResult::Stored
        } else {
            ImageResult::Unknown
        };
        Ok(ReportReceipt::Confirmed(result))
    }

    pub async fn exit(&self, auth: &Auth, source: ExitSource) -> Result<(), Fault> {
        if !valid_key(&auth.key) {
            return Err(Issue::Invalid.into());
        }
        let event_id = Uuid::new_v4().to_string();
        let request = self
            .request(
                HttpMethod::POST,
                &auth.endpoint,
                "/api/v2/status/lifecycle",
                Some(&auth.key),
            )?
            .timeout(FINAL_TIMEOUT)
            .json(&Lifecycle {
                event_id: &event_id,
                event_type: "client_exit",
                reason: "user_requested",
                source,
                runtime_session_id: &self.identity.session,
                occurred_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
                client_version: VERSION,
            });
        let reply = self.perform(request).await?;
        let id = &reply.0["eventId"];
        if !reply.accepted() || id != &event_id {
            return Err(Issue::Unconfirmed.into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
