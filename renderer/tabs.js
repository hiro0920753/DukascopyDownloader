function openTab(name) {
  for (const button of document.querySelectorAll("[data-tab]")) {
    const active = button.dataset.tab === name;
    button.classList.toggle("active-tab", active);
    button.setAttribute("aria-selected", String(active));
    document.getElementById(button.dataset.tab + "-view").hidden = !active;
  }
}
document.querySelectorAll("[data-tab]").forEach(button => button.addEventListener("click", () => openTab(button.dataset.tab)));
