// importGeometry rebuilds the sidecar's reply from a WHITELIST of fields, so a
// field the sidecar sends but the list omits is dropped silently before
// files.ts builds the feature. `meshOnly` was dropped that way on first run:
// the scan imported, the toast was right, and the rebuild then refused the body
// because the feature no longer said it was a mesh.

import { describe, expect, it } from "vitest";
import { Geometry } from "./client";

function withReply(result: unknown): Geometry {
  const g = new Geometry();
  (g as unknown as { call: () => Promise<unknown> }).call = async () => ({ ok: true, result });
  return g;
}

describe("importGeometry reply", () => {
  it("keeps meshOnly and the triangle count of an imported scan", async () => {
    const g = withReply({
      geom: "abc", name: "dragon", solid: false, faces: 0, meshOnly: true, triangles: 1340732,
      reference: { why: "tooManyTriangles", triangles: 1340732, limit: 150000 },
    });
    const r = await g.importGeometry("/x/dragon.stl", "stl");
    expect(r.ok && r.meshOnly).toBe(true);
    expect(r.ok && r.triangles).toBe(1340732);
    expect(r.ok && r.reference?.triangles).toBe(1340732);
  });

  it("keeps keepCavities, which decides how the import splits into bodies", async () => {
    const r = await withReply({ geom: "abc", name: "hollow", solid: true, faces: 12, keepCavities: true })
      .importGeometry("/x/hollow.stl", "stl");
    expect(r.ok && r.keepCavities).toBe(true);
  });

  it("adds no meshOnly key to an ordinary import", async () => {
    const r = await withReply({ geom: "abc", name: "box", solid: true, faces: 6 }).importGeometry("/x/box.stl", "stl");
    expect(r.ok && "meshOnly" in r).toBe(false);
  });
});

// The import gate's fields (M2): `importCheck` and `fitOffMm` drive toasts in
// files.ts, and `noUnify` decides how the feature rebuilds. The whitelist
// above dropped every one of them until they were listed.
describe("importGeometry reply: the import gate's fields", () => {
  it("keeps importCheck, fitOffMm and noUnify", async () => {
    const r = await withReply({
      geom: "abc", name: "bored", solid: true, faces: 90, fitSkipped: "offMesh", fitOffMm: 0.0154, noUnify: true,
      importCheck: { rung: "R2", step: "plain", flipped: 0, recognise: true,
                     attempts: [{ rung: "R2", step: "fit", pass: false, item: "G4", code: "checkOffMesh" }] },
    }).importGeometry("/x/bored.stl", "stl");
    expect(r.ok && r.importCheck?.step).toBe("plain");
    expect(r.ok && r.importCheck?.attempts?.[0]?.code).toBe("checkOffMesh");
    expect(r.ok && r.fitOffMm).toBe(0.0154);
    expect(r.ok && r.noUnify).toBe(true);
  });

  it("keeps a failed check's item and code on the reference", async () => {
    const r = await withReply({
      geom: "abc", name: "hinge", solid: false, faces: 0, meshOnly: true, triangles: 900,
      reference: { why: "failedCheck", triangles: 900, item: "G8", code: "checkLostPart" },
      importCheck: { rung: "R4", step: "reference" },
    }).importGeometry("/x/hinge.stl", "stl");
    expect(r.ok && r.reference?.code).toBe("checkLostPart");
    expect(r.ok && r.importCheck?.rung).toBe("R4");
  });

  it("adds no noUnify key when the sidecar does not send it", async () => {
    const r = await withReply({ geom: "abc", name: "box", solid: true, faces: 6 }).importGeometry("/x/box.stl", "stl");
    expect(r.ok && "noUnify" in r).toBe(false);
    expect(r.ok && "importCheck" in r).toBe(false);
  });
});
