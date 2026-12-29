import { execFile } from "node:child_process";

/** Enumeration is only called by explicit source operations, never `/health`. */
export const VOLUME_ENUM_TIMEOUT_MS = 4_000;

/** Parses PowerShell's one-root-per-line response and rejects anything else. */
export function parseWindowsVolumeRoots(output: string): string[] {
  const roots = new Map<string, string>();
  for (const raw of output.split(/\r?\n/)) {
    const value = raw.trim().replace(/\//g, "\\");
    // Drive-root syntax is checked directly: `path.isAbsolute` follows the
    // host platform, so on CI (Linux) it rejected every Windows drive root.
    if (!/^[A-Za-z]:\\$/.test(value)) continue;
    const root = `${value[0].toUpperCase()}:\\`;
    roots.set(root.toLowerCase(), root);
  }
  return [...roots.values()];
}

/**
 * Lists mounted fixed and removable Windows volumes without walking their
 * contents. Only the source resolver probes the registered relative path for a
 * marker. The subprocess is bounded and any failure degrades to no candidates.
 */
export async function enumerateVolumeRoots(): Promise<string[]> {
  if (process.platform !== "win32") return [];
  const script =
    "[System.IO.DriveInfo]::GetDrives() | " +
    "Where-Object { $_.DriveType -eq [System.IO.DriveType]::Fixed -or $_.DriveType -eq [System.IO.DriveType]::Removable } | " +
    "ForEach-Object { $_.RootDirectory.FullName }";

  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: VOLUME_ENUM_TIMEOUT_MS, windowsHide: true, maxBuffer: 32 * 1024 },
      (error, stdout) => resolve(error ? [] : parseWindowsVolumeRoots(stdout)),
    );
  });
}
