// Shared right-hand drawer ("sheet"): one open at a time, backdrop, Esc, focus restore.

let current = null;
let lastFocus = null;
let wired = false;

function wire() {
  if (wired) return;
  wired = true;
  document.addEventListener('click', (e) => {
    if (!current) return;
    if (e.target.closest('[data-close-sheet]') || e.target.id === 'sheet-backdrop') closeSheet();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && current) closeSheet();
  });
}

export function openSheet(id, { focus } = {}) {
  wire();
  if (current && current.id !== id) closeSheet({ restore: false });
  const sheet = document.getElementById(id);
  if (!sheet) return null;
  if (!current) lastFocus = document.activeElement;
  current = sheet;
  sheet.inert = false;
  sheet.setAttribute('aria-hidden', 'false');
  sheet.classList.add('is-open');
  document.body.classList.add('sheet-open');
  if (focus) setTimeout(() => sheet.querySelector(focus)?.focus(), 320);
  return sheet;
}

export function closeSheet({ restore = true } = {}) {
  if (!current) return;
  current.classList.remove('is-open');
  current.setAttribute('aria-hidden', 'true');
  current.inert = true;
  current = null;
  document.body.classList.remove('sheet-open');
  if (restore) lastFocus?.focus?.();
}

export function isSheetOpen(id) {
  return current?.id === id;
}

/* ---- Segmented controls (shared by every sheet) ----------------------- */
export function placeThumb(group) {
  const active = group.querySelector('button[aria-pressed="true"]');
  const thumb = group.querySelector('.segmented-thumb');
  if (!active || !thumb || !active.offsetWidth) return;
  thumb.style.width = `${active.offsetWidth}px`;
  thumb.style.transform = `translateX(${active.offsetLeft - 4}px)`;
}

export function segValue(root, name) {
  return root.querySelector(`[data-segmented="${name}"] button[aria-pressed="true"]`)?.dataset.value;
}

export function setSeg(root, name, value) {
  const group = root.querySelector(`[data-segmented="${name}"]`);
  if (!group) return;
  group.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.value === value)));
  placeThumb(group);
  group.dispatchEvent(new CustomEvent('change', { detail: value }));
}

export function initSegmented(root) {
  root.querySelectorAll('[data-segmented]').forEach((group) => {
    group.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (b && !b.disabled) setSeg(root, group.dataset.segmented, b.dataset.value);
    });
  });
}

export function placeAllThumbs(root) {
  requestAnimationFrame(() => root.querySelectorAll('[data-segmented]').forEach(placeThumb));
}

/* ---- Field validation -------------------------------------------------- */
export function markInvalid(field, errorEl, on) {
  field.classList.remove('is-invalid');
  if (on) {
    void field.offsetWidth; // restart the shake
    field.classList.add('is-invalid');
  }
  if (errorEl) errorEl.hidden = !on;
  return on;
}
