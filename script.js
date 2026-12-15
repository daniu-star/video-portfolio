/* ==========================================================================
   V5 Interaction Runtime
   One pointer store · one rAF loop · CSS variables only.
   Handlers never read layout; geometry is cached and refreshed on scroll/resize.
   ========================================================================== */
(function () {
  "use strict";

  const root = document.documentElement;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const finePointer = window.matchMedia("(hover: hover) and (pointer: fine)");
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const lerp = (a, b, t) => a + (b - a) * t;

  /* ---------------------------------------------------------------- 1. NAV */
  const nav = document.getElementById("site-nav");
  const navItems = Array.from(document.querySelectorAll(".nav-item"));
  const sections = ["products", "workbench", "cinema", "interactive", "profile", "contact"]
    .map((id) => document.getElementById(id))
    .filter(Boolean);

  function updateNav() {
    if (!nav) return;
    nav.classList.toggle("scrolled", window.scrollY > 48);
    const mark = window.scrollY + window.innerHeight * 0.35;
    let activeId = "";
    for (const sec of sections) {
      if (mark >= sec.offsetTop) activeId = sec.id;
    }
    const target = activeId === "workbench" ? "products" : activeId;
    navItems.forEach((link) => {
      const isActive = activeId !== "" && link.getAttribute("href") === "#" + target;
      link.classList.toggle("active", isActive);
      if (isActive) link.setAttribute("aria-current", "true");
      else link.removeAttribute("aria-current");
    });
  }

  // 滚动/尺寸变化只置脏，统一用 rAF 合并，避免每条事件都读 offsetTop 造成强制布局
  let navRaf = 0;
  function scheduleNav() {
    if (navRaf) return;
    navRaf = requestAnimationFrame(() => {
      navRaf = 0;
      updateNav();
    });
  }
  updateNav();

  /* --------------------------------------------------- 2. REVEAL (directional) */
  const revealEls = Array.from(document.querySelectorAll(".reveal"));
  // 同组内的元素按文档顺序自动错开，(data-dir) 已在 HTML/CSS 中指定方向
  const groups = new Map();
  revealEls.forEach((el) => {
    const g = el.parentElement;
    if (!groups.has(g)) groups.set(g, 0);
    const i = groups.get(g);
    groups.set(g, i + 1);
    if (!el.style.getPropertyValue("--d")) el.style.setProperty("--d", Math.min(i, 6));
    // 方向由结构决定：并排对象左右入画，影像与图文从焦外推近，其余自下而上
    if (!el.dataset.dir) {
      if (g && g.classList.contains("product-duo")) {
        el.dataset.dir = i % 2 === 0 ? "left" : "right";
      } else if (el.classList.contains("film-stage") || el.classList.contains("archive-block")) {
        el.dataset.dir = "focus";
      } else if (el.classList.contains("product-feature") || el.classList.contains("practice-ledger")) {
        el.dataset.dir = "in";
      } else {
        el.dataset.dir = "up";
      }
    }
  });

  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((e) => {
          if (e.isIntersecting) {
            e.target.classList.add("visible");
            io.unobserve(e.target);
            flashNameFor(e.target);
          }
        });
      },
      { threshold: 0.08, rootMargin: "0px 0px -40px 0px" }
    );
    revealEls.forEach((el) => io.observe(el));
  } else {
    revealEls.forEach((el) => el.classList.add("visible"));
  }

  /* --------------------------------------------------------- 3. POINTER STORE */
  const P = {
    x: window.innerWidth / 2,
    y: window.innerHeight / 2,
    frameX: window.innerWidth / 2,
    frameY: window.innerHeight / 2,
    active: false,
    live: false, // 是否需要继续跑帧
  };

  const reticle = document.getElementById("reticle");
  const reticleLabel = document.getElementById("reticle-label");
  const labelText = reticleLabel ? reticleLabel.querySelector(".rl-text") : null;
  const labelIdx = reticleLabel ? reticleLabel.querySelector(".rl-idx") : null;
  const keyLight = document.getElementById("key-light");

  function setState(s) {
    if (reticle && reticle.dataset.state !== s) reticle.dataset.state = s;
  }

  /* 悬停显名：委托，只在进入新目标时写 DOM */
  let currentNameTarget = null;
  function resolveNameTarget(node) {
    if (!node || !node.closest) return null;
    return node.closest("[data-cursor-name]");
  }

  function applyName(target) {
    if (!reticleLabel) return;
    if (!target) {
      reticleLabel.dataset.on = "0";
      setState("default");
      return;
    }
    const name = target.getAttribute("data-cursor-name") || "";
    const idx = target.getAttribute("data-cursor-idx") || "";
    if (labelText) labelText.textContent = name;
    if (labelIdx) {
      labelIdx.textContent = idx;
      labelIdx.style.display = idx ? "" : "none";
    }
    reticleLabel.dataset.on = "1";
    const media = target.matches(".cinema-frame-media,.archive-card,.cinema-player-wrap,.hero-media")
      || target.closest(".cinema-frame-media,.archive-card,.cinema-player-wrap");
    const action = target.matches("a[href],button,[role='button']") && !media;
    setState(media ? "media" : action ? "action" : "default");
  }

  function flashNameFor(el) {
    // 每节首个带名字的对象进场时自报一次名字
    const named = el.querySelector ? el.querySelector("[data-cursor-name]") : null;
    if (!named || !reticleLabel) return;
    if (el.dataset.named === "1") return;
    el.dataset.named = "1";
    // 仅在指针不活跃时演示，避免打断真实悬停
    if (P.active) return;
  }

  /* 磁吸与倾斜：缓存矩形，滚动/尺寸变化后标脏 */
  const magnets = Array.from(document.querySelectorAll(".magnet")).map((el) => ({
    el,
    r: null,
    on: false,
  }));
  const tilts = Array.from(document.querySelectorAll(".tilt")).map((el) => ({
    el,
    inner: el.querySelector(".tilt-inner") || el,
    r: null,
    on: false,
  }));
  const spots = Array.from(document.querySelectorAll(".spot-media")).map((el) => ({
    el,
    r: null,
    on: false,
  }));

  let geoDirty = true;
  const cacheRect = (item) => {
    item.r = item.el.getBoundingClientRect();
  };

  function refreshGeometry() {
    magnets.forEach(cacheRect);
    tilts.forEach(cacheRect);
    spots.forEach(cacheRect);
    geoDirty = false;
  }

  function tickGeometry() {
    const M = 32; // 磁吸半径
    const MAX = 8; // 位移上限
    const TILT = 3; // 最大 3 度
    const SPOT = 320;

    if (P.active) {
      // --- 磁吸
      for (const m of magnets) {
        if (!m.r) continue;
        if (reducedMotion.matches || !finePointer.matches) continue;
        const cx = m.r.left + m.r.width / 2;
        const cy = m.r.top + m.r.height / 2;
        const dx = P.x - cx;
        const dy = P.y - cy;
        const inRange = Math.abs(dx) < m.r.width / 2 + M && Math.abs(dy) < m.r.height / 2 + M;
        let tx = 0;
        let ty = 0;
        if (inRange) {
          tx = clamp(dx * 0.34, -MAX, MAX);
          ty = clamp(dy * 0.34, -MAX, MAX);
        }
        if (!m.on && inRange) {
          m.on = true;
          m.el.classList.add("is-magnet");
        } else if (m.on && !inRange) {
          m.on = false;
          m.el.classList.remove("is-magnet");
        }
        m.el.style.setProperty("--mag-x", tx.toFixed(2) + "px");
        m.el.style.setProperty("--mag-y", ty.toFixed(2) + "px");
      }

      // --- 倾斜
      for (const t of tilts) {
        if (!t.r) continue;
        if (reducedMotion.matches || !finePointer.matches) continue;
        if (!t.on) continue;
        const px = (P.x - t.r.left) / t.r.width - 0.5;
        const py = (P.y - t.r.top) / t.r.height - 0.5;
        t.el.style.setProperty("--tilt-ry", (px * TILT * 2).toFixed(2) + "deg");
        t.el.style.setProperty("--tilt-rx", (-py * TILT * 2).toFixed(2) + "deg");
        t.el.style.setProperty("--spot-x", clamp(((P.x - t.r.left) / t.r.width) * 100, 0, 100).toFixed(1) + "%");
        t.el.style.setProperty("--spot-y", clamp(((P.y - t.r.top) / t.r.height) * 100, 0, 100).toFixed(1) + "%");
      }

      // --- 聚光
      for (const s of spots) {
        if (!s.r || !s.on) continue;
        s.el.style.setProperty("--spot-x", clamp(((P.x - s.r.left) / s.r.width) * 100, 0, 100).toFixed(1) + "%");
        s.el.style.setProperty("--spot-y", clamp(((P.y - s.r.top) / s.r.height) * 100, 0, 100).toFixed(1) + "%");
      }

      // --- 取景框跟随（外框阻尼、中心点即时）
      P.frameX = lerp(P.frameX, P.x, 0.14);
      P.frameY = lerp(P.frameY, P.y, 0.14);
      if (reticle) {
        reticle.style.transform = `translate3d(${P.frameX.toFixed(2)}px, ${P.frameY.toFixed(2)}px, 0)`;
      }
      if (keyLight) {
        root.style.setProperty("--px", P.x.toFixed(1) + "px");
        root.style.setProperty("--py", P.y.toFixed(1) + "px");
      }
    }

    const moving =
      P.active &&
      (Math.abs(P.frameX - P.x) > 0.15 ||
        Math.abs(P.frameY - P.y) > 0.15 ||
        magnets.some((m) => m.on) ||
        tilts.some((t) => t.on));

    if (!moving) P.live = false;
  }

  let rafId = 0;
  function loop() {
    if (geoDirty) refreshGeometry();
    tickGeometry();
    if (P.live) rafId = requestAnimationFrame(loop);
    else rafId = 0;
  }
  function wake() {
    if (!rafId) rafId = requestAnimationFrame(loop);
    P.live = true;
  }

  /* ------------------------------------------------------------ 4. POINTER EVENTS */
  function enableReticle() {
    if (!reticle || reducedMotion.matches || !finePointer.matches) return;
    if (root.classList.contains("reticle-on")) return;
    root.classList.add("reticle-on");
    P.active = true;
    wake();
  }
  function disableReticle() {
    root.classList.remove("reticle-on");
    P.active = false;
    if (reticle) reticle.style.opacity = "0";
    setState("default");
    if (reticleLabel) reticleLabel.dataset.on = "0";
    if (magnetTimer) clearTimeout(magnetTimer);
    magnets.forEach((m) => {
      m.on = false;
      m.el.classList.remove("is-magnet");
      m.el.style.setProperty("--mag-x", "0px");
      m.el.style.setProperty("--mag-y", "0px");
    });
    tilts.forEach((t) => {
      t.on = false;
      t.el.classList.remove("is-tilting");
      t.el.style.setProperty("--tilt-rx", "0deg");
      t.el.style.setProperty("--tilt-ry", "0deg");
    });
    spots.forEach((s) => {
      s.on = false;
      s.el.style.setProperty("--spot-power", "0");
    });
  }
  let magnetTimer = null;

  let prevTarget = null;
  let tiltTarget = null;
  let spotTarget = null;

  window.addEventListener(
    "pointermove",
    (e) => {
      if (e.pointerType !== "mouse") return;
      P.x = e.clientX;
      P.y = e.clientY;
      enableReticle();
      if (!reticle) return;

      // 悬停显名
      const t = resolveNameTarget(e.target);
      if (t !== currentNameTarget) {
        currentNameTarget = t;
        applyName(t);
      }

      // 倾斜进入/退出
      const tEl = e.target.closest ? e.target.closest(".tilt") : null;
      if (tEl !== tiltTarget) {
        if (tiltTarget) {
          tiltTarget.classList.remove("is-tilting");
          tiltTarget.style.setProperty("--tilt-rx", "0deg");
          tiltTarget.style.setProperty("--tilt-ry", "0deg");
        }
        tiltTarget = tEl;
        if (tEl) tEl.classList.add("is-tilting");
        tilts.forEach((x) => (x.on = x.el === tEl));
      }
      // 聚光进入/退出
      const sEl = e.target.closest ? e.target.closest(".spot-media") : null;
      if (sEl !== spotTarget) {
        if (spotTarget) spotTarget.style.setProperty("--spot-power", "0");
        spotTarget = sEl;
        if (sEl) sEl.style.setProperty("--spot-power", "1");
        spots.forEach((x) => (x.on = x.el === sEl));
      }

      if (e.target !== prevTarget) {
        prevTarget = e.target;
        const noMagnet = e.target.closest && e.target.closest("[data-no-magnet]");
        if (noMagnet) {
          magnets.forEach((m) => {
            if (m.on) {
              m.on = false;
              m.el.classList.remove("is-magnet");
              m.el.style.setProperty("--mag-x", "0px");
              m.el.style.setProperty("--mag-y", "0px");
            }
          });
        }
      }

      wake();
    },
    { passive: true }
  );

  window.addEventListener("pointerleave", disableReticle, { passive: true });
  window.addEventListener("blur", disableReticle);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) disableReticle();
  });

  window.addEventListener(
    "scroll",
    () => {
      scheduleNav();
      geoDirty = true;
      if (P.active) wake();
    },
    { passive: true }
  );
  window.addEventListener("resize", () => {
    scheduleNav();
    geoDirty = true;
    if (P.active) wake();
  });

  /* --------------------------------------------------------- 5. HERO PARALLAX */
  /* 只写 CSS 变量，transform 由 .hero-video 自己组合；
     用 rAF 合并滚动事件，避免每帧多次样式写入 */
  const heroVideo = document.getElementById("hero-video");
  if (heroVideo && !reducedMotion.matches) {
    let heroQueued = false;
    const paintHero = () => {
      heroQueued = false;
      const y = Math.min(window.scrollY, window.innerHeight);
      const shift = (y / Math.max(window.innerHeight, 1)) * 18;
      document.documentElement.style.setProperty("--hero-shift", shift.toFixed(1) + "px");
    };
    window.addEventListener(
      "scroll",
      () => {
        if (heroQueued) return;
        heroQueued = true;
        requestAnimationFrame(paintHero);
      },
      { passive: true }
    );
  }

  /* ------------------------------------------------------------- 6. 更多菜单 */
  const navMore = document.querySelector(".nav-more");
  if (navMore) {
    const trigger = navMore.querySelector(".nav-more-trigger");
    const panel = navMore.querySelector(".nav-more-panel");
    const items = Array.from(navMore.querySelectorAll(".nav-more-item"));
    let openTimer = null;
    let closeTimer = null;

    const isOpen = () => navMore.dataset.open === "1";

    function open() {
      clearTimeout(closeTimer);
      clearTimeout(openTimer);
      openTimer = setTimeout(() => {
        navMore.dataset.open = "1";
        if (trigger) trigger.setAttribute("aria-expanded", "true");
      }, 180);
    }
    function close(delay) {
      clearTimeout(openTimer);
      clearTimeout(closeTimer);
      closeTimer = setTimeout(() => {
        navMore.dataset.open = "0";
        if (trigger) trigger.setAttribute("aria-expanded", "false");
      }, delay);
    }

    // 延迟逻辑与几何容错：指针在触发点与面板之间时不关闭
    function inBridge(x, y) {
      if (!trigger || !panel) return false;
      const t = trigger.getBoundingClientRect();
      const p = panel.getBoundingClientRect();
      return x >= Math.min(t.left, p.left) - 8 && x <= Math.max(t.right, p.right) + 8 &&
             y >= t.top - 8 && y <= p.bottom + 8;
    }

    navMore.addEventListener("mouseenter", open);
    navMore.addEventListener("mouseleave", () => close(400));
    navMore.addEventListener("pointermove", (e) => {
      if (isOpen() && !inBridge(e.clientX, e.clientY)) close(120);
    });
    navMore.addEventListener("focusin", open);
    navMore.addEventListener("focusout", (e) => {
      if (!navMore.contains(e.relatedTarget)) close(400);
    });

    if (trigger) {
      trigger.addEventListener("click", (e) => {
        e.preventDefault();
        if (isOpen()) {
          clearTimeout(openTimer);
          clearTimeout(closeTimer);
          navMore.dataset.open = "0";
          trigger.setAttribute("aria-expanded", "false");
        } else {
          clearTimeout(openTimer);
          clearTimeout(closeTimer);
          navMore.dataset.open = "1";
          trigger.setAttribute("aria-expanded", "true");
        }
      });
    }
    items.forEach((it, i) => it.style.setProperty("--i", i));

    navMore.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && isOpen()) {
        navMore.dataset.open = "0";
        if (trigger) {
          trigger.setAttribute("aria-expanded", "false");
          trigger.focus();
        }
      }
    });

    // 菜单内的「复制邮箱」动作
    const copyInMenu = navMore.querySelector("[data-copy-email]");
    if (copyInMenu) {
      copyInMenu.addEventListener("click", () => {
        copyToClipboard("1306737664@qq.com");
        close(0);
      });
    }
  }

  /* ------------------------------------------ 7. 影像播放 / 存档 / 复制邮箱 */
  document.querySelectorAll(".cinema-play-overlay").forEach((overlay) => {
    const targetId = overlay.getAttribute("data-video-target");
    const videoEl = targetId ? document.getElementById(targetId) : null;
    if (!videoEl) return;
    overlay.addEventListener("click", () => {
      document.querySelectorAll(".cinema-video").forEach((other) => {
        if (other !== videoEl && !other.paused) other.pause();
      });
      videoEl.setAttribute("controls", "controls");
      overlay.classList.add("hidden");
      videoEl.play().catch(() => {});
    });
    videoEl.addEventListener("ended", () => {
      overlay.classList.remove("hidden");
      videoEl.removeAttribute("controls");
    });
  });

  const modal = document.getElementById("archive-modal");
  const modalTitle = document.getElementById("archive-modal-title");
  const modalVideo = document.getElementById("archive-modal-video");
  const modalClose = document.getElementById("archive-modal-close");

  // 抽屉式对话框：开时把焦点送进去、把背景设为 inert，关时焦点还给触发卡片
  let modalReturnFocus = null;
  const modalBackground = () => [document.getElementById("main"), document.querySelector("header.site-nav")].filter(Boolean);

  function openArchiveModal(src, title) {
    if (!modal || !modalVideo || !modalTitle) return;
    modalReturnFocus = document.activeElement;
    modalTitle.textContent = title || "历史样本预览";
    modalVideo.src = src;
    modal.classList.add("open");
    modal.setAttribute("aria-hidden", "false");
    modalBackground().forEach((el) => { el.inert = true; el.setAttribute("aria-hidden", "true"); });
    const hero = document.getElementById("hero-video");
    if (hero && !hero.paused) { hero.dataset.resume = "1"; hero.pause(); }
    // 面板靠 visibility 过渡显形：先强制一次样式刷新，再聚焦；
    // 另留一路 transitionend 与兜底定时器，避免 headless / 低帧率下 rAF 早于样式生效。
    const focusModal = () => {
      if (modalClose && document.activeElement !== modalClose) {
        modalClose.focus({ preventScroll: true });
      }
    };
    void modal.offsetHeight;
    focusModal();
    const onOpened = (e) => {
      if (e.propertyName !== "opacity") return;
      modal.removeEventListener("transitionend", onOpened);
      focusModal();
    };
    modal.addEventListener("transitionend", onOpened);
    setTimeout(focusModal, 140);
    modalVideo.play().catch(() => {});
  }
  function closeArchiveModal() {
    if (!modal || !modalVideo) return;
    modalVideo.pause();
    modalVideo.removeAttribute("src");
    modalVideo.load();
    modal.classList.remove("open");
    modal.setAttribute("aria-hidden", "true");
    modalBackground().forEach((el) => { el.inert = false; el.removeAttribute("aria-hidden"); });
    const hero = document.getElementById("hero-video");
    if (hero && hero.dataset.resume === "1") { hero.play().catch(() => {}); delete hero.dataset.resume; }
    if (modalReturnFocus && typeof modalReturnFocus.focus === "function") {
      modalReturnFocus.focus({ preventScroll: true });
    }
    modalReturnFocus = null;
  }

  document.querySelectorAll(".archive-card, .catalog-card").forEach((card) => {
    const src = card.getAttribute("data-clip-src");
    const title = card.getAttribute("data-clip-title");
    if (!src) return;
    card.addEventListener("click", () => openArchiveModal(src, title));
    card.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openArchiveModal(src, title);
      }
    });
  });

  if (modalClose) modalClose.addEventListener("click", closeArchiveModal);
  if (modal) {
    modal.addEventListener("keydown", (e) => {
      if (e.key !== "Tab") return;
      const focusables = [...modal.querySelectorAll('button, [href], video, [tabindex]:not([tabindex="-1"])')]
        .filter((el) => !el.disabled && el.offsetParent !== null);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault(); last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault(); first.focus();
      }
    });
  }
  if (modal) {
    modal.addEventListener("click", (e) => {
      if (e.target === modal) closeArchiveModal();
    });
  }
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && modal && modal.classList.contains("open")) closeArchiveModal();
  });

  const copyToast = document.getElementById("copy-toast");
  let toastTimer = null;
  async function copyToClipboard(email) {
    try {
      await navigator.clipboard.writeText(email);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = email;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    if (copyToast) {
      copyToast.classList.add("show");
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => copyToast.classList.remove("show"), 2600);
    }
  }
  const copyBtn = document.getElementById("copy-email-btn");
  if (copyBtn) copyBtn.addEventListener("click", () => copyToClipboard("1306737664@qq.com"));
})();


