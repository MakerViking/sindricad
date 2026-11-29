"""The mesh import's wall-clock budget, as one formula.

server.py reaps an import that runs past it (`server._mesh_import_budget`, the
measurements behind the constants are in the comment there), and builder.py
gives surface recognition a share of it (`builder._recog_deadline`,
recognition design S3), so the deadline the recogniser races against is the
one the supervisor enforces. Kept in its own module because server.py must
not import builder (that would load build123d into the server process) and
builder must not import server.

Pure: no imports, a function of the triangle count only.
"""

MESH_READ_DIV = 10_300.0     # ntri -> seconds, squared
MESH_BUDGET_HEADROOM = 5.5   # shape spread (2.6x) x slower machine (2x)
MESH_BUDGET_FLOOR = 90.0     # never shorter than the old flat deadline


def mesh_import_budget(ntri, cap):
    """Seconds an import of `ntri` triangles may take; `ntri` is clamped to
    [0, cap] (cap = MAX_IMPORT_TRIANGLES: a denser mesh is refused before it
    is read, so a declared count above it cannot buy a longer budget)."""
    n = min(max(int(ntri), 0), cap)
    return max(MESH_BUDGET_FLOOR, MESH_BUDGET_HEADROOM * (n / MESH_READ_DIV) ** 2)
