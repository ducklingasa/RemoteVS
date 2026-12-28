// Runs before first paint so an explicit theme choice does not flash the wrong colours.
// Keep the storage key and bar colours in sync with src/theme.ts.
(function () {
  try {
    var pref = localStorage.getItem("my-copilot-remote.theme");
    if (pref === "light" || pref === "dark") document.documentElement.setAttribute("data-theme", pref);
    var dark = pref === "dark" || (pref !== "light" && window.matchMedia("(prefers-color-scheme: dark)").matches);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", dark ? "#0f172a" : "#f8fafc");
  } catch (e) {
    // Blocked storage: fall back to the CSS defaults.
  }
})();
