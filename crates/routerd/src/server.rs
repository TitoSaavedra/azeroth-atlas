//! `tiny_http` server adapter, 64 KiB body cap, and `routerd health` probe client.
//!
//! All `tiny_http`-specific code lives here so [`crate::handlers::dispatch`] stays transport-agnostic.

use std::io::Read;
use std::sync::Arc;
use std::time::{Duration, Instant};

use router::api::{ErrorCode, HealthStatus, RouterHealthV1};
use router::{PlanError, Router};
use tiny_http::{Header, Request, Response, Server};
use ureq::Agent;

use crate::handlers::{HttpRequest, HttpResponse, RoutePlanner, dispatch, error_response};
use crate::settings::Settings;
use crate::telemetry::{elapsed_ms, request_span};
use crate::watch::WatcherHandle;

/// Maximum accepted HTTP request body size in bytes (64 KiB).
pub const MAX_BODY_BYTES: usize = 64 * 1024;

/// Timeout in seconds for the `routerd health` HTTP probe.
const HEALTH_PROBE_TIMEOUT_SECS: u64 = 2;

/// Error returned when an incoming HTTP body exceeds [`MAX_BODY_BYTES`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("request body exceeds 64 KiB")]
pub struct BodyTooLarge;

/// Reads a request body up to [`MAX_BODY_BYTES`], rejecting larger payloads without buffering them.
///
/// When `content_length` is present and greater than [`MAX_BODY_BYTES`], returns `Err(BodyTooLarge)` immediately
/// without reading from `reader`. Otherwise reads at most `MAX_BODY_BYTES + 1` bytes and returns `Err(BodyTooLarge)`
/// as soon as byte 65,537 is read.
///
/// # Arguments
///
/// * `reader` - Body reader stream.
/// * `content_length` - Declared `Content-Length` in bytes, if known.
///
/// # Errors
///
/// Returns [`BodyTooLarge`] when the declared or read body length exceeds 64 KiB.
pub fn read_body(
    reader: &mut dyn Read,
    content_length: Option<usize>,
) -> Result<Vec<u8>, BodyTooLarge> {
    if content_length.is_some_and(|len| len > MAX_BODY_BYTES) {
        return Err(BodyTooLarge);
    }

    let capacity = content_length.unwrap_or(0).min(MAX_BODY_BYTES);
    let mut buf = Vec::with_capacity(capacity);
    let limit = u64::try_from(MAX_BODY_BYTES + 1).unwrap_or(u64::MAX);
    let _ = reader.take(limit).read_to_end(&mut buf);
    if buf.len() > MAX_BODY_BYTES {
        return Err(BodyTooLarge);
    }
    Ok(buf)
}

/// Starts the `tiny_http` listener and runs `settings.http_workers` worker threads until the server unblocks.
///
/// # Arguments
///
/// * `settings` - Validated boot settings supplying bind address, port, and worker count.
/// * `router` - Shared [`Router`] facade.
/// * `watcher` - Handle used to signal navmesh rebuilds after caught panics.
///
/// # Errors
///
/// Returns an error message if binding the socket or spawning a worker thread fails.
pub fn serve(
    settings: &Settings,
    router: &Arc<Router>,
    watcher: &WatcherHandle,
) -> Result<(), String> {
    let server = Server::http((settings.bind, settings.port))
        .map_err(|err| format!("failed to bind {}:{}: {err}", settings.bind, settings.port))?;
    let server = Arc::new(server);

    let mut workers = Vec::with_capacity(usize::try_from(settings.http_workers).unwrap_or(1));
    for idx in 0..settings.http_workers {
        let srv = Arc::clone(&server);
        let planner = Arc::clone(router);
        let handle = watcher.clone();
        let thread = std::thread::Builder::new()
            .name(format!("routerd-http-{idx}"))
            .spawn(move || {
                while let Ok(request) = srv.recv() {
                    handle_tiny_request(planner.as_ref(), &handle, request);
                }
            })
            .map_err(|err| format!("failed to spawn http worker {idx}: {err}"))?;
        workers.push(thread);
    }

    for worker in workers {
        let _ = worker.join();
    }
    Ok(())
}

/// Converts one `tiny_http::Request` into [`HttpRequest`], enforces the 64 KiB cap, dispatches it, and writes back
/// the JSON response.
fn handle_tiny_request(planner: &dyn RoutePlanner, watcher: &WatcherHandle, mut request: Request) {
    let method = request.method().as_str().to_owned();
    let path = request.url().to_owned();
    let headers: Vec<(String, String)> = request
        .headers()
        .iter()
        .map(|h| (h.field.as_str().to_string(), h.value.as_str().to_owned()))
        .collect();
    let content_length = request.body_length();

    let response = match read_body(request.as_reader(), content_length) {
        Ok(body) => dispatch(
            planner,
            watcher,
            HttpRequest {
                method,
                path,
                headers,
                body,
            },
        ),
        Err(BodyTooLarge) => handle_payload_too_large(&method, &path, &headers),
    };

    let mut tiny_resp = Response::from_data(response.body).with_status_code(response.status);
    if let Ok(content_type) = Header::from_bytes("Content-Type", "application/json; charset=utf-8")
    {
        tiny_resp = tiny_resp.with_header(content_type);
    }
    let _ = request.respond(tiny_resp);
}

