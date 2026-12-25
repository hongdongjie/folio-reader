(function () {
  var payload = window.__FOLIO_NOTICE__ || {};
  var theme = payload.theme === "light" ? "light" : "sugar";
  var outcome =
    payload.outcome === "completed" ||
    payload.outcome === "partial" ||
    payload.outcome === "failed" ||
    payload.outcome === "background"
      ? payload.outcome
      : "failed";

  document.documentElement.dataset.theme = theme;

  var card = document.getElementById("notice-card");
  var iconEl = document.getElementById("notice-icon");
  var titleEl = document.getElementById("notice-title");
  var bookEl = document.getElementById("notice-book");
  var detailEl = document.getElementById("notice-detail");
  var scopeEl = document.getElementById("notice-scope");
  var ctaEl = document.getElementById("notice-cta");
  var closeEl = document.getElementById("notice-close");

  if (card) {
    card.dataset.outcome = outcome;
  }

  function makeIcon(kind) {
    var ns = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(ns, "svg");
    svg.setAttribute("width", "13");
    svg.setAttribute("height", "13");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2.2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");

    function path(d) {
      var p = document.createElementNS(ns, "path");
      p.setAttribute("d", d);
      svg.appendChild(p);
    }

    function circle(cx, cy, r) {
      var c = document.createElementNS(ns, "circle");
      c.setAttribute("cx", String(cx));
      c.setAttribute("cy", String(cy));
      c.setAttribute("r", String(r));
      svg.appendChild(c);
    }

    if (kind === "completed") {
      circle(12, 12, 9);
      path("m9 12 2 2 4-4");
    } else if (kind === "background") {
      circle(12, 12, 9);
      path("M12 7v5l3 2");
    } else if (kind === "partial") {
      path("M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z");
      path("M12 9v4");
      path("M12 17h.01");
    } else {
      circle(12, 12, 9);
      path("M12 8v4");
      path("M12 16h.01");
    }
    return svg;
  }

  if (iconEl) {
    iconEl.textContent = "";
    iconEl.appendChild(makeIcon(outcome));
  }

  if (titleEl) {
    titleEl.textContent =
      payload.title ||
      (outcome === "completed"
        ? "总结已完成"
        : outcome === "background"
          ? "Folio 已转入后台继续总结"
          : outcome === "partial"
            ? "部分批次完成"
            : "总结失败");
  }

  var bookName = typeof payload.bookTitle === "string" && payload.bookTitle.trim() ? payload.bookTitle.trim() : "未命名书籍";
  if (bookEl) {
    var alreadyWrapped = bookName.indexOf("《") === 0 || bookName.indexOf("本书") >= 0;
    bookEl.textContent = alreadyWrapped ? bookName : "《" + bookName + "》";
    bookEl.title = bookName;
  }

  if (detailEl) {
    detailEl.textContent =
      payload.detail ||
      (outcome === "completed"
        ? "已校验入库，可以返回查看总结。"
        : outcome === "partial"
          ? "部分批次已入库，另有批次未通过或剩余，请返回查看。"
          : "请返回生成页查看报错原因并重试。");
  }

  if (scopeEl) {
    scopeEl.textContent = payload.scopeLabel || "章节总结";
  }

  if (ctaEl) {
    ctaEl.textContent =
      payload.actionLabel || (outcome === "completed" ? "查看总结" : "查看原因");
  }

  function trigger(path) {
    window.location.href = "http://folio-notice.local" + path;
  }

  if (closeEl) {
    closeEl.addEventListener("click", function (ev) {
      ev.stopPropagation();
      trigger("/dismiss");
    });
  }

  if (ctaEl) {
    ctaEl.addEventListener("click", function (ev) {
      ev.stopPropagation();
      trigger("/open");
    });
  }

  if (card) {
    card.addEventListener("click", function () {
      trigger("/open");
    });
  }

  window.addEventListener("keydown", function (ev) {
    if (ev.key === "Escape") {
      ev.preventDefault();
      trigger("/dismiss");
    }
  });

  var baseMs = typeof payload.autoCloseMs === "number" && payload.autoCloseMs > 0 ? payload.autoCloseMs : 12000;
  var remainingMs = baseMs;
  var deadline = Date.now() + remainingMs;
  var timer = null;
  var paused = false;

  function startTimer(ms) {
    if (timer) clearTimeout(timer);
    remainingMs = Math.max(0, ms);
    deadline = Date.now() + remainingMs;
    timer = setTimeout(function () {
      trigger("/dismiss");
    }, remainingMs);
  }

  function pauseTimer() {
    if (paused) return;
    paused = true;
    remainingMs = Math.max(0, deadline - Date.now());
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function resumeTimer() {
    if (!paused) return;
    paused = false;
    startTimer(Math.max(remainingMs, 1800));
  }

  if (card) {
    card.addEventListener("mouseenter", pauseTimer);
    card.addEventListener("mouseleave", resumeTimer);
    card.addEventListener("focusin", pauseTimer);
    card.addEventListener("focusout", resumeTimer);
  }

  startTimer(baseMs);
})();
