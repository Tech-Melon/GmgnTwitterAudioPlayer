/**
 * GMGN 推特监控「回到顶部」按钮（辅助功能，默认开启，系统设置可关）
 * - 不用 MutationObserver / 定时器：document 捕获阶段监听 scroll（scroll 不冒泡但可捕获），
 *   只认 [data-testid="x-tracker-root"] 内的 Virtuoso 滚动容器；不滚动时零开销
 * - 按钮首次需要时才创建，挂在滚动容器父节点里（absolute），面板拖动/缩放跟随
 * - 回顶用 scrollTop = 0：Virtuoso 会在平滑滚动中重测条目高度把滚动打断（实测停在半路）
 */
(function (root, factory) {
    const api = factory();
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    root.GmgnScrollTop = api;
    if (typeof document !== 'undefined' && typeof chrome !== 'undefined' && chrome.storage) {
        api.boot();
    }
})(typeof globalThis !== 'undefined' ? globalThis : self, function () {
    'use strict';
    const STORAGE_KEY = 'enableScrollTopButton';
    const ROOT_SELECTOR = '[data-testid="x-tracker-root"]';
    const SCROLLER_SELECTOR = '[data-virtuoso-scroller="true"]';
    const BTN_CLASS = 'gtap-scroll-top-btn';
    const VISIBLE_CLASS = 'gtap-visible';
    const STYLE_ID = 'gtap-scroll-top-style';
    const MIN_SHOW_PX = 400;
    const HIDE_PX = 200;

    let enabled = false;
    let listening = false;
    let rafId = 0;
    let pendingScroller = null;
    let buttons = new WeakMap();

    function isEnabledValue(value) {
        return value !== false;
    }

    // 滞回：下滑超过一屏才显示，回到 HIDE_PX 以内才隐藏，避免临界点闪烁
    function nextVisible(scrollTop, clientHeight, visible) {
        if (visible) return scrollTop > HIDE_PX;
        return scrollTop > Math.max(Number(clientHeight) || 0, MIN_SHOW_PX);
    }

    function ensureStyle() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
.${BTN_CLASS}{position:absolute;right:16px;bottom:16px;z-index:20;display:flex;align-items:center;justify-content:center;width:48px;height:32px;padding:0;margin:0;border:1px solid rgba(0,0,0,.08);border-radius:16px;background:#fff;color:#1d9bf0;box-shadow:0 4px 14px rgba(0,0,0,.18);cursor:pointer;opacity:0;pointer-events:none;transform:translateY(6px);transition:opacity .18s ease,transform .18s ease}
.${BTN_CLASS}.${VISIBLE_CLASS}{opacity:1;pointer-events:auto;transform:none}
.${BTN_CLASS}:hover{background:#eef6ff}
.${BTN_CLASS} svg{width:18px;height:18px;display:block}`;
        (document.head || document.documentElement).appendChild(style);
    }

    function createButton(scroller) {
        const host = scroller.parentElement;
        if (!host) return null;
        ensureStyle();
        if (getComputedStyle(host).position === 'static') {
            host.style.position = 'relative';
            host.dataset.gtapPositioned = '1';
        }
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = BTN_CLASS;
        btn.title = '回到顶部';
        btn.setAttribute('aria-label', '回到顶部');
        btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5"/><path d="M5 12l7-7 7 7"/></svg>';
        btn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            scroller.scrollTop = 0;
        });
        host.appendChild(btn);
        buttons.set(scroller, btn);
        return btn;
    }

    function update(scroller) {
        if (!enabled || !scroller.isConnected) return;
        let btn = buttons.get(scroller);
        if (btn && !btn.isConnected) btn = null;
        const visible = !!btn && btn.classList.contains(VISIBLE_CLASS);
        const want = nextVisible(scroller.scrollTop, scroller.clientHeight, visible);
        if (want === visible) return;
        if (!btn) btn = createButton(scroller);
        if (btn) btn.classList.toggle(VISIBLE_CLASS, want);
    }

    function onScroll(event) {
        const target = event.target;
        if (!target || typeof target.matches !== 'function') return;
        if (!target.matches(SCROLLER_SELECTOR) || !target.closest(ROOT_SELECTOR)) return;
        pendingScroller = target;
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
            rafId = 0;
            const scroller = pendingScroller;
            pendingScroller = null;
            if (scroller) update(scroller);
        });
    }

    function removeAll() {
        document.querySelectorAll(`.${BTN_CLASS}`).forEach((btn) => {
            const host = btn.parentElement;
            btn.remove();
            if (host && host.dataset.gtapPositioned === '1') {
                host.style.position = '';
                delete host.dataset.gtapPositioned;
            }
        });
        const style = document.getElementById(STYLE_ID);
        if (style) style.remove();
        buttons = new WeakMap();
    }

    function setEnabled(value) {
        enabled = isEnabledValue(value);
        if (enabled && !listening) {
            document.addEventListener('scroll', onScroll, { capture: true, passive: true });
            listening = true;
        } else if (!enabled && listening) {
            document.removeEventListener('scroll', onScroll, { capture: true });
            listening = false;
            if (rafId) cancelAnimationFrame(rafId);
            rafId = 0;
            pendingScroller = null;
            removeAll();
        }
    }

    function boot() {
        const host = String(location.hostname || '').toLowerCase();
        if (host !== 'gmgn.ai' && !host.endsWith('.gmgn.ai')) return;
        try {
            chrome.storage.local.get([STORAGE_KEY], (result) => {
                if (chrome.runtime.lastError) return;
                setEnabled(result && result[STORAGE_KEY]);
            });
            chrome.storage.onChanged.addListener((changes, namespace) => {
                if (namespace === 'local' && STORAGE_KEY in changes) {
                    setEnabled(changes[STORAGE_KEY].newValue);
                }
            });
        } catch (error) {
            // 扩展重载后旧上下文失效，静默放弃
        }
    }

    return { STORAGE_KEY, isEnabledValue, nextVisible, setEnabled, boot };
});
