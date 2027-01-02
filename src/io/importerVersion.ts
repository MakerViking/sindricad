/** The importer version this build's sidecar stamps on every import
 *  (`sidecar/import_source.py` IMPORTER_VERSION; `test_import_source.py`
 *  asserts the two agree). An import feature recording an older version, or
 *  none, was made by an older importer: the document OFFERS "Update import
 *  from source" for it (src/io/importUpdate.ts) and never re-runs it silently. */
export const IMPORTER_VERSION = 3;

/** The importer version that last changed what a file of each mesh format
 *  imports as (the history beside IMPORTER_VERSION in import_source.py). The
 *  offer reads THIS, not IMPORTER_VERSION: version 3 changed where a 3MF's
 *  parts land and nothing about an STL, OBJ or GLB, so offering the update on
 *  every document with any mesh import would be a notice that mostly ends in
 *  "nothing changed" and teaches pressing Update without reading.
 *
 *  A bump of IMPORTER_VERSION must name the formats it changed here
 *  (importReplace.test.ts holds the two together). */
export const IMPORTER_CHANGED_AT: Readonly<Record<string, number>> = { stl: 2, obj: 2, glb: 2, "3mf": 3 };
