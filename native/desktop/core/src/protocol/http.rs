//! Only this layer touches HTTP status codes, response bytes and transport errors.
use std::time::{Duration, SystemTime};

use reqwest::{Client, Method, RequestBuilder, Response, StatusCode, header};
use serde_json::Value;
use zeroize::Zeroizing;

use super::{Protocol, Reply, valid_token};
use crate::{
    model::{Fault, Issue},
    validate::service_endpoint,
};

pub(super) const MAX_REPLY: usize = 96 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);

pub(super) fn client() -> Result<Client, Issue> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .referer(false)
        .no_proxy()
        .timeout(REQUEST_TIMEOUT)
        .pool_max_idle_per_host(1)
        .build()
        .map_err(|_| Issue::Unavailable)
}

pub(super) fn retry_after(value: &str, now: SystemTime) -> Option<u64> {
    let seconds = if !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()) {
        // A digit-only value can still overflow u64. Cap rather than ignoring it.
        value.parse().unwrap_or(u64::MAX)
    } else {
        let delay = httpdate::parse_http_date(value)
            .ok()?
            .duration_since(now)
            .ok()?;
        delay.as_secs() + u64::from(delay.subsec_nanos() != 0)
    };
    (seconds > 0).then_some(seconds.min(86_400))
}

async fn bounded_json(mut response: Response) -> Result<Reply, Issue> {
    let mut types = response.headers().get_all(header::CONTENT_TYPE).iter();
    let json = types
        .next()
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .is_some_and(|v| v.eq_ignore_ascii_case("application/json"));
    if !json
        || types.next().is_some()
        || response
            .content_length()
            .is_some_and(|n| n > MAX_REPLY as u64)
    {
        return Err(Issue::Unconfirmed);
    }
    let mut bytes = Zeroizing::new(Vec::new());
    while let Some(part) = response.chunk().await.map_err(|error| {
        if error.is_timeout() {
            Issue::Timeout
        } else {
            Issue::Unconfirmed
        }
    })? {
        if part.len() > MAX_REPLY - bytes.len() {
            return Err(Issue::Unconfirmed);
        }
        bytes.extend_from_slice(&part);
    }
    let value = serde_json::from_slice::<Value>(&bytes).map_err(|_| Issue::Unconfirmed)?;
    if !value.is_object() {
        return Err(Issue::Unconfirmed);
    }
    Ok(Reply(value))
}

impl Protocol {
    pub(super) fn request(
        &self,
        method: Method,
        origin: &str,
        path: &'static str,
        bearer: Option<&str>,
    ) -> Result<RequestBuilder, Issue> {
        let url = service_endpoint(origin, self.isolated)? + path;
        let request = self
            .client
            .request(method, url)
            .header(header::ACCEPT, "application/json")
            .header(header::CACHE_CONTROL, "no-store");
        match bearer {
            Some(token) if valid_token(token) => Ok(request.bearer_auth(token)),
            Some(_) => Err(Issue::Invalid),
            None => Ok(request),
        }
    }

    pub(super) async fn perform(&self, request: RequestBuilder) -> Result<Reply, Fault> {
        let request = request.build().map_err(|_| Issue::Invalid)?;
        let url = request.url().clone();
        let response = self.client.execute(request).await.map_err(|error| {
            if error.is_timeout() {
                Issue::Timeout
            } else {
                Issue::Offline
            }
        })?;
        let status = response.status();
        if response.url() != &url || status.is_redirection() {
            return Err(Issue::Unconfirmed.into());
        }
        if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) {
            return Err(Issue::Denied.into());
        }
        if status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
            let retry_seconds = response
                .headers()
                .get(header::RETRY_AFTER)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| retry_after(v, SystemTime::now()));
            let issue = if status == StatusCode::TOO_MANY_REQUESTS {
                Issue::Limited
            } else {
                Issue::Offline
            };
            return Err(Fault {
                issue,
                retry_seconds,
            });
        }
        let reply = bounded_json(response).await?;
        if status == StatusCode::NOT_FOUND && reply.0["code"] == "DEVICE_CREDENTIAL_INVALID" {
            return Err(Issue::Denied.into());
        }
        if !status.is_success() {
            return Err(Issue::Unconfirmed.into());
        }
        Ok(reply)
    }
}
