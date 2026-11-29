"""Import this BEFORE `server` in any test that binds server.PORT.

server.PORT defaults to 8765, the port a running SindriCAD sidecar uses, so a
test that serves on it collides with (or talks to) the user's live app. This
picks a free ephemeral port instead and exports it as SINDRI_SIDECAR_PORT.
An explicit SINDRI_SIDECAR_PORT in the environment still wins, and spawned
workers inherit the parent's choice through the environment.
"""
import os
import socket


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


os.environ.setdefault("SINDRI_SIDECAR_PORT", str(free_port()))
