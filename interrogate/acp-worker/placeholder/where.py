"""mitmproxy addon: for each request agy makes, print the host, method and path without its query, the status,
and where any known secret appears (header name, query parameter, form field, JSON body, or path). It never prints
a secret. Secrets come from the token files named in AGY_D_TOKEN_FILES (colon-separated, label=path), from token
endpoint answers seen during the run, and from AGY_D_CLIENT_SECRETS (comma-separated, public values from the binary).
"""
import json
import os
from urllib.parse import parse_qsl

secrets = {}  # value -> label


def add(value, label):
    if isinstance(value, str) and len(value) >= 16 and value not in secrets:
        secrets[value] = label


def load_files():
    for item in filter(None, os.environ.get("AGY_D_TOKEN_FILES", "").split(":")):
        label, path = item.split("=", 1)
        try:
            with open(path, encoding="utf-8") as fh:
                tok = json.load(fh).get("token", {})
        except (OSError, ValueError):
            continue
        add(tok.get("access_token"), f"access token of {label}")
        add(tok.get("refresh_token"), f"refresh token of {label}")


for i, s in enumerate(filter(None, os.environ.get("AGY_D_CLIENT_SECRETS", "").split(",")), 1):
    add(s, f"client secret #{i}")


def found_in(flow):
    req = flow.request
    places = []
    path_only, _, query = req.path.partition("?")
    body = req.get_content() or b""
    form = dict(parse_qsl(body.decode("latin1"))) if "form-urlencoded" in req.headers.get("content-type", "") else {}
    for value, label in secrets.items():
        for name, hv in req.headers.items(multi=True):
            if value in hv:
                scheme = hv.split(" ", 1)[0] if hv.startswith(("Bearer ", "Basic ")) else ""
                places.append(f"{label} in header {name}{' (' + scheme + ')' if scheme else ''}")
        if value in path_only:
            places.append(f"{label} in URL path")
        for k, v in parse_qsl(query):
            if value in v:
                places.append(f"{label} in query parameter {k}")
        if form:
            places += [f"{label} in form field {k}" for k, v in form.items() if value == v]
        elif value.encode() in body:
            places.append(f"{label} in request body")
    return places


def request(flow):
    load_files()


def response(flow):
    req = flow.request
    line = f"{req.method} {req.host}{req.path.partition('?')[0]} -> {flow.response.status_code}"
    places = found_in(flow)
    extra = []
    if "form-urlencoded" in req.headers.get("content-type", ""):
        extra.append("form fields: " + ", ".join(k for k, _ in parse_qsl((req.get_content() or b"").decode("latin1"))))
    if req.host == "oauth2.googleapis.com" and req.path.startswith("/token"):
        try:
            answer = json.loads(flow.response.get_content() or b"{}")
            extra.append("answer keys: " + ", ".join(sorted(answer)))
            extra.append(f"expires_in: {answer.get('expires_in')}")
            add(answer.get("access_token"), "access token from a refresh")
            add(answer.get("refresh_token"), "refresh token from a refresh")
        except ValueError:
            extra.append("answer is not JSON")
    resp_body = flow.response.get_content() or b""
    echoes = [label for value, label in secrets.items() if value.encode() in resp_body or any(value in v for v in flow.response.headers.values())]
    print(line, flush=True)
    for p in places + extra:
        print(f"    {p}", flush=True)
    if echoes and not (req.host == "oauth2.googleapis.com"):
        print(f"    response echoes: {', '.join(sorted(set(echoes)))}", flush=True)
