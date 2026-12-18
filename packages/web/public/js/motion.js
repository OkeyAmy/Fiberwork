// FiberPay micro-interactions: scroll reveal, split text, counters, ripples,
// image fallbacks, toasts, and page-transition fallback.

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const supportsCrossDocVT = CSS.supports?.('view-transition-name: none') && 'onpagereveal' in window;

/* ---- Scroll reveal ------------------------------------------------------ */
export function initReveal(root = document) {
  const els = root.querySelectorAll('[data-reveal]');
  if (reduceMotion || !('IntersectionObserver' in window)) {
    els.forEach((el) => el.classList.add('is-in'));
    return;
  }
  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-in');
          io.unobserve(entry.target);
        }
      }
    },
    { threshold: 0.14, rootMargin: '0px 0px -40px 0px' },
  );
  els.forEach((el) => io.observe(el));
}

/* ---- Split headline into words (keeps inline highlight spans) ---------------- */
export function splitWords(el) {
  if (!el || reduceMotion) return;
  let w = 0;
  const walk = (node) => {
    for (const child of [...node.childNodes]) {
      if (child.nodeType === Node.TEXT_NODE) {
        const frag = document.createDocumentFragment();
        for (const part of child.textContent.split(/(\s+)/)) {
          if (!part) continue;
          if (/^\s+$/.test(part)) {
            frag.append(document.createTextNode(part));
          } else {
            const span = document.createElement('span');
            span.className = 'split-word';
            span.style.setProperty('--w', String(w++));
            span.textContent = part;
            frag.append(span);
          }
        }
        child.replaceWith(frag);
      } else if (child.nodeType === Node.ELEMENT_NODE && child.tagName !== 'BR') {
        walk(child);
      }
    }
  };
  walk(el);
}

/* ---- Count-up numbers --------------------------------------------------- */
export function countUp(el, { to, from = 0, duration = 1400, decimals = 0, prefix = '', suffix = '' } = {}) {
  const target = to ?? Number(el.dataset.count);
  const dec = Number(el.dataset.decimals ?? decimals);
  const pre = el.dataset.prefix ?? prefix;
  const suf = el.dataset.suffix ?? suffix;
  const fmt = (v) => pre + v.toLocaleString('en-NG', { minimumFractionDigits: dec, maximumFractionDigits: dec }) + suf;
  if (reduceMotion) {
    el.textContent = fmt(target);
    return;
  }
  const start = performance.now();
  const tick = (now) => {
    const t = Math.min(1, (now - start) / duration);
    const eased = 1 - Math.pow(1 - t, 4);
    el.textContent = fmt(from + (target - from) * eased);
    if (t < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

export function initCounters(root = document) {
  const els = root.querySelectorAll('[data-count]');
  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          countUp(entry.target);
          io.unobserve(entry.target);
        }
      }
    },
    { threshold: 0.5 },
  );
  els.forEach((el) => io.observe(el));
}

/* ---- Button ripple ------------------------------------------------------ */
export function initRipples(root = document) {
  root.addEventListener('pointerdown', (e) => {
    const btn = e.target.closest('.btn');
    if (!btn || reduceMotion) return;
    const rect = btn.getBoundingClientRect();
    const size = Math.max(rect.width, rect.height) * 2;
    const ripple = document.createElement('span');
    ripple.className = 'ripple';
    ripple.style.width = ripple.style.height = `${size}px`;
    ripple.style.left = `${e.clientX - rect.left - size / 2}px`;
    ripple.style.top = `${e.clientY - rect.top - size / 2}px`;
    btn.append(ripple);
    ripple.addEventListener('animationend', () => ripple.remove());
  });
}

/* ---- Image fallback: hide broken <img> so the gradient placeholder shows - */
export function initMedia(root = document) {
  root.querySelectorAll('.media > img, .avatar-img').forEach((img) => {
    const mark = () => img.classList.add('is-missing');
    if (img.complete && img.naturalWidth === 0) mark();
    img.addEventListener('error', mark, { once: true });
  });
}

/* ---- Page transitions (fallback when cross-document VT unsupported) ---- */
export function initPageTransitions() {
  if (supportsCrossDocVT || reduceMotion) return;
  document.body.classList.add('is-entering');
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[href]');
    if (!a || a.target === '_blank' || e.metaKey || e.ctrlKey || e.shiftKey) return;
    const url = new URL(a.href, location.href);
    if (url.origin !== location.origin || url.pathname === location.pathname) return;
    e.preventDefault();
    navigate(url.href);
  });
}

export function navigate(href) {
  if (supportsCrossDocVT || reduceMotion) {
    location.href = href;
    return;
  }
  document.documentElement.classList.add('is-leaving');
  setTimeout(() => (location.href = href), 260);
}

/* ---- Toasts ------------------------------------------------------------- */
export function toast(message, { tone = 'info', timeout = 4200 } = {}) {
  let region = document.querySelector('.toast-region');
  if (!region) {
    region = document.createElement('div');
    region.className = 'toast-region';
    region.setAttribute('role', 'status');
    region.setAttribute('aria-live', 'polite');
    document.body.append(region);
  }
  const el = document.createElement('div');
  el.className = `toast${tone === 'error' ? ' toast-error' : ''}`;
  el.textContent = message;
  region.append(el);
  setTimeout(() => {
    el.classList.add('is-out');
    el.addEventListener('animationend', () => el.remove(), { once: true });
  }, timeout);
}

/* ---- Boot --------------------------------------------------------------- */
export function initMotion() {
  initMedia();
  initReveal();
  initCounters();
  initRipples();
  initPageTransitions();
  document.querySelectorAll('[data-split]').forEach(splitWords);
}