/// Builds the 413 `payload_too_large` response inside a request span and logs start/end events.
fn handle_payload_too_large(
    method: &str,
    path: &str,
    headers: &[(String, String)],
) -> HttpResponse {
    let (span, had_valid_traceparent) = request_span(headers);
    let _entered = span.enter();
    let started = Instant::now();
    tracing::info!(event = "request.start", method, path);
    if !had_valid_traceparent {
        tracing::warn!(event = "request.traceparent_missing");
    }
    let response = error_response(&PlanError::new(
        ErrorCode::PayloadTooLarge,
        None,
        Vec::new(),
    ));
    tracing::info!(
        event = "request.end",
        method,
        path,
        status_code = response.status,
        duration_ms = elapsed_ms(started),
    );
    response
}

/// Evaluates the parsed `GET /health` response according to contract C6.
///
/// Returns `0` when `status` is `200` or `503` and `body` parses as a [`RouterHealthV1`] whose `status` is not
/// [`HealthStatus::Starting`]; returns `1` otherwise.
///
/// # Arguments
///
/// * `status` - HTTP status code returned by `/health`.
/// * `body` - Raw response body bytes.
#[must_use]
pub fn evaluate_health_response(status: u16, body: &[u8]) -> u8 {
    if status != 200 && status != 503 {
        return 1;
    }
    let Ok(health) = serde_json::from_slice::<RouterHealthV1>(body) else {
        return 1;
    };
    if health.status == HealthStatus::Starting {
        return 1;
    }
    0
}

/// Probes `http://127.0.0.1:{port}/health` with a 2-second timeout and returns exit code `0` or `1`.
///
/// # Arguments
///
/// * `port` - Localhost TCP port to probe.
#[must_use]
pub fn probe_health(port: u16) -> u8 {
    let url = format!("http://127.0.0.1:{port}/health");
    let agent: Agent = Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(HEALTH_PROBE_TIMEOUT_SECS)))
        .http_status_as_error(false)
        .build()
        .into();

    let Ok(response) = agent.get(&url).call() else {
        return 1;
    };
    let status = response.status().as_u16();
    let Ok(body) = response.into_body().read_to_vec() else {
        return 1;
    };
    evaluate_health_response(status, &body)
}

#[cfg(test)]
mod tests {
    use std::io::{self, Cursor, Read};
    use std::net::Ipv4Addr;
    use std::sync::Arc;
    use std::thread;

    use router::api::{
        ErrorBodyV1, ErrorCode, HealthStatus, RouteDataHealth, RouteDataStatus, RouterHealthV1,
    };
    use router::{Router, RouterConfig};
    use tiny_http::{Header, Response, Server};
    use ureq::Agent;

    use super::{
        BodyTooLarge, MAX_BODY_BYTES, evaluate_health_response, handle_tiny_request, probe_health,
        read_body,
    };
    use crate::loader::FsLoader;
    use crate::testkit::{TempDir, TestClock};
    use crate::watch::Watcher;

    /// Reader wrapper that counts every byte pulled from the inner stream.
    struct CountingReader<R> {
        inner: R,
        bytes_read: usize,
    }

    impl<R> CountingReader<R> {
        fn new(inner: R) -> Self {
            Self {
                inner,
                bytes_read: 0,
            }
        }
    }

