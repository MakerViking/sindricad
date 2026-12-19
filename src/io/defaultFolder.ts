// Default folder for files (Edit ▸ Settings): where every Open, Save, Import,
// Export and Insert dialog starts. Asked for by Doug Smith, who keeps all his
// models in one folder and was navigating to it on every dialog.
//
// An app preference, not part of any document, so it lives in localStorage
// like the other Settings rows. Not set = no start folder is passed, and the
// system dialog picks its own (usually the last folder used), as before.
//
// A document that already has a file keeps its own folder for Save As: the
// setting is where NEW work goes, not a pull away from where a file lives.

const KEY = "sindri.defaultFolder";

export function getDefaultFolder(): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const v = localStorage.getItem(KEY);
    return v && v.trim() ? v : null;
  } catch {
    return null;
  }
}

export function setDefaultFolder(folder: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (folder && folder.trim()) localStorage.setItem(KEY, folder);
    else localStorage.removeItem(KEY);
  } catch {
    // best-effort preference; worst case dialogs open where the system puts them
  }
}

/** `name` inside the default folder, for a save dialog's suggested path; just
 *  `name` when no folder is set. The separator follows the folder's own: a
 *  Windows path ("C:\Users\doug\CAD") gets "\", everything else "/". */
export function inDefaultFolder(name: string): string {
  const folder = getDefaultFolder();
  if (!folder) return name;
  const sep = folder.includes("\\") && !folder.includes("/") ? "\\" : "/";
  const trimmed = folder.replace(/[\\/]+$/, "");
  // "/" alone (or "C:\") trims to "" or "C:", and gets its separator back here
  return `${trimmed}${sep}${name}`;
}

/** Options to spread into an open dialog: the start folder, or nothing (the
 *  system's choice). An object, not `defaultPath: undefined`, because the
 *  dialog's options type does not take an explicit undefined. */
export function openInDefaultFolder(): { defaultPath?: string } {
  const folder = getDefaultFolder();
  return folder ? { defaultPath: folder } : {};
}
