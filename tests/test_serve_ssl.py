"""The local/e2e server must enforce exactly the CSP that Caddy ships in production."""
import http.client
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

import serve_ssl


def test_parse_csp_matches_the_production_caddyfile():
    csp = serve_ssl.parse_csp()
    assert csp.startswith("default-src 'self';")
    assert "script-src 'self';" in csp
    assert "object-src 'none'" in csp


def test_csp_allows_every_host_that_serves_place_photos():
    # commons.wikimedia.org redirects thumbnails to thumb.wikimedia.org.
    img_src = next(d for d in serve_ssl.parse_csp().split(";") if d.strip().startswith("img-src")).split()
    for host in ("commons", "upload", "thumb"):
        assert f"https://{host}.wikimedia.org" in img_src


def test_parse_csp_fails_loudly_when_the_header_is_missing(tmp_path):
    caddyfile = tmp_path / "Caddyfile"
    caddyfile.write_text(":80 {\n  respond 200\n}\n", encoding="utf-8")
    with pytest.raises(ValueError):
        serve_ssl.parse_csp(caddyfile)


@pytest.fixture
def server(monkeypatch):
    monkeypatch.setattr(serve_ssl.Handler, "csp", serve_ssl.parse_csp())
    monkeypatch.setattr(serve_ssl.Handler, "api_url", None)
    monkeypatch.setattr(serve_ssl.Handler, "quiet", True)
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), serve_ssl.Handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    yield httpd.server_address[1]
    httpd.shutdown()
    httpd.server_close()


def _get(port, path):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    conn.request("GET", path)
    resp = conn.getresponse()
    body = resp.read()
    conn.close()
    return resp, body


def test_pages_carry_the_csp_header(server):
    resp, _ = _get(server, "/index.html")
    assert resp.status == 200
    assert resp.getheader("Content-Security-Policy") == serve_ssl.parse_csp()


def test_healthz_mirrors_caddy(server):
    resp, _ = _get(server, "/healthz")
    assert resp.status == 200


def test_analytics_script_is_an_empty_stub(server):
    resp, body = _get(server, "/stats/script.js?v=1")
    assert resp.status == 200
    assert body == b""


def test_api_without_a_backend_is_a_clear_503(server):
    resp, body = _get(server, "/api/v1/reverse?cc=sa")
    assert resp.status == 503
    assert b"No API backend configured" in body


@pytest.mark.parametrize("path", ["/key.pem", "/KEY.PEM", "/key%2Epem", "/key.pem.", "/key.pem::$DATA", "/tls.key", "/.env", "/.git/config"])
def test_private_files_are_not_served(server, monkeypatch, tmp_path, path):
    for name in ("key.pem", "tls.key", ".env"):
        (tmp_path / name).write_text("SECRET", encoding="utf-8")
    (tmp_path / ".git").mkdir()
    (tmp_path / ".git" / "config").write_text("SECRET", encoding="utf-8")
    monkeypatch.setattr(serve_ssl, "ROOT", tmp_path.resolve())
    resp, body = _get(server, path)
    assert resp.status == 404
    assert b"SECRET" not in body


def test_other_origins_cannot_read_responses(server):
    resp, _ = _get(server, "/index.html")
    assert resp.getheader("Access-Control-Allow-Origin") is None


def test_api_proxy_forwards_the_authorization_header(server, monkeypatch):
    seen = []

    class Upstream(BaseHTTPRequestHandler):
        def do_GET(self):
            seen.append(self.headers.get("Authorization"))
            self.send_response(200)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def log_message(self, *args):
            pass

    upstream = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    threading.Thread(target=upstream.serve_forever, daemon=True).start()
    monkeypatch.setattr(serve_ssl.Handler, "api_url", f"http://127.0.0.1:{upstream.server_address[1]}")
    try:
        conn = http.client.HTTPConnection("127.0.0.1", server, timeout=10)
        conn.request("GET", "/api/v1/me", headers={"Authorization": "Bearer dummy"})
        assert conn.getresponse().status == 200
        conn.close()
    finally:
        upstream.shutdown()
        upstream.server_close()
    assert seen == ["Bearer dummy"]
