/** The importer version this build's sidecar stamps on every import
 *  (`sidecar/import_source.py` IMPORTER_VERSION; `test_import_source.py`
 *  asserts the two agree). An import feature recording an older version, or
 *  none, was made by an older importer: the document OFFERS "Update import
 *  from source" for it (src/io/importUpdate.ts) and never re-runs it silently. */
export const IMPORTER_VERSION = 2;
