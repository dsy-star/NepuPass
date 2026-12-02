/* Parallel UI shell. This file owns presentation only; legacy app.js remains untouched. */
(function () {
  'use strict';

  const pages = {
    schedule: {
      title: '课表',
      render: () => `
        <div class="ui-stack">
          <article class="ui-card ui-card--hero">
            <div>
              <h2>本周课程</h2>
              <p>新 UI 只负责呈现，课表数据将从现有业务适配层接入。</p>
            </div>
            <div class="ui-kpi" data-slot="schedule-count">${pageData('schedule')?.count ?? '--'}</div>
            <div class="ui-meta">门课程 · 由适配层提供</div>
          </article>
          <article class="ui-card">
            <div class="ui-row"><span class="ui-status ui-status--ok"></span><div class="ui-row-main"><div class="ui-row-title">业务迁移边界已建立</div><div class="ui-row-sub">保留旧课表算法，后续只替换渲染出口</div></div></div>
            <div class="ui-row"><span class="ui-status"></span><div class="ui-row-main"><div class="ui-row-title">玻璃材质只用于浮层</div><div class="ui-row-sub">内容卡片保持高可读性的半透明面</div></div></div>
          </article>
        </div>`,
    },
    study: {
      title: '学习',
      render: () => `
        <div class="ui-stack">
          <article class="ui-card ui-card--hero"><div><h2>学习中心</h2><p>考试、成绩与学习通入口将按现有业务能力逐项迁移。</p></div><div class="ui-kpi">--</div><div class="ui-meta">待办事项 · 业务适配接口待接入</div></article>
          <article class="ui-card"><div class="ui-row"><span class="ui-status"></span><div class="ui-row-main"><div class="ui-row-title">页面组件已准备</div><div class="ui-row-sub">状态、空态、加载态沿用同一套契约</div></div></div></article>
        </div>`,
    },
    campus: {
      title: '校园',
      render: () => `
        <div class="ui-stack"><article class="ui-card ui-card--hero"><div><h2>校园服务</h2><p>校园公告、空教室与校历将统一迁移到这里。</p></div><div class="ui-kpi">⌂</div><div class="ui-meta">校园信息 · 业务适配接口待接入</div></article><article class="ui-card"><div class="ui-row"><span class="ui-status"></span><div class="ui-row-main"><div class="ui-row-title">校园入口</div><div class="ui-row-sub">保留原有服务能力，逐项接入新展示层</div></div></div></article></div>`,
    },
    services: {
      title: '功能',
      render: () => `
        <div class="ui-stack"><article class="ui-card ui-card--hero"><div><h2>功能中心</h2><p>常用工具、提醒和系统能力集中在这里。</p></div><div class="ui-kpi">⋮</div><div class="ui-meta">功能入口 · 业务适配接口待接入</div></article><article class="ui-card"><div class="ui-row"><span class="ui-status"></span><div class="ui-row-main"><div class="ui-row-title">功能模块</div><div class="ui-row-sub">后续按使用频率和场景组织入口</div></div></div></article></div>`,
    },
    me: {
      title: '我的',
      render: () => `
        <div class="ui-stack"><article class="ui-card ui-card--hero"><div><h2>个人中心</h2><p>账号、设置、权限和原生能力从适配层接入。</p></div><div class="ui-kpi">◎</div><div class="ui-meta">本地状态 · 业务适配接口待接入</div></article><article class="ui-card"><div class="ui-row"><span class="ui-status"></span><div class="ui-row-main"><div class="ui-row-title">旧 UI 仍保持可用</div><div class="ui-row-sub">当前入口没有被替换</div></div></div></article></div>`,
    },
  };

  const app = document.getElementById('ui-next-app');
  const content = document.getElementById('ui-content');
  const title = document.getElementById('ui-page-title');
  const dataSource = window.DongyouNextData;
  let currentPage = 'schedule';

  function snapshot() {
    return dataSource ? dataSource.read() : null;
  }

  function pageData(pageName) {
    const data = snapshot();
    return data && data[pageName] ? data[pageName] : null;
  }

  function render(pageName) {
    const page = pages[pageName] || pages.schedule;
    currentPage = pageName in pages ? pageName : 'schedule';
    title.textContent = page.title;
    content.innerHTML = page.render();
    app.querySelectorAll('[data-page]').forEach((button) => {
      const active = button.dataset.page === currentPage;
      button.classList.toggle('is-active', active);
      if (active) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
  }

  function refresh() {
    render(currentPage);
  }

  let swipeStartX = null;
  let swipeStartY = null;

  content.addEventListener('touchstart', (event) => {
    const touch = event.changedTouches[0];
    swipeStartX = touch.clientX;
    swipeStartY = touch.clientY;
  }, { passive: true });

  content.addEventListener('touchend', (event) => {
    if (swipeStartX === null || swipeStartY === null) return;
    const touch = event.changedTouches[0];
    const dx = touch.clientX - swipeStartX;
    const dy = touch.clientY - swipeStartY;
    swipeStartX = null;
    swipeStartY = null;
    if (Math.abs(dx) < 48 || Math.abs(dx) <= Math.abs(dy)) return;
    const pageNames = Object.keys(pages);
    const nextIndex = pageNames.indexOf(currentPage) + (dx < 0 ? 1 : -1);
    if (nextIndex >= 0 && nextIndex < pageNames.length) render(pageNames[nextIndex]);
  }, { passive: true });

  app.addEventListener('click', (event) => {
    const pageButton = event.target.closest('[data-page]');
    if (pageButton) render(pageButton.dataset.page);
    if (event.target.closest('[data-action="refresh"]')) refresh();
  });

  // Future adapter entry point. It deliberately reads existing state without owning it.
  const api = Object.freeze({
    render,
    refresh,
    getCurrentPage: () => currentPage,
    pages: Object.freeze(Object.keys(pages)),
  });

  window.DongyouNextUI = api;
  if (dataSource) dataSource.subscribe(() => render(currentPage));
  render(currentPage);
}());
