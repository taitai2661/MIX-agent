//! SSRF regression tests for the network tool's redirect handling.
//!
//! `fetch_bytes` and `Tool::invoke` re-run the egress policy on every redirect
//! hop. The default policy denies private/link-local addresses, so a permitted
//! host must not be able to bounce a request at the cloud metadata service (or
//! at loopback) with a `302`.
//!
//! Everything here is local. The fixture server binds to loopback, and the
//! *tool-visible* URL is a public literal IP delivered to that server through
//! a loopback HTTP proxy. This matters: the default egress policy also denies
//! `127.0.0.1` as a *start* URL, so without the proxy there is no way to reach
//! a local fixture through `NetworkTool`'s public API (there is no
//! `allow_private` seam on `fetch_bytes` / `invoke`). No external network is
//! touched — the public address is never dialled, reqwest connects to the
//! proxy instead.

use std::ffi::OsString;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use mixd_tools::egress::EgressPolicy;
use mixd_tools::network::NetworkTool;
use mixd_tools::{Tool, ToolContext};

/// A public literal IP: the default egress policy allows it, so the tool
/// starts the request. The loopback proxy below delivers it to the fixture.
const PUBLIC_FIXTURE_HOST: &str = "93.184.216.34";
const METADATA_URL: &str = "http://169.254.169.254/latest/meta-data/";
const LOOPBACK_URL: &str = "http://127.0.0.1:9/private";
const OK_BODY: &str = "fixture-ok";

/// Minimal HTTP/1.1 fixture. Handles absolute-form request targets (HTTP proxy)
/// and origin-form alike, and counts requests so the tests can prove the 302
/// really was served before the guard rejected the next hop.
async fn spawn_fixture(hits: Arc<AtomicUsize>) -> (SocketAddr, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
        .await
        .expect("bind fixture");
    let addr = listener.local_addr().expect("fixture addr");
    let handle = tokio::spawn(async move {
        loop {
            let (mut socket, _) = match listener.accept().await {
                Ok(pair) => pair,
                Err(_) => break,
            };
            let hits = Arc::clone(&hits);
            tokio::spawn(async move {
                use tokio::io::{AsyncReadExt, AsyncWriteExt};

                let mut buf = [0u8; 8192];
                let n = match socket.read(&mut buf).await {
                    Ok(n) => n,
                    Err(_) => return,
                };
                let request = String::from_utf8_lossy(&buf[..n]);
                let target = request
                    .lines()
                    .next()
                    .and_then(|line| line.split_whitespace().nth(1))
                    .unwrap_or("/");
                let path = if target.starts_with("http://") || target.starts_with("https://") {
                    url::Url::parse(target)
                        .map(|u| u.path().to_string())
                        .unwrap_or_else(|_| target.to_string())
                } else {
                    target.split('?').next().unwrap_or(target).to_string()
                };
                hits.fetch_add(1, Ordering::SeqCst);

                let response = match path.as_str() {
                    "/to-metadata" => format!(
                        "HTTP/1.1 302 Found\r\n\
                         Location: {METADATA_URL}\r\n\
                         Content-Length: 0\r\n\
                         Connection: close\r\n\r\n"
                    ),
                    "/to-loopback" => format!(
                        "HTTP/1.1 302 Found\r\n\
                         Location: {LOOPBACK_URL}\r\n\
                         Content-Length: 0\r\n\
                         Connection: close\r\n\r\n"
                    ),
                    _ => format!(
                        "HTTP/1.1 200 OK\r\n\
                         Content-Type: text/plain\r\n\
                         Content-Length: {}\r\n\
                         Connection: close\r\n\r\n{}",
                        OK_BODY.len(),
                        OK_BODY
                    ),
                };
                let _ = socket.write_all(response.as_bytes()).await;
            });
        }
    });
    (addr, handle)
}

