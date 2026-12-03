/* ==========================================================================
   V4 Motion Choreography, Frosted-Glass Interaction & Documentary Playback
   ========================================================================== */
(function () {
  "use strict";

  const nav = document.getElementById("site-nav");
  const navItems = Array.from(document.querySelectorAll(".nav-item"));
  const sections = ["products", "workbench", "cinema", "interactive", "profile", "contact"]
    .map((id) => document.getElementById(id))
    .filter(Boolean);

  // 1. Navbar frosted-glass transition on scroll & active nav highlight
  function updateNav() {
    if (!nav) return;
    if (window.scrollY > 48) {
      nav.classList.add("scrolled");
    } else {
      nav.classList.remove("scrolled");
    }

    const scrollMid = window.scrollY + window.innerHeight * 0.35;
    let activeId = "";
    for (const sec of sections) {
      const top = sec.getBoundingClientRect().top + window.scrollY;
      if (scrollMid >= top) {
        activeId = sec.id;
      }
    }
    // 本地工坊是 ACT I 的续页，导航仍归属「产品实践」
    const navTarget = activeId === "workbench" ? "products" : activeId;
    navItems.forEach((link) => {
      const href = link.getAttribute("href") || "";
      const isActive = activeId !== "" && href === `#${navTarget}`;
      link.classList.toggle("active", isActive);
      if (isActive) {
        link.setAttribute("aria-current", "true");
      } else {
        link.removeAttribute("aria-current");
      }
    });
  }
  window.addEventListener("scroll", updateNav, { passive: true });
  updateNav();

  // 2. Scroll Reveal Choreography
  const revealEls = document.querySelectorAll(".reveal");
  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add("visible");
            io.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.08, rootMargin: "0px 0px -40px 0px" }
    );
    revealEls.forEach((el) => io.observe(el));
  } else {
    revealEls.forEach((el) => el.classList.add("visible"));
  }

  // 3. Subtle Hero Cinema Parallax (restrained 18px depth drift)
  const heroVideo = document.getElementById("hero-video");
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (heroVideo && !reducedMotion) {
    window.addEventListener(
      "scroll",
      () => {
        const y = Math.min(window.scrollY, window.innerHeight);
        const shift = (y / Math.max(window.innerHeight, 1)) * 18;
        heroVideo.style.transform = `scale(1.03) translate3d(0, ${shift.toFixed(1)}px, 0)`;
      },
      { passive: true }
    );
  }

  // 4. Inline Documentary Playback with Native Controls on Demand
  document.querySelectorAll(".cinema-play-overlay").forEach((overlay) => {
    const targetId = overlay.getAttribute("data-video-target");
    const videoEl = targetId ? document.getElementById(targetId) : null;
    if (!videoEl) return;

    overlay.addEventListener("click", () => {
      // Pause other inline documentary if playing
      document.querySelectorAll(".cinema-video").forEach((other) => {
        if (other !== videoEl && !other.paused) {
          other.pause();
        }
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

  // 5. 35mm Historical Archive Modal Playback
  const modal = document.getElementById("archive-modal");
  const modalTitle = document.getElementById("archive-modal-title");
  const modalVideo = document.getElementById("archive-modal-video");
  const modalClose = document.getElementById("archive-modal-close");

  function openArchiveModal(src, title) {
    if (!modal || !modalVideo || !modalTitle) return;
    modalTitle.textContent = title || "历史样本预览";
    modalVideo.src = src;
    modal.classList.add("open");
    modal.setAttribute("aria-hidden", "false");
    modalVideo.play().catch(() => {});
  }

  function closeArchiveModal() {
    if (!modal || !modalVideo) return;
    modalVideo.pause();
    modalVideo.removeAttribute("src");
    modalVideo.load();
    modal.classList.remove("open");
    modal.setAttribute("aria-hidden", "true");
  }

  document.querySelectorAll(".archive-card").forEach((card) => {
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
    modal.addEventListener("click", (e) => {
      if (e.target === modal) closeArchiveModal();
    });
  }
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && modal && modal.classList.contains("open")) {
      closeArchiveModal();
    }
  });

  // 6. Copy Email Button + Pearl-Glass Toast
  const copyBtn = document.getElementById("copy-email-btn");
  const copyToast = document.getElementById("copy-toast");
  let toastTimer = null;

  if (copyBtn) {
    copyBtn.addEventListener("click", async () => {
      const email = "1306737664@qq.com";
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
    });
  }
})();
