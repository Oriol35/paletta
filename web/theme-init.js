// Applies the saved theme before first paint (kept external for the CSP).
try {
  const t = localStorage.getItem("paletta-theme");
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
} catch {}