    impl<R: Read> Read for CountingReader<R> {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let n = self.inner.read(buf)?;
            self.bytes_read = self.bytes_read.saturating_add(n);
            Ok(n)
        }
    }

    fn sample_health_json(status: HealthStatus) -> Vec<u8> {
        let body = RouterHealthV1 {
            version: 1,
            status,
            route_data: RouteDataHealth {
                status: RouteDataStatus::Missing,
                generation: None,
                build: None,
            },
            maps: Vec::new(),
            tile_budget_bytes: 384 * 1024 * 1024,
            elevators_stale: 0,
            elevators_unbaked: 0,
            terminals_unusable: 0,
        };
        serde_json::to_vec(&body).expect("serialize health")
    }

    #[test]
    fn read_body_rejects_declared_length_over_cap_without_reading() {
        let payload = vec![b'a'; MAX_BODY_BYTES + 100];
        let mut reader = CountingReader::new(Cursor::new(payload));

        let result = read_body(&mut reader, Some(MAX_BODY_BYTES + 1));
        assert_eq!(result, Err(BodyTooLarge));
        assert_eq!(
            reader.bytes_read, 0,
            "must refuse oversized Content-Length without reading"
        );
    }

    #[test]
    fn read_body_accepts_exact_64_kib_limit() {
        let payload = vec![b'x'; MAX_BODY_BYTES];
        let mut with_len = Cursor::new(payload.clone());
        let ok_with_len = read_body(&mut with_len, Some(MAX_BODY_BYTES)).expect("64 KiB allowed");
        assert_eq!(ok_with_len.len(), MAX_BODY_BYTES);

        let mut without_len = Cursor::new(payload);
        let ok_without_len = read_body(&mut without_len, None).expect("64 KiB without length");
        assert_eq!(ok_without_len.len(), MAX_BODY_BYTES);
    }

    #[test]
    fn read_body_without_length_stops_at_65537_bytes() {
        let payload = vec![b'z'; MAX_BODY_BYTES + 10_000];
        let mut reader = CountingReader::new(Cursor::new(payload));

        let result = read_body(&mut reader, None);
        assert_eq!(result, Err(BodyTooLarge));
        assert_eq!(
            reader.bytes_read,
            MAX_BODY_BYTES + 1,
            "must stop reading at byte 65,537"
        );
    }

    #[test]
    fn evaluate_health_response_covers_all_exit_rules() {
        let ok_body = sample_health_json(HealthStatus::Ok);
        let degraded_body = sample_health_json(HealthStatus::Degraded);
        let starting_body = sample_health_json(HealthStatus::Starting);

        assert_eq!(evaluate_health_response(200, &ok_body), 0);
        assert_eq!(evaluate_health_response(503, &degraded_body), 0);
        assert_eq!(evaluate_health_response(200, &starting_body), 1);
        assert_eq!(evaluate_health_response(503, &starting_body), 1);
        assert_eq!(evaluate_health_response(200, b"not-json"), 1);
        assert_eq!(evaluate_health_response(500, &ok_body), 1);
    }

    #[test]
    fn probe_health_reads_503_degraded_body_over_loopback() {
        let mut bound = None;
        for port in 19900_u16..=19999 {
            if let Ok(srv) = Server::http((Ipv4Addr::LOCALHOST, port)) {
                bound = Some((port, Arc::new(srv)));
                break;
            }
        }
        let (port, server) = bound.expect("free port in 19900..=19999");
        let server_thread = Arc::clone(&server);
        let degraded_bytes = sample_health_json(HealthStatus::Degraded);

        let handle = thread::spawn(move || {
            if let Ok(req) = server_thread.recv() {
                let mut resp = Response::from_data(degraded_bytes).with_status_code(503);
                if let Ok(hdr) = Header::from_bytes("Content-Type", "application/json") {
                    resp = resp.with_header(hdr);
                }
                let _ = req.respond(resp);
            }
        });

        let exit_code = probe_health(port);
        server.unblock();
        let _ = handle.join();

        assert_eq!(
            exit_code, 0,
            "ureq must read 503 degraded body without treating 503 as transport error"
        );
    }

    #[test]
    fn probe_health_returns_1_when_nothing_is_listening() {
        let mut closed_port = None;
        for port in (19900_u16..=19999).rev() {
            if let Ok(listener) = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, port)) {
                drop(listener);
                closed_port = Some(port);
                break;
            }
        }
        let port = closed_port.expect("free port in 19900..=19999");
        assert_eq!(probe_health(port), 1);
    }

    #[test]
    fn handle_tiny_request_returns_413_json_for_oversized_body() {
        let nav = TempDir::new("server-413-nav");
        let route = TempDir::new("server-413-route");
        let loader = Arc::new(FsLoader::new(nav.path().to_path_buf(), 1));
        let clock = Arc::new(TestClock::new());
        let budget = 384 * 1024 * 1024;
        let router = Arc::new(Router::new(
            RouterConfig {
                tile_budget_bytes: budget,
            },
            loader,
            clock,
        ));
        let watcher = Watcher::new(
            Arc::clone(&router),
            nav.path().to_path_buf(),
            route.path().to_path_buf(),
            2,
            budget,
        );
        let watcher_handle = watcher.handle();

        let mut bound = None;
        for port in 19900_u16..=19999 {
            if let Ok(srv) = Server::http((Ipv4Addr::LOCALHOST, port)) {
                bound = Some((port, Arc::new(srv)));
                break;
            }
        }
        let (port, server) = bound.expect("free port in 19900..=19999");
        let server_thread = Arc::clone(&server);

        let handle = thread::spawn(move || {
            if let Ok(req) = server_thread.recv() {
                handle_tiny_request(router.as_ref(), &watcher_handle, req);
            }
        });

        let agent: Agent = Agent::config_builder()
            .http_status_as_error(false)
            .build()
            .into();
        let oversized = vec![b'a'; MAX_BODY_BYTES + 1];
        let resp = agent
            .post(format!("http://127.0.0.1:{port}/v1/route"))
            .send(&oversized)
            .expect("413 http response");

        server.unblock();
        let _ = handle.join();

        assert_eq!(resp.status().as_u16(), ErrorCode::PayloadTooLarge.status());
        let content_type = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok());
        assert_eq!(content_type, Some("application/json; charset=utf-8"));

        let body = resp.into_body().read_to_vec().expect("413 body bytes");
        let err: ErrorBodyV1 = serde_json::from_slice(&body).expect("valid ErrorBodyV1 json");
        assert_eq!(err.version, 1);
        assert_eq!(err.request_id, None);
        assert_eq!(err.error, ErrorCode::PayloadTooLarge.as_str());
        assert_eq!(err.message, ErrorCode::PayloadTooLarge.message());
        assert!(err.details.is_empty());
    }
}
