"""Scorer-owned fixtures: tessellate a shape like an exporter and write a case directory.

Independent of the corpus generator (gen_kind_a.py) on purpose, so the scorer's own tests do not
depend on another agent's code. Raw OCP + numpy only.
"""
from __future__ import annotations

import json
import os
import struct

import numpy as np

from OCP.BRep import BRep_Tool
from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.BRepTools import BRepTools
from OCP.TopAbs import TopAbs_FACE, TopAbs_REVERSED
from OCP.TopExp import TopExp_Explorer
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS


def score_tessellate(shape, linear, angular=0.5, relative=False):
    """Triangles (n,3,3) of a fresh tessellation of a COPY of shape (outward winding)."""
    sh = shape.wrapped if hasattr(shape, "wrapped") else shape
    cp = BRepBuilderAPI_Copy(sh, True, False).Shape()
    BRepMesh_IncrementalMesh(cp, linear, relative, angular, True)
    out = []
    ex = TopExp_Explorer(cp, TopAbs_FACE)
    while ex.More():
        f = TopoDS.Face_s(ex.Current())
        loc = TopLoc_Location()
        T = BRep_Tool.Triangulation_s(f, loc)
        if T is not None:
            tr = loc.Transformation()
            P = np.array([[q.X(), q.Y(), q.Z()] for q in
                          (T.Node(i).Transformed(tr) for i in range(1, T.NbNodes() + 1))])
            idx = np.array([T.Triangle(i).Get() for i in range(1, T.NbTriangles() + 1)]) - 1
            if f.Orientation() == TopAbs_REVERSED:
                idx = idx[:, [0, 2, 1]]
            out.append(P[idx])
        ex.Next()
    return np.concatenate(out) if out else np.zeros((0, 3, 3))


def score_write_stl(tris, path):
    tris = np.asarray(tris, dtype=np.float32)
    n = np.cross(tris[:, 1] - tris[:, 0], tris[:, 2] - tris[:, 0])
    ln = np.linalg.norm(n, axis=1)
    n = n / np.where(ln > 0, ln, 1)[:, None]
    rec = np.zeros(len(tris), dtype=np.dtype([("n", "<f4", 3), ("v", "<f4", (3, 3)), ("a", "<u2")]))
    rec["n"] = n
    rec["v"] = tris
    with open(path, "wb") as fh:
        fh.write(b"score fixture".ljust(80, b" "))
        fh.write(struct.pack("<I", len(tris)))
        fh.write(rec.tobytes())


def score_make_case(shape, case_dir, linear, angular=0.5, relative=False, case_id=None, seed=0,
                    tris=None, write_truth=True):
    """Write mesh.stl (float32), case.json and truth.brep for shape."""
    os.makedirs(case_dir, exist_ok=True)
    sh = shape.wrapped if hasattr(shape, "wrapped") else shape
    if tris is None:
        tris = score_tessellate(sh, linear, angular, relative)
    score_write_stl(tris, os.path.join(case_dir, "mesh.stl"))
    if write_truth:
        BRepTools.Write_s(sh, os.path.join(case_dir, "truth.brep"))
    t32 = np.asarray(tris, dtype=np.float32).reshape(-1, 3)
    D = float(np.linalg.norm(t32.max(0).astype(float) - t32.min(0).astype(float)))
    case = {"id": case_id or os.path.basename(case_dir), "kind": "A", "category": "fixture",
            "format": "stl", "seed": seed,
            "preset": {"name": "fixture", "linear": linear, "angular": angular, "relative": relative},
            "ntri": int(len(tris)), "bbox_diag": D, "source": "generated", "licence": "CC0"}
    json.dump(case, open(os.path.join(case_dir, "case.json"), "w"))
    return case
