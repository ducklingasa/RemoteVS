/** Maps a phone button label to VS Code's command for the pending tool confirmation. */
export function confirmCommand(button: string): string {
  return /skip|cancel|reject|deny|decline/i.test(button)
    ? "workbench.action.chat.skipTool"
    : "workbench.action.chat.acceptTool";
}
