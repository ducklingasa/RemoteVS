import { execFile } from "node:child_process";

export interface NetProfile {
  name: string;
  category: string;
}

/** Windows network profiles; empty on other platforms or on failure. */
export function getNetworkProfiles(): Promise<NetProfile[]> {
  if (process.platform !== "win32") return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        'Get-NetConnectionProfile | ForEach-Object { "$($_.Name)|$($_.NetworkCategory)" }',
      ],
      { timeout: 8000, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve([]);
        resolve(
          stdout
            .split(/\r?\n/)
            .filter((l) => l.includes("|"))
            .map((l) => {
              const i = l.lastIndexOf("|");
              return { name: l.slice(0, i), category: l.slice(i + 1).trim() };
            }),
        );
      },
    );
  });
}
