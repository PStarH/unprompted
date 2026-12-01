/* story.js */
/* Restrained, tactile spider interaction using the original repaired artwork:
   - Calm Hero suspension bob + subtle pointer tilt
   - Smooth, damped glide along a delicate curved silk tether to clicked elements
     (connectors, funnel stages, workflow tabs, activation signals, approve/reset)
     with a quiet status pill—no cartoon flips or exaggerated squash-and-stretch
   - Scrolling glides smoothly back onto the outer margin rail; respects prefers-reduced-motion */
(() => {
  const $ = selector => document.querySelector(selector);
  const $$ = selector => [...document.querySelectorAll(selector)];
  const spider = $('#spider');
  const spiderImg = $('#spider > img');
  const badge = $('.carried-task');
  const badgeText = $('.carried-task span');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const motionButton = $('#motion-toggle');
  const svgNS = 'http://www.w3.org/2000/svg';
  const mix = (a, b, t) => a + (b - a) * t;
  const clamp = (t, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, t));
  let context, tween, resizeTimer, tickerFn, perchTimer, actionTl, pokeIndex = 0, paused = false;

  const pointer = { tx: 0, ty: 0, x: 0, y: 0 };
  const anim = { x: 0, y: 0, flipX: 1, extraRot: 0, extraY: 0, scaleBoost: 1 };
  const perch = { active: false, tx: 0, ty: 0, blend: 0, startScroll: 0, targetEl: null };

  function isZh() { return window.unpromptedLanguage?.language === 'zh'; }

  function clearTargetHighlight() {
    if (perch.targetEl) {
      perch.targetEl.classList.remove('is-spider-target');
      perch.targetEl = null;
    }
  }

  function showBadge(label) {
    if (!badge || !badgeText || !label || !window.gsap) return;
    badgeText.textContent = label;
    gsap.killTweensOf(badge);
    gsap.fromTo(badge, { opacity: 0, y: 5 }, { opacity: 1, y: 0, duration: 0.24, ease: 'power2.out' });
  }

  function hideBadge() {
    if (!badge || !window.gsap) return;
    gsap.to(badge, { opacity: 0, y: 4, duration: 0.24, ease: 'power2.in' });
  }

  function sendSpiderTo(targetEl, label, opts = {}) {
    if (reduced.matches || !targetEl || !window.gsap) return;
    clearTargetHighlight();
    perch.targetEl = targetEl;
    targetEl.classList.add('is-spider-target');

    const r = targetEl.getBoundingClientRect();
    const px = opts.align === 'left' ? r.left + 32 : opts.align === 'center' ? r.left + r.width / 2 : r.right - 34;
    const py = r.top + scrollY + (opts.offsetY ?? -18);
    const goingLeft = px < anim.x - 12;

    perch.active = true;
    perch.tx = px;
    perch.ty = py;
    perch.startScroll = scrollY;

    // Smooth damped glide (restrained, Linear/Factory feel — no cartoon bounce)
    actionTl?.kill();
    actionTl = gsap.timeline();
    actionTl
      .to(perch, { blend: 1, duration: 0.48, ease: 'power3.out' }, 0)
      .to(anim, { flipX: goingLeft ? -1 : 1, extraRot: goingLeft ? -8 : 8, scaleBoost: 1.04, duration: 0.22, ease: 'power2.out' }, 0)
      .to(anim, { extraRot: 0, scaleBoost: 1, duration: 0.34, ease: 'power2.out' }, 0.22);

    showBadge(label);
    clearTimeout(perchTimer);
    perchTimer = setTimeout(() => {
      perch.active = false;
      clearTargetHighlight();
      hideBadge();
      gsap.to(perch, { blend: 0, duration: 0.55, ease: 'power2.inOut' });
      gsap.to(anim, { flipX: 1, duration: 0.28, ease: 'power2.out' });
    }, 3600);
  }

  // Gentle click on the spider itself
  spider?.addEventListener('click', event => {
    event.stopPropagation();
    if (reduced.matches || !window.gsap) return;
    const quips = isZh()
      ? ['安静候命中', '不用写 Prompt', '你没点头绝不外发', '每一步有据可查']
      : ['Watching quietly', 'Zero prompts needed', 'Never sends without ok', 'Full local logs'];
    actionTl?.kill();
    actionTl = gsap.timeline()
      .to(anim, { extraY: -8, extraRot: pokeIndex % 2 ? 6 : -6, scaleBoost: 1.05, duration: 0.18, ease: 'power2.out' })
      .to(anim, { extraY: 0, extraRot: 0, scaleBoost: 1, duration: 0.36, ease: 'power2.out' });
    showBadge(quips[pokeIndex++ % quips.length]);
    clearTimeout(perchTimer);
    perchTimer = setTimeout(hideBadge, 2200);
  });

  const heroWorld = $('.hero-world');
  heroWorld?.addEventListener('pointermove', event => {
    const r = heroWorld.getBoundingClientRect();
    if (!r.width || !r.height) return;
    pointer.tx = clamp((event.clientX - r.left) / r.width * 2 - 1, -1, 1);
    pointer.ty = clamp((event.clientY - r.top) / r.height * 2 - 1, -1, 1);
  }, { passive: true });
  heroWorld?.addEventListener('pointerleave', () => { pointer.tx = 0; pointer.ty = 0; }, { passive: true });

  // Hero floating notes: hover highlights strand, click glides spider calmly over
  [['.note-mail', 1, '已捕捉新请求', 'Spotted inbound thread'], ['.note-doc', 2, '已凑齐上下文', 'Pulled linked docs']].forEach(([sel, strandIdx, zhLabel, enLabel]) => {
    const el = $(sel);
    if (!el) return;
    el.addEventListener('click', () => {
      $$('.hero-threads path')[strandIdx]?.classList.add('is-lit');
      sendSpiderTo(el, isZh() ? zhLabel : enLabel, { align: 'center', offsetY: -22 });
    });
    el.addEventListener('pointerenter', () => {
      $$('.hero-threads path')[strandIdx]?.classList.add('is-lit');
      if (!reduced.matches && window.gsap) gsap.to(anim, { extraRot: strandIdx === 1 ? -5 : 5, duration: 0.25, ease: 'power2.out' });
    }, { passive: true });
    el.addEventListener('pointerleave', () => {
      $$('.hero-threads path')[strandIdx]?.classList.remove('is-lit');
      if (!reduced.matches && window.gsap) gsap.to(anim, { extraRot: 0, duration: 0.28, ease: 'power2.out' });
    }, { passive: true });
  });

  // Main content interactive choreography
  document.addEventListener('click', event => {
    const conn = event.target.closest('[data-connector]');
    if (conn) {
      const idx = $$('[data-connector]').indexOf(conn);
      const name = conn.querySelector('span')?.textContent || '';
      sendSpiderTo(conn, isZh() ? `只读盯着 ${name}` : `Watching ${name}`, { align: 'center', offsetY: -22 });
      const strands = $$('.cross-threads path');
      strands.forEach(p => p.classList.remove('is-pulsed'));
      if (strands[idx]) {
        strands[idx].classList.add('is-pulsed');
        setTimeout(() => strands[idx]?.classList.remove('is-pulsed'), 800);
      }
      return;
    }
    const gate = event.target.closest('[data-funnel-stage]');
    if (gate) {
      const title = gate.querySelector('.funnel-stage-title')?.textContent || '';
      sendSpiderTo(gate, title, { align: 'center', offsetY: -20 });
      return;
    }
    const step = event.target.closest('[data-step]');
    if (step) {
      const panel = $('#workflow-panel');
      const label = step.querySelector('strong')?.textContent || '';
      sendSpiderTo(panel || step, label, { align: 'right', offsetY: -10 });
      return;
    }
    const approve = event.target.closest('[data-preview-action="approve"]');
    if (approve) {
      sendSpiderTo(approve, isZh() ? '已放行 · 回读核验通过' : 'Approved · verified', { align: 'center', offsetY: -30 });
      return;
    }
    const reset = event.target.closest('[data-preview-action="reset"]');
    if (reset) {
      sendSpiderTo(reset, isZh() ? '已恢复原草稿' : 'Draft reset', { align: 'center', offsetY: -30 });
      return;
    }
    const sig = event.target.closest('[data-signal]');
    if (sig) {
      const surfaced = sig.classList.contains('is-surfaced');
      sendSpiderTo(sig, surfaced ? (isZh() ? '仅此项推给你拍板' : 'Surfaced for your call') : (isZh() ? '已静音 · 0 模型唤醒' : 'Muted · 0 model wake'), { align: 'right', offsetY: -16 });
      return;
    }
    const scen = event.target.closest('[data-scenario]');
    if (scen) {
      const label = scen.querySelector('span')?.textContent || '';
      sendSpiderTo(scen, label, { align: 'center', offsetY: -20 });
    }
  });

  function rect(selector) {
    const el = typeof selector === 'string' ? $(selector) : selector;
    if (!el) return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top + scrollY, bottom: r.bottom + scrollY, width: r.width, height: r.height, x: r.left + r.width / 2, y: r.top + scrollY + r.height / 2 };
  }
  function node(tag, attributes) {
    const el = document.createElementNS(svgNS, tag);
    for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, value);
    return el;
  }
  function drawHero() {
    const world = rect('.hero-world');
    const hub = rect('.hero-anchor');
    const mail = rect('.note-mail');
    const doc = rect('.note-doc');
    const local = p => `${(p.x - world.left).toFixed(1)},${(p.y - world.top).toFixed(1)}`;
    const points = [
      { x: hub.x, y: world.top + 1 },
      ...(mail.width ? [{ x: mail.right, y: mail.y }] : []),
      ...(doc.width ? [{ x: doc.left, y: doc.y }] : []),
      { x: world.right - 1, y: hub.y }
    ];
    $('.hero-threads')?.replaceChildren(...points.flatMap(p => [
      node('path', { d: `M${local(p)} L${local(hub)}` }),
      node('circle', { cx: p.x - world.left, cy: p.y - world.top, r: 2.5 })
    ]));
  }
  function drawConnections(railX) {
    const field = rect('.connector-field');
    const hub = { x: railX - field.left, y: 31 };
    const cards = $$('.connector').map(el => rect(el));
    const paths = cards.map(card => {
      const x = card.x - field.left, y = card.top - field.top;
      return `M${hub.x},${hub.y} Q${x},${hub.y + 8} ${x},${y}`;
    });
    const mesh = [.44, .73].map(t => cards.map((card, i) => {
      const endX = card.x - field.left, endY = card.top - field.top;
      const x = (1 - t) ** 2 * hub.x + (2 * (1 - t) * t + t * t) * endX;
      const y = (1 - t) ** 2 * hub.y + 2 * (1 - t) * t * (hub.y + 8) + t * t * endY;
      return `${i ? 'L' : 'M'}${x},${y}`;
    }).join(' '));
    $('.connector-foundation')?.replaceChildren(...[...paths, ...mesh].map(d => node('path', { d })));
    $('.cross-threads')?.replaceChildren(...[...paths, ...mesh].map(d => node('path', { d, class: 'woven-thread' })));
    $('.connector-knots')?.replaceChildren(
      node('circle', { cx: hub.x, cy: hub.y, r: 4, class: 'web-hub' }),
      ...cards.map(card => node('circle', { cx: card.x - field.left, cy: card.top - field.top, r: 2.5 }))
    );
    return $$('.woven-thread').map(path => ({ path, length: path.getTotalLength() }));
  }

  function setup() {
    if (tickerFn && window.gsap) gsap.ticker.remove(tickerFn);
    tickerFn = null;
    context?.revert();
    tween?.kill();
    document.body.classList.toggle('motion-paused', paused);
    const mobile = innerWidth < 768;
    const frame = rect('.page-frame');
    const railX = frame.right - (mobile ? 12 : 16);
    drawHero();
    let threads = drawConnections(railX);
    if (reduced.matches || paused) {
      $$('.connector').forEach(el => el.classList.remove('is-woven'));
      $('.example-result')?.classList.remove('is-delivered');
      return;
    }
    if (!window.gsap || !window.ScrollTrigger) {
      const hero = rect('.hero-anchor');
      spider.style.transform = `translate(${hero.x - spider.offsetWidth / 2}px,${hero.y - spider.offsetHeight / 2}px)`;
      return;
    }
    gsap.registerPlugin(ScrollTrigger);
    context = gsap.context(() => {
      const width = spider.offsetWidth || (mobile ? 145 : 210);
      const height = width * 344 / 424;
      const scale = mobile ? .34 : .38;
      let stops, pathLength, turnLength, sourceStart, sourceEnd, evidenceEnd, deliveryStart, deliveryEnd;
      let heroCeilingY = 0;
      const playhead = { scroll: scrollY };
      const motionState = { lastScroll: scrollY, vel: 0, tilt: 0, baseX: 0, baseY: 0, baseSize: 1, inHero: true, tHero: 0 };

      function measure() {
        drawHero();
        threads = drawConnections(railX);
        const hero = rect('.hero-anchor');
        const heroSection = rect('.hero');
        const world = rect('.hero-world');
        heroCeilingY = world.top;
        const field = rect('.connector-field');
        const loom = rect('.loom-stage');
        const figure = rect('.product-figure');
        const attention = rect('.attention-crop');
        const scenario = rect('.scenario-panel');
        const result = rect('.example-result');
        const boundary = rect('.boundaries');
        const terminal = rect('.start-terminal');
        const at = (x, y, scroll, size = scale) => ({ x, y, scroll, scale: size });
        const visible = y => y - innerHeight * .46;
        sourceStart = field.top - innerHeight * .58;
        sourceEnd = field.bottom - innerHeight * .4;
        evidenceEnd = visible(figure.bottom - 35);
        deliveryStart = visible(scenario.top - 25);
        deliveryEnd = visible(result.top + 15);
        stops = [
          at(hero.x, hero.y, 0, 1),
          at(railX, heroSection.bottom - 65, visible(heroSection.bottom - 65)),
          at(railX, field.top + 31, sourceStart),
          at(railX, field.top + 31, sourceEnd),
          at(railX, loom.top + 50, visible(loom.top + 50)),
          at(railX, loom.bottom - 30, visible(loom.bottom - 30)),
          at(railX, figure.top - 26, visible(figure.top - 26)),
          at(railX, figure.bottom - 35, evidenceEnd),
          at(railX, attention.top - 20, visible(attention.top - 20)),
          at(railX, attention.bottom - 20, visible(attention.bottom - 20)),
          at(railX, scenario.top - 25, deliveryStart),
          at(railX, result.top + 15, deliveryEnd),
          at(railX, boundary.top + 80, visible(boundary.top + 80)),
          at(railX, terminal.top - 25, visible(terminal.top - 25))
        ];
        stops.forEach((p, i) => { p.scroll = Math.max(i ? stops[i - 1].scroll + 1 : 0, p.scroll); });
        const turn = `M${hero.x},${hero.y} C${hero.x},${heroSection.bottom - 115} ${railX},${heroSection.bottom - 115} ${railX},${heroSection.bottom - 65}`;
        turnLength = node('path', { d: turn }).getTotalLength();
        const track = `${turn} L${railX},${terminal.top - 25}`;
        $('#rail-track')?.setAttribute('d', track);
        $('#journey-thread')?.setAttribute('d', track);
        pathLength = $('#journey-thread')?.getTotalLength() || 1;
        const pegs = [
          { x: railX, y: field.top + 31 },
          { x: railX, y: figure.top },
          { x: railX, y: result.top },
          { x: railX, y: terminal.top }
        ];
        $('#silk-pegs')?.replaceChildren(...pegs.map(p => node('circle', { cx: p.x, cy: p.y, r: mobile ? 2.5 : 3 })));
        $('#silk-attachments')?.replaceChildren();
        $('.story-layer').style.height = `${document.documentElement.scrollHeight}px`;
      }

      function applySpiderTransform(timeSec) {
        pointer.x += (pointer.tx - pointer.x) * 0.07;
        pointer.y += (pointer.ty - pointer.y) * 0.07;
        motionState.vel *= 0.85;

        if (perch.active && Math.abs(scrollY - perch.startScroll) > 150) {
          perch.active = false;
          clearTargetHighlight();
          hideBadge();
          gsap.to(perch, { blend: 0, duration: 0.48, ease: 'power2.inOut' });
          gsap.to(anim, { flipX: 1, duration: 0.25 });
        }

        const heroWeight = motionState.inHero ? clamp(1 - motionState.tHero * 1.4) : 0;
        const bobY = Math.sin(timeSec * 1.45) * 2.8 * heroWeight;
        const swayX = Math.sin(timeSec * 0.95) * 1.8 * heroWeight + pointer.x * 5 * heroWeight;
        const pointerY = pointer.y * 3.5 * heroWeight;
        const idleRot = Math.sin(timeSec * 0.95 - 0.5) * 1.3 * heroWeight + pointer.x * 2.8 * heroWeight;
        const curveBank = motionState.inHero ? Math.sin(motionState.tHero * Math.PI) * 5.5 : 0;
        const targetTilt = clamp(motionState.vel * 0.12, -5.5, 5.5) + curveBank + idleRot;
        motionState.tilt += (targetTilt - motionState.tilt) * 0.14;

        const railXPos = motionState.baseX + swayX;
        const railYPos = motionState.baseY + bobY + pointerY;
        const arcLift = Math.sin(perch.blend * Math.PI) * 18;
        const drawX = mix(railXPos, perch.tx, perch.blend);
        const drawY = mix(railYPos, perch.ty, perch.blend) - arcLift + anim.extraY;
        anim.x = drawX;
        anim.y = drawY;

        const baseS = mix(motionState.baseSize, mobile ? .38 : .44, perch.blend) * anim.scaleBoost;

        gsap.set(spider, {
          x: drawX - width / 2,
          y: drawY - height / 2,
          scale: baseS,
          rotation: motionState.tilt,
          transformOrigin: '50% 45%'
        });
        if (spiderImg) {
          gsap.set(spiderImg, { scaleX: anim.flipX, rotation: anim.extraRot, transformOrigin: '50% 55%' });
        }

        if (perch.blend > 0.02) {
          const anchorX = motionState.inHero ? stops[0].x : railX;
          const anchorY = motionState.inHero ? heroCeilingY : motionState.baseY;
          const ctrlX = (anchorX + drawX) / 2;
          const ctrlY = Math.min(anchorY, drawY) - 22;
          $('#hanging-thread')?.setAttribute('d', `M${anchorX.toFixed(1)},${anchorY.toFixed(1)} Q${ctrlX.toFixed(1)},${ctrlY.toFixed(1)} ${drawX.toFixed(1)},${drawY.toFixed(1)}`);
        } else if (motionState.inHero && stops?.length) {
          const anchorX = stops[0].x;
          const topY = heroCeilingY;
          const attachY = drawY - height * baseS * .30;
          const ctrlX = (anchorX + drawX) / 2 - swayX * 0.35;
          const ctrlY = (topY + attachY) / 2;
          $('#hanging-thread')?.setAttribute('d', `M${anchorX.toFixed(1)},${topY.toFixed(1)} Q${ctrlX.toFixed(1)},${ctrlY.toFixed(1)} ${drawX.toFixed(1)},${attachY.toFixed(1)}`);
        } else {
          $('#hanging-thread')?.setAttribute('d', '');
        }
      }

      function render(scroll) {
        motionState.vel = clamp(motionState.vel + (scroll - motionState.lastScroll) * 0.28, -32, 32);
        motionState.lastScroll = scroll;
        let i = stops.findIndex((p, index) => index < stops.length - 1 && scroll < stops[index + 1].scroll);
        if (i < 0) i = stops.length - 2;
        const a = stops[i], b = stops[i + 1];
        const progress = clamp((scroll - a.scroll) / (b.scroll - a.scroll));
        const t = i === 0 ? progress * progress * (3 - 2 * progress) : progress;
        const turnPoint = i === 0 ? $('#rail-track')?.getPointAtLength(turnLength * t) : null;
        motionState.baseX = turnPoint ? turnPoint.x : mix(a.x, b.x, t);
        motionState.baseY = turnPoint ? turnPoint.y : mix(a.y, b.y, t);
        motionState.baseSize = mix(a.scale, b.scale, t);
        motionState.inHero = i === 0;
        motionState.tHero = i === 0 ? t : 1;

        const woven = clamp((scroll - sourceStart) / (sourceEnd - sourceStart));
        threads.forEach(({ path, length }, index) => {
          const amount = index < 6 ? clamp((woven - index * .06) / .5) : clamp((woven - .5 - (index - 6) * .05) / .45);
          path.style.strokeDasharray = `${length}`;
          path.style.strokeDashoffset = `${length * (1 - amount)}`;
          if (index < 6) $$('.connector')[index].classList.toggle('is-woven', amount > .95);
        });
        $('.connections')?.classList.toggle('context-woven', woven > .95);
        $('.product-figure')?.classList.toggle('evidence-gathered', scroll >= evidenceEnd - 30);
        $('.example-result')?.classList.toggle('is-delivered', scroll >= deliveryEnd - 15);
        const travelled = i === 0 ? turnLength * t : turnLength + motionState.baseY - stops[1].y;
        const jt = $('#journey-thread');
        if (jt) {
          jt.style.strokeDasharray = `${pathLength}`;
          jt.style.strokeDashoffset = `${pathLength - travelled}`;
        }
        spider.dataset.scene = scroll < sourceStart ? 'arrive' : scroll < sourceEnd ? 'weave' : scroll < evidenceEnd ? 'gather' : scroll < deliveryEnd ? 'carry' : 'delivered';
      }

      measure();
      render(scrollY);
      applySpiderTransform(0);

      tickerFn = time => applySpiderTransform(time);
      gsap.ticker.add(tickerFn);

      tween = gsap.fromTo(playhead, { scroll: 0 }, {
        scroll: () => ScrollTrigger.maxScroll(window), ease: 'none',
        onUpdate: () => render(playhead.scroll),
        scrollTrigger: {
          trigger: document.body, start: 0, end: 'max', scrub: .35,
          invalidateOnRefresh: true,
          onRefresh: () => { measure(); render(playhead.scroll); }
        }
      });
    });
  }


  motionButton?.addEventListener('click', () => {
    paused = !paused;
    motionButton.setAttribute('aria-pressed', String(paused));
    motionButton.textContent = window.unpromptedLanguage?.text(paused ? 'motion.resume' : 'motion.pause') || (paused ? 'Resume animation' : 'Pause animation');
    setup();
  });
  reduced.addEventListener('change', setup);
  window.addEventListener('unprompted:language', setup);
  if (document.readyState === 'complete') setup();
  else window.addEventListener('load', setup, { once: true });
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(setup, 180);
  });
  window.addEventListener('pagehide', () => { clearTimeout(perchTimer); if (tickerFn && window.gsap) gsap.ticker.remove(tickerFn); context?.revert(); tween?.kill(); });
  window.addEventListener('pageshow', event => { if (event.persisted) setup(); });
})();