/// Point reqwest's system proxy at the loopback fixture for the duration of a
/// test, then restore the previous environment. `reqwest::ClientBuilder`
/// reads these variables at build time, and the tool builds a fresh client for
/// every hop, so no source seam is required.
struct ProxyEnv(Vec<(&'static str, Option<OsString>)>);

impl ProxyEnv {
    fn install(proxy: &str) -> Self {
        const KEYS: [&str; 5] = [
            "HTTP_PROXY",
            "http_proxy",
            "NO_PROXY",
            "no_proxy",
            // CGI mode deliberately ignores HTTP_PROXY; make sure a stray
            // REQUEST_METHOD in CI cannot disable the fixture proxy.
            "REQUEST_METHOD",
        ];
        let backup = KEYS
            .iter()
            .map(|key| (*key, std::env::var_os(key)))
            .collect::<Vec<_>>();
        for key in KEYS {
            if key.starts_with("NO_") || key.starts_with("no_") || key == "REQUEST_METHOD" {
                std::env::remove_var(key);
            } else {
                std::env::set_var(key, proxy);
            }
        }
        Self(backup)
    }
}

impl Drop for ProxyEnv {
    fn drop(&mut self) {
        for (key, previous) in &self.0 {
            match previous {
                Some(value) => std::env::set_var(key, value),
                None => std::env::remove_var(key),
            }
        }
    }
}

fn tool_context() -> ToolContext {
    ToolContext {
        run_id: uuid::Uuid::nil(),
        workspace_id: uuid::Uuid::nil(),
        root_path: None,
        additional_paths: Vec::new(),
        approval_token: None,
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn redirect_guard_blocks_ssrf_targets_but_allows_a_normal_fixture() {
    let hits = Arc::new(AtomicUsize::new(0));
    let (addr, server) = spawn_fixture(Arc::clone(&hits)).await;
    let _proxy_env = ProxyEnv::install(&format!("http://{addr}"));

    let tool = NetworkTool::new(EgressPolicy::default());
    let ctx = tool_context();
    let url = |path: &str| format!("http://{PUBLIC_FIXTURE_HOST}:{}/{path}", addr.port());

    // (a) A permitted host answers 302 with the cloud metadata endpoint.
    // The tool must reject the second hop *before* dialling 169.254.169.254.
    let before = hits.load(Ordering::SeqCst);
    // `FetchedBytes` has no Debug impl, so unpack the error by hand rather
    // than with `expect_err` (which requires the Ok type to be Debug).
    let err = match tool.fetch_bytes(&url("to-metadata"), 4096).await {
        Ok(_) => panic!("302 to cloud metadata must be rejected"),
        Err(err) => err,
    };
    assert!(
        err.to_string().contains("169.254.169.254"),
        "expected the metadata hop to be refused, got: {err}"
    );
    assert!(
        hits.load(Ordering::SeqCst) > before,
        "the fixture must have served the 302 before the guard rejected it"
    );
    let err = tool
        .invoke(
            ctx.clone(),
            serde_json::json!({ "url": url("to-metadata") }),
        )
        .await
        .expect_err("Tool::invoke must reject a metadata redirect too");
    assert!(
        err.to_string().contains("169.254.169.254"),
        "expected the metadata hop to be refused by invoke, got: {err}"
    );

    // (b) Same story for a loopback/private redirect under the default
    // (allow_private = false) egress policy.
    let before = hits.load(Ordering::SeqCst);
    let err = match tool.fetch_bytes(&url("to-loopback"), 4096).await {
        Ok(_) => panic!("302 to loopback must be rejected"),
        Err(err) => err,
    };
    assert!(
        err.to_string().contains("127.0.0.1") && err.to_string().contains("private"),
        "expected a private-IP rejection, got: {err}"
    );
    assert!(
        hits.load(Ordering::SeqCst) > before,
        "the fixture must have served the 302 before the guard rejected it"
    );
    let err = tool
        .invoke(
            ctx.clone(),
            serde_json::json!({ "url": url("to-loopback") }),
        )
        .await
        .expect_err("Tool::invoke must reject a loopback redirect too");
    assert!(
        err.to_string().contains("127.0.0.1"),
        "expected a private-IP rejection by invoke, got: {err}"
    );

    // (c) An ordinary allowed http fixture must still succeed. Without this
    // the tests above could pass because *every* request fails.
    let ok_url = url("ok");
    let fetched = tool
        .fetch_bytes(&ok_url, 4096)
        .await
        .expect("allowed localhost fixture must succeed");
    assert_eq!(fetched.bytes, OK_BODY.as_bytes());
    assert_eq!(fetched.content_type, "text/plain");
    assert_eq!(fetched.final_url, ok_url);
    assert!(!fetched.truncated);

    let result = tool
        .invoke(ctx, serde_json::json!({ "url": ok_url }))
        .await
        .expect("Tool::invoke must succeed for the fixture");
    assert!(result.ok, "unexpected tool failure: {:?}", result.error);
    assert_eq!(result.content["status"], 200);
    assert_eq!(result.content["body"], OK_BODY);
    assert_eq!(result.content["truncated"], false);

    server.abort();
}
