(() => {
  "use strict";

  const CONFIG = {
    apiKey: "UE0pBUAsxZWYX9o4fGmU",  // ← put your MapTiler key here
    center: [14.405, 67.28],      // [lng, lat] Bodø
    zoom: 9.6,                    // raise to zoom in
    boats: 20,
    speed: [6, 12],               // px per second
    trailTTL: 10000,               // ms until a trail dot has fully faded
    trailSpacing: 9,              // px between trail dots
  };

  const URLS = {
    d3: "https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js",
    sdk: "https://cdn.maptiler.com/maptiler-sdk-js/v3.8.0/maptiler-sdk.umd.min.js",
    css: "https://cdn.maptiler.com/maptiler-sdk-js/v3.8.0/maptiler-sdk.css",
  };

  // Same length so each boat keeps its color index across theme switches
  const PALETTES = {
    light: ["#d1495b", "#1d3b5c", "#edae49", "#00798c", "#e07a1f", "#2a9d8f", "#6a4c93"],
    dark:  ["#ff6b81", "#5ec8f2", "#ffd166", "#4dd4c1", "#ff9f4a", "#b794f6", "#8be28b"],
  };

  // length/width in px, speed multiplier, and how common each type is
  const KINDS = {
    ferry:   { length: 26, width: 8,   speed: 1.1, weight: 0.15 },
    fishing: { length: 15, width: 5.5, speed: 1.0, weight: 0.5  },
    sail:    { length: 13, width: 4,   speed: 0.8, weight: 0.35 },
  };

  function pickKind() {
    let r = Math.random();
    for (const [name, spec] of Object.entries(KINDS)) {
      if ((r -= spec.weight) <= 0) return name;
    }
    return "fishing";
  }

  const isDark = () =>
    document.body.getAttribute("data-md-color-scheme") === "slate";

  // ---------- Asset loading ----------
  const loaded = new Map();
  const loadScript = (src) => {
    if (!loaded.has(src)) {
      loaded.set(src, new Promise((resolve, reject) => {
        const s = document.createElement("script");
        s.src = src;
        s.onload = resolve;
        s.onerror = () => reject(new Error("Failed to load " + src));
        document.head.appendChild(s);
      }));
    }
    return loaded.get(src);
  };
  const loadCss = (href) => {
    if (document.querySelector(`link[href="${href}"]`)) return;
    const l = document.createElement("link");
    l.rel = "stylesheet";
    l.href = href;
    document.head.appendChild(l);
  };

  // ---------- Lifecycle ----------
  let scene = null;

  async function mount() {
    const isHome = !!document.querySelector(".hero");
    if (!isHome) return unmount();
    if (scene) return;

    const root = document.createElement("div");
    root.id = "boat-bg";
    root.innerHTML =
      '<div class="boat-map"></div><canvas class="boat-canvas"></canvas><div class="boat-veil"></div>';
    document.body.prepend(root);
    document.body.classList.add("boat-home");

    const state = (scene = { root, stopped: false });
    try {
      loadCss(URLS.css);
      await Promise.all([loadScript(URLS.d3), loadScript(URLS.sdk)]);
    } catch (e) {
      console.warn("[boats]", e);
      return;
    }
    if (state.stopped) return;
    start(state);
  }

  function unmount() {
    if (!scene) return;
    scene.stopped = true;
    scene.timer && scene.timer.stop();
    scene.map && scene.map.remove();
    scene.cleanup && scene.cleanup();
    scene.root.remove();
    document.body.classList.remove("boat-home");
    scene = null;
  }

  // ---------- Scene ----------
  function start(state) {
    const d3 = window.d3;
    const { root } = state;
    const canvas = root.querySelector(".boat-canvas");
    const ctx = canvas.getContext("2d");
    let w = 0, h = 0, dpr = 1;

    let dark = isDark();
    const styleFor = (d) =>
      d ? maptilersdk.MapStyle.DATAVIZ.DARK : maptilersdk.MapStyle.DATAVIZ.LIGHT;
    const palette = () => (dark ? PALETTES.dark : PALETTES.light);

    maptilersdk.config.apiKey = CONFIG.apiKey;
    const map = new maptilersdk.Map({
      container: root.querySelector(".boat-map"),
      style: styleFor(dark),
      center: CONFIG.center,
      zoom: CONFIG.zoom,
      interactive: false,
      navigationControl: false,
      geolocateControl: false,
      fadeDuration: 0,
    });
    state.map = map;

    let waterLayers = [];
    let boats = [];
    let began = false;
    let switching = false;   // true while a new map style is loading

    function findWaterLayers() {
      const layers = map.getStyle().layers;
      let ids = layers
        .filter((l) => l.type === "fill" && l["source-layer"] === "water")
        .map((l) => l.id);
      if (!ids.length) {
        ids = layers
          .filter((l) => l.type === "fill" && /water/i.test(l.id))
          .map((l) => l.id);
      }
      return ids;
    }

    // Outside the viewport we can't query, so treat it as open water;
    // boats that wander off-screen get respawned.
    const isWater = (x, y) => {
      if (x < 0 || y < 0 || x > w || y > h) return true;
      return waterLayers.length > 0 &&
        map.queryRenderedFeatures([x, y], { layers: waterLayers }).length > 0;
    };
    const roomy = (x, y, r) =>
      isWater(x, y) && isWater(x + r, y) && isWater(x - r, y) &&
      isWater(x, y + r) && isWater(x, y - r);

    const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));
    const drift = d3.randomNormal(0, 0.45);
    const trailAlpha = d3.scaleLinear()
      .domain([0, 0.2, 1]).range([0.7, 0.5, 0]).clamp(true);

    function resize() {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      w = window.innerWidth;
      h = window.innerHeight;
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      canvas.style.width = w + "px";
      canvas.style.height = h + "px";
    }

    function spawn(b) {
      for (let i = 0; i < 300; i++) {
        const x = Math.random() * w, y = Math.random() * h;
        if (roomy(x, y, 14)) {
          const kind = pickKind();
          const spec = KINDS[kind];
          Object.assign(b, {
            x, y, dead: false,
            kind,
            length: spec.length,
            width: spec.width,
            ci: Math.floor(Math.random() * PALETTES.light.length),
            theta: Math.random() * Math.PI * 2,
            speed: d3.randomUniform(...CONFIG.speed)() * spec.speed,
            trail: [], travelled: 0, born: performance.now(),
          });
          return;
        }
      }
      b.dead = true;
    }

    function populate() {
      boats = d3.range(CONFIG.boats).map(() => { const b = {}; spawn(b); return b; });
    }

    function step(b, dt, now) {
      b.theta += drift() * dt;

      const look = (len) => {
        const dx = Math.cos(b.theta), dy = Math.sin(b.theta);
        return isWater(b.x + dx * len * 0.5, b.y + dy * len * 0.5) &&
               isWater(b.x + dx * len, b.y + dy * len);
      };

      if (!look(26)) {
        // blocked by land: find the nearest clear heading and turn toward it
        const base = b.theta;
        for (const off of [0.4, 0.8, 1.2, 1.6, 2.0, 2.6, Math.PI]) {
          let found = null;
          for (const sign of [1, -1]) {
            b.theta = base + sign * off;
            if (look(26)) { found = b.theta; break; }
          }
          b.theta = base;
          if (found !== null) {
            const diff = wrap(found - base);
            const maxTurn = 1.8 * dt;
            b.theta += Math.max(-maxTurn, Math.min(maxTurn, diff));
            break;
          }
        }
      }

      const nx = b.x + Math.cos(b.theta) * b.speed * dt;
      const ny = b.y + Math.sin(b.theta) * b.speed * dt;
      if (!isWater(nx, ny)) { b.theta += Math.PI * 0.75; return; }

      const moved = Math.hypot(nx - b.x, ny - b.y);
      b.x = nx; b.y = ny;
      b.travelled += moved;
      if (b.travelled >= CONFIG.trailSpacing) {
        b.travelled = 0;
        b.trail.push({
          x: b.x - Math.cos(b.theta) * b.length / 2,
          y: b.y - Math.sin(b.theta) * b.length / 2,
          t: now,
        });
      }
      const m = 40;
      if (b.x < -m || b.y < -m || b.x > w + m || b.y > h + m) spawn(b);
    }

    // ---------- Drawing ----------
    function hullPath(L, W) {
      ctx.beginPath();
      ctx.moveTo(L / 2, 0);                                   // bow
      ctx.quadraticCurveTo(L * 0.3, -W / 2, 0, -W / 2);
      ctx.lineTo(-L / 2, -W * 0.42);                          // stern corners
      ctx.lineTo(-L / 2, W * 0.42);
      ctx.lineTo(0, W / 2);
      ctx.quadraticCurveTo(L * 0.3, W / 2, L / 2, 0);
      ctx.closePath();
    }

    function drawVessel(b) {
      const L = b.length, W = b.width;
      const hull = palette()[b.ci];
      ctx.save();
      ctx.translate(b.x, b.y);
      ctx.rotate(b.theta);

      // hull with a soft shadow
      ctx.shadowColor = dark ? "rgba(0,0,0,0.6)" : "rgba(0,0,0,0.28)";
      ctx.shadowBlur = 3;
      ctx.shadowOffsetY = 1.5;
      ctx.fillStyle = hull;
      hullPath(L, W);
      ctx.fill();
      ctx.shadowColor = "transparent";

      // deck
      ctx.fillStyle = "#f4efe6";
      hullPath(L * 0.86, W * 0.6);
      ctx.fill();

      if (b.kind === "ferry") {
        ctx.fillStyle = "#ffffff";                            // main cabin
        ctx.fillRect(-L * 0.32, -W * 0.26, L * 0.52, W * 0.52);
        ctx.fillStyle = "#3b4a5a";                            // wheelhouse windows
        ctx.fillRect(L * 0.12, -W * 0.2, L * 0.07, W * 0.4);
        ctx.fillStyle = hull;                                 // funnel
        ctx.beginPath();
        ctx.arc(-L * 0.14, 0, W * 0.14, 0, Math.PI * 2);
        ctx.fill();
      } else if (b.kind === "fishing") {
        ctx.fillStyle = "#ffffff";                            // cabin near the stern
        ctx.fillRect(-L * 0.28, -W * 0.2, L * 0.26, W * 0.4);
        ctx.fillStyle = "#3b4a5a";
        ctx.fillRect(-L * 0.06, -W * 0.16, L * 0.04, W * 0.32);
      } else {
        // sailboat: mainsail seen from above, swung out to one side
        ctx.fillStyle = "rgba(255,255,255,0.95)";
        ctx.strokeStyle = "rgba(0,0,0,0.2)";
        ctx.lineWidth = 0.5;
        ctx.beginPath();
        ctx.moveTo(L * 0.1, 0);
        ctx.quadraticCurveTo(-L * 0.15, W * 0.7, -L * 0.4, W * 0.55);
        ctx.lineTo(-L * 0.4, 0);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = "#3b4a5a";                            // mast
        ctx.beginPath();
        ctx.arc(L * 0.1, 0, 0.7, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.restore();
    }

    function draw(now) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      // trails, colored like their boat
      for (const b of boats) {
        if (b.dead) continue;
        b.trail = b.trail.filter((p) => now - p.t < CONFIG.trailTTL);
        ctx.fillStyle = palette()[b.ci];
        for (const p of b.trail) {
          const k = (now - p.t) / CONFIG.trailTTL;
          ctx.globalAlpha = trailAlpha(k);
          ctx.beginPath();
          ctx.arc(p.x, p.y, 0.7 + 1.3 * (1 - k), 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // vessels
      for (const b of boats) {
        if (b.dead) continue;
        ctx.globalAlpha = Math.min(1, (now - b.born) / 1500);
        drawVessel(b);
      }
      ctx.globalAlpha = 1;
    }

    // ---------- Start-up ----------
    function begin() {
      if (began || state.stopped) return;
      began = true;

      waterLayers = findWaterLayers();
      console.info("[boats] water layers:", waterLayers);
      if (!waterLayers.length) {
        console.warn("[boats] no water layers found; boats disabled");
        return;
      }

      resize();
      populate();

      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        draw(performance.now());    // static frame, no animation
        return;
      }

      let last = performance.now();
      state.timer = d3.timer(() => {
        const now = performance.now();
        const dt = Math.min(0.1, (now - last) / 1000);
        last = now;
        if (!switching) for (const b of boats) if (!b.dead) step(b, dt, now);
        draw(now);
      });
    }

    // ---------- Light / dark switching ----------
    function applyTheme() {
      const nowDark = isDark();
      if (nowDark === dark) return;
      dark = nowDark;
      if (!began) {                 // map not ready yet: just swap the style
        map.setStyle(styleFor(dark));
        return;
      }

      // Layer ids differ between styles, so pause boats and re-detect water
      switching = true;
      waterLayers = [];
      map.setStyle(styleFor(dark));

      let done = false;
      const finish = () => {
        if (done || state.stopped) return;
        done = true;
        waterLayers = findWaterLayers();
        switching = false;
      };
      map.once("idle", finish);
      setTimeout(finish, 4000);     // fallback
    }

    const themeObserver = new MutationObserver(applyTheme);
    themeObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ["data-md-color-scheme"],
    });

    let resizeTimeout;
    const onResize = () => {
      clearTimeout(resizeTimeout);
      resizeTimeout = setTimeout(() => {
        if (!began) return;
        resize();
        map.once("idle", populate);   // re-seed boats once tiles re-render
      }, 250);
    };
    window.addEventListener("resize", onResize);
    state.cleanup = () => {
      window.removeEventListener("resize", onResize);
      themeObserver.disconnect();
    };

    map.on("load", () => {
      map.once("idle", begin);
      setTimeout(begin, 4000);        // fallback if idle already fired
    });
  }

  // Zensical exposes document$ for instant navigation; fall back to plain load.
  if (window.document$ && window.document$.subscribe) {
    window.document$.subscribe(mount);
  } else {
    document.addEventListener("DOMContentLoaded", mount);
  }
})();