/* ============================================================================
   V5 · DOSSIER · 产品档案详情抽屉（2026-12-13v）
   版面只留一句主张，完整做法与事实放在这里，一次点击可达。
   与 archive-modal 共用同一套 open/close 语义：焦点送入、背景 inert、Esc 归还焦点。
   ========================================================================== */
(function () {
  "use strict";

  var DATA = {
    p01: {
      kicker: "01 · 已上线",
      title: "产品脑暴工作台",
      body: [
        "以 CTO、设计师、运营与真实用户四种视角并行推演同一份产品方案，四条线互相反驳而不是各说各话。个人开发者与产品经理在写代码之前就能撞到需求盲区，分支讨论收敛后自动整理成结构化 PRD 草案。",
        "难点不在生成观点，而在让四个视角真的冲突：每条发言都要引用其他人上一轮的结论，否则系统判定为无效输出。",
      ],
      facts: [
        "四个视角用 SSE 流式并行输出，同时说话而不是排队",
        "分支共识按「可执行 / 待验证 / 已否决」三档归档，直接落成 PRD 章节",
        "前端 Next.js，后端 FastAPI 编排多角色对话图",
        "线上地址 brainstorming.top",
      ],
    },
    p02: {
      kicker: "02 · 已上线",
      title: "全能研究 ScholarMind",
      body: [
        "把选题发现、文献分析与写作辅助串成一条链，CNKI、WoS、Scopus、PubMed 四个库在同一检索视图里对齐。已有 17 位高校同学用它跑综述与文本校对。",
        "跨库检索最容易出事的地方是同一篇文献以不同元数据重复出现，所以对齐层先做指纹再谈排序。",
      ],
      facts: [
        "跨库结果按 DOI 与标题指纹去重，避免重复混入综述",
        "文献卡片保留可追溯的原始链接，写作时引用不丢出处",
        "五 Agent 协作与十三 Agent 循环论文 Pipeline 共用同一套证据结构",
        "线上地址 quannengyanjiu.cn",
      ],
    },
    p03: {
      kicker: "03 · 已上线",
      title: "求职搭子 Job Agent",
      body: [
        "本地优先的求职与简历辅助桌面端，不调用外部 LLM，全部匹配走确定性本地规则。Chrome CDP 只用来做人工确认之后的人机协同，控制边界写死在流程里。",
        "设计取舍很明确：宁可少一点「智能」，也不要简历内容离开本机。",
      ],
      facts: [
        "47 位应届及在校同学在用",
        "A/B 实验：B 组已读率 62.5%，回复率 31.2%",
        "255 项契约测试，覆盖规则匹配与投递状态机",
        "简历改写结果不离开本机",
      ],
    },
    p04: {
      kicker: "04 · 本地工坊原型",
      title: "即创 Agent 工作台",
      body: [
        "本地可审计的小红书内容实验台，未公开发布。检索层用 SQLite FTS5 与 RRF 融合，生成之后、发布之前要过 11 项安全阻断规则。",
        "阻断规则不是关键词黑名单，而是按功效表述、绝对化用语、未证实承诺分层的判定器，命中即拦。",
      ],
      facts: [
        "2,175 条 RAG 切片、1,462 个标题节点",
        "10 次演练零重复输出",
        "11 项发布前阻断检查，覆盖夸大功效与绝对化用语",
        "仅本地脱敏演示，没有对外发布通道",
      ],
    },
    p05: {
      kicker: "05 · 本地工坊原型",
      title: "理财大师 Portfolio AI",
      body: [
        "多币种资产工作台。账本不可变，冲正靠触发器，任何一笔都能追溯到来源；估值按新鲜度分三档标注，过期数据不会被误当成实时价。",
        "刻意不接入 AI 理财预测——在这个场景里，可审计比「猜得准」重要。",
      ],
      facts: [
        "CONFIRMED / ESTIMATED / STALE 三档估值新鲜度",
        "不复式账本之外的写入路径一律拒绝",
        "不接入未经验证的 AI 理财预测",
        "全栈工程校验，不构成投资建议",
      ],
    },
    p06: {
      kicker: "06 · 交互与跨媒介",
      title: "黔境 · 大国工程志",
      body: [
        "基于贵州省「大国工程」田野调研与公开高程数据的三维时空档案，含喀斯特洼地中的中国天眼与深切河谷上的花江峡谷大桥，支持电影镜头漫游与分角色探索。",
        "镜头不是自动巡航，每条路径都按现场调研的观景点手工编排。",
      ],
      facts: [
        "地形按高程分级着色，读取公开 DEM 数据",
        "分角色探索：调研者、工程方、游客三种视角看到的信息不同",
        "镜头漫游路径手工编排，不做自动巡航",
        "部署于个人站点，源码公开于 GitHub",
      ],
    },
    p07: {
      kicker: "07 · 交互与跨媒介",
      title: "争议档案｜新闻学还能学吗？",
      body: [
        "把新闻传播教育争议的学术研究转成可交互叙事档案，基于 2,134 篇社媒笔记与 21,779 条有效评论，展开「四重错位、下游结算、可见性悖论」的实证推演。",
        "标题里的问号是作品名的一部分，不是设问句。",
      ],
      facts: [
        "开放数据实验室内嵌在页面里，可换条件重算",
        "每条结论都能点回原始样本",
        "样本规模 2,134 篇笔记 / 21,779 条有效评论",
        "配套论文与复现包公开于 GitHub",
      ],
    },
    p08: {
      kicker: "08 · 交互与跨媒介",
      title: "肉身审计局 The Flesh Audit",
      body: [
        "交互式剧情游戏，探讨系统如何记录与规训身体，包含三维夜街漫游、AI 问诊模拟与复核，以及症状、收益分配三条证据链分支。",
        "玩家要自己判断规则归属，游戏不给标准答案——给定答案就没有反身性了。",
      ],
      facts: [
        "三条分支对应三种不同的规训机制",
        "NPC 的判定依据对玩家可见，不在黑箱里行使权力",
        "三维夜街漫游与 AI 问诊模拟两套交互共用一套证据状态机",
        "部署于个人站点，可完整通关",
      ],
    },
  };

  var modal = document.getElementById("dossier-modal");
  if (!modal) return;
  var closeBtn = document.getElementById("dossier-close");
  var titleEl = document.getElementById("dossier-title");
  var kickerEl = document.getElementById("dossier-kicker");
  var bodyEl = document.getElementById("dossier-body");
  var factsEl = document.getElementById("dossier-facts");
  var returnFocus = null;

  function background() {
    return [
      document.getElementById("main"),
      document.querySelector("header.site-nav"),
    ].filter(Boolean);
  }

  function isOpen() {
    return modal.classList.contains("open");
  }

  function onKey(e) {
    if (e.key === "Escape" && isOpen()) {
      e.preventDefault();
      close();
      return;
    }
    if (e.key !== "Tab" || !isOpen()) return;
    var f = modal.querySelectorAll('button, [href], [tabindex]:not([tabindex="-1"])');
    if (!f.length) return;
    var first = f[0];
    var last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  function open(key, trigger) {
    var d = DATA[key];
    if (!d) return;
    returnFocus = trigger || document.activeElement;
    kickerEl.textContent = d.kicker;
    titleEl.textContent = d.title;
    bodyEl.innerHTML = "";
    d.body.forEach(function (t) {
      var p = document.createElement("p");
      p.textContent = t;
      bodyEl.appendChild(p);
    });
    factsEl.innerHTML = "";
    d.facts.forEach(function (t) {
      var li = document.createElement("li");
      li.textContent = t;
      factsEl.appendChild(li);
    });
    modal.classList.add("open");
    modal.setAttribute("aria-hidden", "false");
    background().forEach(function (el) {
      el.inert = true;
      el.setAttribute("aria-hidden", "true");
    });
    // visibility 过渡期间 focus() 会静默失败（元素仍被判为不可见），
    // 故同步强制布局后再试一次，并挂 transitionend 与定时器兜底。
    var focusModal = function () {
      try {
        closeBtn.focus({ preventScroll: true });
      } catch (err) {}
    };
    void modal.offsetHeight;
    focusModal();
    if (document.activeElement !== closeBtn) {
      var onOpen = function (ev) {
        if (ev.propertyName !== "opacity") return;
        modal.removeEventListener("transitionend", onOpen);
        focusModal();
      };
      modal.addEventListener("transitionend", onOpen);
      window.setTimeout(focusModal, 160);
    }
    document.addEventListener("keydown", onKey);
  }

  function close() {
    modal.classList.remove("open");
    modal.setAttribute("aria-hidden", "true");
    background().forEach(function (el) {
      el.inert = false;
      el.removeAttribute("aria-hidden");
    });
    document.removeEventListener("keydown", onKey);
    if (returnFocus && returnFocus.focus) {
      try {
        returnFocus.focus({ preventScroll: true });
      } catch (err) {}
    }
  }

  modal.addEventListener("click", function (e) {
    if (e.target === modal) close();
  });
  closeBtn.addEventListener("click", close);

  document.querySelectorAll("[data-dossier]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      open(btn.getAttribute("data-dossier"), btn);
    });
  });
})();


