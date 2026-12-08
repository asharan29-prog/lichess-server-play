#!/usr/bin/env python3
"""Rewrite the Content-Security-Policy <meta> in index.html and callback.html.

Inline <script> blocks are allowed only by their SHA-256 hash, so ANY edit to a
script means this must be run again:   python3 tools/csp.py
"""
import base64, hashlib, re, pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
META = re.compile(r'(<meta http-equiv="Content-Security-Policy" content=")[^"]*(">)')

POLICIES = {
    "index.html": [
        "default-src 'none'",
        "script-src 'self' https://cdn.jsdelivr.net {hashes}",
        "worker-src 'self' blob:",
        "connect-src https://lichess.org",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net",
        "font-src https://fonts.gstatic.com",
        "img-src 'self' data:",
        "base-uri 'none'",
        "form-action 'none'",
        "object-src 'none'",
    ],
    "callback.html": [
        "default-src 'none'",
        "script-src {hashes}",
        "style-src 'unsafe-inline'",
        "base-uri 'none'",
        "form-action 'none'",
    ],
}

for name, parts in POLICIES.items():
    path = ROOT / name
    html = path.read_text()
    scripts = re.findall(r"<script(?: type=\"module\")?>(.*?)</script>", html, re.S)
    hashes = " ".join(
        "'sha256-%s'" % base64.b64encode(hashlib.sha256(s.encode()).digest()).decode()
        for s in scripts
    )
    policy = "; ".join(parts).format(hashes=hashes)
    if not META.search(html):
        raise SystemExit(f"{name}: no CSP meta tag found")
    path.write_text(META.sub(lambda m: m.group(1) + policy + m.group(2), html, count=1))
    print(f"{name}: {len(scripts)} inline scripts hashed")
