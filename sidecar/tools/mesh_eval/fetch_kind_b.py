"""Fetch the kind-B (real mesh) corpus listed in the kind_b manifest next to this file.

python -I tools/mesh_eval/fetch_kind_b.py [--out ~/.cache/sindri-mesh-corpus/v1/kindB] [--manifest PATH]

Downloads are untrusted data: bytes are only parsed (numpy), never executed. Each file's sha256 is verified; a
mismatch is refused and nothing is written for that case. Stdlib + numpy only.
"""
import hashlib, io, json, os, re, sys, urllib.request, zipfile
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_OUT = os.path.expanduser("~/.cache/sindri-mesh-corpus/v1/kindB")
MANIFEST = os.path.join(HERE, "kind_b_" + "manifest.json")


def read_stl(data: bytes):
    """Return (n,3,3) float64 triangles from binary or ASCII STL bytes."""
    if len(data) >= 84:
        n = int.from_bytes(data[80:84], "little")
        if 84 + 50 * n == len(data):
            rec = np.dtype([("n", "<f4", 3), ("v", "<f4", (3, 3)), ("a", "<u2")])
            return np.frombuffer(data, rec, count=n, offset=84)["v"].astype(np.float64)
    toks = data.decode("ascii", "replace").split()
    vs = [toks[i + 1:i + 4] for i, t in enumerate(toks) if t == "vertex"]
    return np.array(vs, dtype=np.float64).reshape(-1, 3, 3)


def read_3mf(data: bytes):
    z = zipfile.ZipFile(io.BytesIO(data))
    tris = []
    for name in z.namelist():
        if not name.endswith(".model"):
            continue
        s = z.read(name).decode("utf-8", "replace")
        for m in re.finditer(r"<mesh>(.*?)</mesh>", s, re.S):
            body = m.group(1)
            v = np.array(re.findall(r'<vertex x="([^"]+)" y="([^"]+)" z="([^"]+)"', body), dtype=np.float64)
            t = np.array(re.findall(r'<triangle v1="(\d+)" v2="(\d+)" v3="(\d+)"', body), dtype=np.int64)
            if len(t):
                tris.append(v[t])
    return np.concatenate(tris) if tris else np.zeros((0, 3, 3))


def mesh_stats(tris):
    """ntri, bbox_diag, closed / edge-manifold on welded vertices (1e-6), connected components."""
    n = len(tris)
    pts = tris.reshape(-1, 3)
    uniq, inv = np.unique(np.round(pts, 6), axis=0, return_inverse=True)
    f = inv.reshape(-1, 3)
    e = np.concatenate([f[:, [0, 1]], f[:, [1, 2]], f[:, [2, 0]]])
    e = e[e[:, 0] != e[:, 1]]
    ek = np.sort(e, axis=1)
    key = ek[:, 0].astype(np.int64) * len(uniq) + ek[:, 1]
    _, cnt = np.unique(key, return_counts=True)
    parent = np.arange(len(uniq))

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x
    for a, b in np.unique(ek, axis=0):
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[ra] = rb
    comps = len({find(x) for x in np.unique(f)})
    return {"ntri": int(n), "bbox_diag": float(np.linalg.norm(pts.max(0) - pts.min(0))),
            "closed": bool((cnt == 2).all()), "edge_manifold": bool((cnt <= 2).all()),
            "boundary_edges": int((cnt == 1).sum()), "nonmanifold_edges": int((cnt > 2).sum()),
            "components": int(comps)}


def main(argv):
    out, man = DEFAULT_OUT, MANIFEST
    a = list(argv)
    while a:
        k = a.pop(0)
        if k == "--out":
            out = os.path.expanduser(a.pop(0))
        elif k == "--manifest":
            man = a.pop(0)
    items = json.load(open(man))
    bad = 0
    for it in items:
        d = os.path.join(out, it["id"])
        fn = os.path.join(d, "mesh." + it["format"])
        if os.path.exists(fn) and hashlib.sha256(open(fn, "rb").read()).hexdigest() == it["sha256"]:
            continue
        try:
            req = urllib.request.Request(it["url"], headers={"User-Agent": "sindricad-mesh-eval/1"})
            data = urllib.request.urlopen(req, timeout=120).read()
        except Exception as ex:
            print("FAIL", it["id"], ex)
            bad += 1
            continue
        if hashlib.sha256(data).hexdigest() != it["sha256"]:
            print("SHA MISMATCH", it["id"])
            bad += 1
            continue
        os.makedirs(d, exist_ok=True)
        open(fn, "wb").write(data)
        tris = read_stl(data) if it["format"] == "stl" else read_3mf(data)
        st = mesh_stats(tris)
        case = {"id": it["id"], "kind": "B", "category": it.get("category", "real"), "format": it["format"],
                "seed": None, "preset": None, "ntri": st["ntri"], "bbox_diag": st["bbox_diag"],
                "source": it["url"], "licence": it["licence"], "author": it["author"], "title": it["title"],
                "stratum": it["stratum"], "sha256": it["sha256"], "stats": st}
        json.dump(case, open(os.path.join(d, "case.json"), "w"), indent=1)
    print("done", len(items), "bad", bad)
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
