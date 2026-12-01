/* experience.js */
/* Subtle reveal animations without scroll hijacking. Scrolling stays 100%
   native on desktop and touch devices, and tab controls respond immediately. */
(() => {
  if (!window.gsap || !window.ScrollTrigger) return;
  gsap.registerPlugin(ScrollTrigger);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let context;

  function setup() {
    context?.revert();
    document.querySelector('.workflow')?.classList.remove('is-pinned');
    if (reduced.matches) {
      ScrollTrigger.refresh();
      return;
    }
    context = gsap.context(() => {
      gsap.from('.diagram-caption > div', {
        opacity: .35, y: 8, duration: .6, stagger: .12,
        scrollTrigger: { trigger: '.diagram-caption', start: 'top 90%', once: true }
      });
    });
    requestAnimationFrame(() => ScrollTrigger.refresh());
  }

  reduced.addEventListener('change', setup);
  if (document.readyState === 'complete') setup();
  else window.addEventListener('load', setup, { once: true });
  window.addEventListener('pagehide', () => { context?.revert(); });
  window.addEventListener('pageshow', event => { if (event.persisted) setup(); });
})();