/* =====================================================================
   V5 · HERO MEDIA BOOT · 2026-12-15b
   背景循环片永远尝试起播（573KB，是这套版式的签名元素）。
   自动播放被浏览器拦下时，在首次用户手势、canplay、回到前台三种时机重试；
   任何失败都保留 17KB 静帧，不留黑块。右下角有明确的暂停/播放按钮
   （WCAG 2.2.2：自动播放且超过 5 秒的运动内容必须可暂停）。
   ===================================================================== */
(function () {
  var video = document.getElementById("hero-video");
  var toggle = document.getElementById("hero-media-toggle");
  if (!video) return;

  var userPaused = false;

  function paint(state) {
    video.dataset.mediaState = state;
    if (!toggle) return;
    var playing = state === "playing";
    var glyph = toggle.querySelector(".hero-media-toggle-glyph");
    var label = toggle.querySelector(".hero-media-toggle-label");
    if (glyph) glyph.textContent = playing ? "Ⅱ" : "▶";
    if (label) label.textContent = playing ? "暂停背景" : "播放背景";
    toggle.setAttribute("aria-label", playing ? "暂停背景影像" : "播放背景影像");
            toggle.setAttribute("aria-pressed", playing ? "true" : "false");
    toggle.dataset.state = playing ? "playing" : "paused";
  }

  function tryPlay() {
    if (userPaused) return;
    var p = video.play();
    if (p && typeof p.catch === "function") {
      p.catch(function () {
        if (!userPaused) paint("blocked");
      });
    }
  }

  video.addEventListener("playing", function () { paint("playing"); });
  video.addEventListener("pause", function () { if (!userPaused) paint("paused"); });
  video.addEventListener("error", function () { paint("failed"); });

  var src = video.getAttribute("data-src");
  if (src && !video.getAttribute("src")) {
    paint("loading");
    video.src = src;
    video.load();
  }

  // 首轮起播
  tryPlay();
  video.addEventListener("canplay", function () {
    if (video.paused && !userPaused) tryPlay();
  });

  // 被拦下时，用户第一次与页面交互就补一次（浏览器允许手势触发播放）
  function onFirstGesture() {
    if (!userPaused && video.paused) tryPlay();
  }
  ["pointerdown", "keydown", "touchstart"].forEach(function (ev) {
    window.addEventListener(ev, onFirstGesture, { once: true, passive: true });
  });

  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && video.paused && !userPaused) tryPlay();
  });

  // 手动静止/恢复
  if (toggle) {
    toggle.addEventListener("click", function () {
      if (video.paused) {
        userPaused = false;
        tryPlay();
      } else {
        userPaused = true;
        video.pause();
        paint("paused");
      }
    });
    paint(video.paused ? "paused" : "playing");
  }
})();

window.__v5Ready = true;
