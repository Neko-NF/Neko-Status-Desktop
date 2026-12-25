//! Never follow a catalog redirect. Installer redirects must lead directly
//! to a GitHub release asset. Neither the CDN token nor its URL leaves here.
use std::io::Write;

use reqwest::{
    Client,
    header::{self, HeaderMap, HeaderName},
};
use serde_json::Value;

use super::{Issue, Live, Product, VERSION, catalog::Artifact, require};

pub(super) const RELEASES: &str =
    "https://api.github.com/repos/Neko-NF/Neko-Status-Desktop/releases?per_page=30";
const MAX_CATALOG: u64 = 2 * 1024 * 1024;

pub(super) trait Body {
    async fn chunk(&mut self) -> Result<Option<impl AsRef<[u8]>>, Issue>;
}

pub(super) struct Response<B> {
    pub url: String,
    pub status: u16,
    pub headers: HeaderMap,
    pub body: B,
}

pub(super) trait Feed {
    type Body: Body;
    async fn get(&self, url: &str, installer: bool) -> Result<Response<Self::Body>, Issue>;
}

pub(super) fn client() -> Result<Client, Issue> {
    Client::builder()
        .user_agent(format!("Neko-Status-Desktop/{VERSION}"))
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .referer(false)
        .no_proxy()
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
        .build()
        .map_err(|_| Issue::Unavailable)
}

fn network(error: reqwest::Error) -> Issue {
    if error.is_timeout() {
        Issue::Timeout
    } else {
        Issue::Offline
    }
}

impl Body for reqwest::Response {
    async fn chunk(&mut self) -> Result<Option<impl AsRef<[u8]>>, Issue> {
        self.chunk().await.map_err(network)
    }
}

impl Feed for Live {
    type Body = reqwest::Response;
    async fn get(&self, url: &str, installer: bool) -> Result<Response<Self::Body>, Issue> {
        let accept = if installer {
            "application/octet-stream"
        } else {
            "application/vnd.github+json"
        };
        let body = self
            .client
            .get(url)
            .header(header::ACCEPT, accept)
            .header(header::ACCEPT_ENCODING, "identity")
            .header(header::CACHE_CONTROL, "no-store")
            .send()
            .await
            .map_err(network)?;
        Ok(Response {
            url: body.url().as_str().into(),
            status: body.status().as_u16(),
            headers: body.headers().clone(),
            body,
        })
    }
}

fn allowed_cdn(url: &str) -> bool {
    if url.len() > 8192
        || !url
            .bytes()
            .all(|b| b.is_ascii_graphic() && !matches!(b, b'#' | b'\\'))
    {
        return false;
    }
    let path = url.split_once('?').map_or(url, |(path, _)| path);
    let Some(rest) = path
        .strip_prefix("https://release-assets.githubusercontent.com/")
        .or_else(|| path.strip_prefix("https://objects.githubusercontent.com/"))
    else {
        return false;
    };
    let mut parts = rest.split('/');
    let Some(bucket) = parts
        .next()
        .and_then(|s| s.strip_prefix("github-production-release-asset"))
    else {
        return false;
    };
    if !bucket.is_empty()
        && !bucket.strip_prefix('-').is_some_and(|suffix| {
            !suffix.is_empty()
                && suffix
                    .bytes()
                    .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        })
    {
        return false;
    }
    parts
        .next()
        .is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
        && parts.next().is_some_and(|key| {
            !key.is_empty()
                && key
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
        && parts.next().is_none()
}

fn single(headers: &HeaderMap, name: HeaderName) -> Result<Option<&str>, Issue> {
    let mut values = headers.get_all(name).iter();
    let first = values
        .next()
        .map(|h| h.to_str().map_err(|_| Issue::Integrity))
        .transpose()?;
    require(values.next().is_none())?;
    Ok(first)
}

async fn receive(
    feed: &impl Feed,
    mut url: String,
    size: Option<u64>,
    out: &mut impl Write,
) -> Result<(), Issue> {
    let mut redirected = false;
    let mut response = loop {
        let response = feed.get(&url, size.is_some()).await?;
        require(response.url == url)?;
        match response.status {
            200 => break response,
            301 | 302 | 303 | 307 | 308 if size.is_some() && !redirected => {
                let target =
                    single(&response.headers, header::LOCATION)?.ok_or(Issue::Integrity)?;
                require(allowed_cdn(target))?;
                url = target.to_owned();
                redirected = true;
            }
            403 | 429 => return Err(Issue::Limited),
            500..=599 => return Err(Issue::Offline),
            _ => return Err(Issue::Integrity),
        }
    };
    let limit = size.unwrap_or(MAX_CATALOG);
    let length = single(&response.headers, header::CONTENT_LENGTH)?
        .map(|s| s.parse::<u64>().map_err(|_| Issue::Integrity))
        .transpose()?;
    if let Some(length) = length {
        require(
            !response.headers.contains_key(header::TRANSFER_ENCODING)
                && length > 0
                && length <= limit
                && size.is_none_or(|n| n == length),
        )?;
    }
    if size.is_none() {
        let mime = single(&response.headers, header::CONTENT_TYPE)?
            .and_then(|s| s.split(';').next())
            .ok_or(Issue::Integrity)?;
        require(
            mime.eq_ignore_ascii_case("application/json")
                || mime.eq_ignore_ascii_case("application/vnd.github+json"),
        )?;
    }
    let mut received = 0u64;
    let mut yielded = 0u64;
    while let Some(bytes) = response.body.chunk().await? {
        let chunk = bytes.as_ref();
        require(chunk.len() as u64 <= limit - received)?;
        out.write_all(chunk).map_err(|_| Issue::Storage)?;
        received += chunk.len() as u64;
        if received - yielded >= 512 * 1024 {
            tokio::task::yield_now().await;
            yielded = received;
        }
    }
    require(
        received > 0 && length.is_none_or(|n| n == received) && size.is_none_or(|n| n == received),
    )
}

pub(super) async fn catalog(feed: &impl Feed) -> Result<Value, Issue> {
    let mut bytes = Vec::new();
    receive(feed, RELEASES.into(), None, &mut bytes).await?;
    serde_json::from_slice(&bytes).map_err(|_| Issue::Integrity)
}

pub(super) async fn installer(
    feed: &impl Feed,
    product: Product,
    asset: &Artifact,
    out: &mut impl Write,
) -> Result<(), Issue> {
    receive(feed, product.url(&asset.version), Some(asset.size), out).await
}
