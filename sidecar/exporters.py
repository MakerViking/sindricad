"""STEP / STL / 3MF export.

STEP and STL are build123d free functions. 3MF is NOT — it needs the Mesher
class (which also writes STL). Keep STL as a fallback if 3MF ever fails.
"""

import font_guard

font_guard.ensure()  # MUST precede build123d — see font_guard.py

import os
import re
import tempfile
import uuid

from build123d import export_step, export_stl, Mesher

import untrusted

# Characters a STEP string holds as they are. Everything else needs an escape,
# and so does a backslash: a name holding a literal "\X2\" would otherwise be
# read back as one. Astral characters take the 8-digit form.
_STEP_ESCAPED = re.compile(r"[\U00010000-\U0010ffff]+|[^\x20-\x5b\x5d-\x7e\U00010000-\U0010ffff]+")


def _step_string(text):
    """`text` as it stands between the quotes of a STEP file (ISO 10303-21)."""
    def esc(m):
        run = m.group()
        if ord(run[0]) > 0xFFFF:
            return f"\\X4\\{run.encode('utf-32-be').hex().upper()}\\X0\\"
        return f"\\X2\\{run.encode('utf-16-be').hex().upper()}\\X0\\"

    return _STEP_ESCAPED.sub(esc, text).replace("'", "''")


def _export_step(part, path):
    """export_step, with names that survive.

    Two things between a label and the file damage it. build123d hands OCCT the
    label's UTF-8 bytes as Latin-1, so "Gehäuse" was written as "GehÃ¤use". And
    OCCT wraps lines at 72 columns in the middle of a string, which cuts a long
    escape (or a multi-byte character, or a doubled quote) in two, so handing it
    the right text is not enough either.

    So a label either of them could damage goes through as a short ASCII token,
    which neither touches, and the token is swapped for the finished STEP string
    while the file is copied into place. A file with plain names takes the
    direct route, unchanged."""
    from anytree import PreOrderIter

    mark = f"~{uuid.uuid4().hex[:12]}-"
    strings, originals = {}, []
    for node in PreOrderIter(part):
        label = untrusted.clean(node.label)
        if label == node.label and not _STEP_ESCAPED.search(label) and "'" not in label:
            continue
        token = f"{mark}{len(strings)}~"
        strings[token.encode()] = _step_string(label).encode("ascii")
        originals.append((node, node.label))
        node.label = token if label else ""
    if not strings:
        export_step(part, path)
        return
    fd, tmp = tempfile.mkstemp(prefix=".sindri-", suffix=".step", dir=os.path.dirname(path) or ".")
    os.close(fd)
    try:
        try:
            export_step(part, tmp)
        finally:
            for node, label in originals:
                node.label = label
        token_re = re.compile(re.escape(mark).encode() + rb"\d+~")
        needle = mark.encode()
        with open(tmp, "rb") as src, open(path, "wb") as dst:
            for line in src:
                if needle in line:
                    line = token_re.sub(lambda m: strings[m.group()], line)
                dst.write(line)
    finally:
        os.unlink(tmp)


def export(part, fmt, path):
    """Write `part` to `path` in the given format. Returns the path."""
    if part is None:
        raise ValueError("nothing to export — the part is empty")

    fmt = fmt.lower()
    if fmt == "step":
        _export_step(part, path)
    elif fmt == "stl":
        export_stl(part, path)
    elif fmt == "3mf":
        m = Mesher()
        m.add_shape(part)
        m.write(path)
    else:
        # Coded, like import_geometry's twin refusal: an unknown format string
        # is purely about the REQUEST, and a caller has to be able to tell it
        # from a real export failure without matching prose. _malformed cannot
        # catch it — the format is a legal str, just not one of ours.
        from errors import GeomError, BAD_REQUEST

        raise GeomError(f"unknown export format: {fmt}", BAD_REQUEST)
    return path
