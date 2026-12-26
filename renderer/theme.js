const themeSelect = document.getElementById("theme-select");
const themeModes = ["system", "light", "dark"];
let savedTheme;
try { savedTheme = localStorage.getItem("dukascopy-theme"); } catch {}
themeSelect.value = themeModes.includes(savedTheme) ? savedTheme : "system";

function applyTheme(save = true) {
  const theme = themeSelect.value;
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem("dukascopy-theme", theme); } catch {}
  if (save) window.electronAPI.setTheme?.(theme).catch(() => {});
}

let themeChanged = false;
themeSelect.addEventListener("change", () => {
  themeChanged = true;
  applyTheme();
});
applyTheme(false);
window.electronAPI.getTheme?.().then(theme => {
  if (!themeChanged && themeModes.includes(theme)) {
    themeSelect.value = theme;
    applyTheme(false);
  }
}).catch(() => {});
