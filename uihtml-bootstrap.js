"use strict";
(() => {
  // src/panels/uihtmlBootstrap.ts
  function installUiHtmlBootstrap(options = {}) {
    var _a, _b;
    const view = (_a = options.self) != null ? _a : window;
    const host = (_b = options.parent) != null ? _b : view.parent;
    const doc = view.document;
    const isInlinePage = view.location.protocol === "about:" && view.location.pathname === "srcdoc";
    const listeners = {};
    let currentData = null;
    let revision = 0;
    let applying = false;
    let ready = false;
    let timeoutId = 0;
    function post(message) {
      host.postMessage(message, "*");
    }
    let badge = null;
    let badgeOnReady = null;
    function status(text) {
      if (!badge) {
        badge = doc.createElement("div");
        badge.style.cssText = "position:fixed;left:8px;bottom:8px;z-index:2147483647;padding:5px 9px;background:#5b1a1a;color:#ffdede;border-radius:4px;font:12px/1.4 ui-monospace,monospace";
        if (doc.body) {
          doc.body.appendChild(badge);
        } else {
          badgeOnReady = () => {
            if (badge) {
              doc.body.appendChild(badge);
            }
          };
          view.addEventListener("DOMContentLoaded", badgeOnReady);
        }
      }
      badge.textContent = "uihtml: " + text;
    }
    function clearStatus() {
      if (badge) {
        badge.remove();
        badge = null;
      }
    }
    function dispatch(name, detail) {
      const handlers = listeners[name];
      if (!handlers) {
        return;
      }
      const args = { Source: htmlComponent, Data: detail };
      for (let i = 0; i < handlers.length; i++) {
        try {
          handlers[i](args);
        } catch (err) {
          console.error('uihtml: listener for "%s" failed', name, err);
        }
      }
    }
    const htmlComponent = {
      get Data() {
        return currentData;
      },
      set Data(value) {
        currentData = value;
        if (applying) {
          return;
        }
        post({ __uihtml: "data", value });
      },
      addEventListener(name, handler) {
        if (!listeners[name]) {
          listeners[name] = [];
        }
        listeners[name].push(handler);
      },
      removeEventListener(name, handler) {
        const handlers = listeners[name];
        if (!handlers) {
          return;
        }
        const index = handlers.indexOf(handler);
        if (index >= 0) {
          handlers.splice(index, 1);
        }
      },
      sendEventToNelson(name, data) {
        post({ __uihtml: "event", name, data });
      }
    };
    function onMessage(event) {
      var _a2, _b2, _c;
      if (event.source !== view.parent) {
        return;
      }
      if (!isInlinePage && event.origin && event.origin !== "null" && event.origin !== view.location.origin) {
        return;
      }
      const message = event.data;
      if (!message || typeof message !== "object") {
        return;
      }
      if (message.__uihtml === "apply") {
        if (((_a2 = message.revision) != null ? _a2 : 0) <= revision) {
          return;
        }
        revision = (_b2 = message.revision) != null ? _b2 : 0;
        applying = true;
        try {
          currentData = message.value;
          if (ready) {
            dispatch("DataChanged", currentData);
          }
        } finally {
          applying = false;
        }
      } else if (message.__uihtml === "event") {
        dispatch(message.name, message.data);
      } else if (message.__uihtml === "init") {
        revision = (_c = message.revision) != null ? _c : 0;
        applying = true;
        try {
          currentData = message.value;
        } finally {
          applying = false;
        }
        ready = true;
        const setup = view.setup;
        if (typeof setup === "function") {
          clearStatus();
          setup(htmlComponent);
        } else {
          status("this page defines no setup(htmlComponent) function");
        }
      }
    }
    view.addEventListener("message", onMessage);
    function announce() {
      post({ __uihtml: "ready" });
      timeoutId = view.setTimeout(() => {
        if (!ready) status("bridge loaded, waiting for the engine");
      }, 3e3);
    }
    if (doc.readyState === "loading") {
      doc.addEventListener("DOMContentLoaded", announce, { once: true });
    } else {
      announce();
    }
    return () => {
      doc.removeEventListener("DOMContentLoaded", announce);
      view.removeEventListener("message", onMessage);
      if (badgeOnReady) {
        view.removeEventListener("DOMContentLoaded", badgeOnReady);
        badgeOnReady = null;
      }
      if (timeoutId !== 0) {
        view.clearTimeout(timeoutId);
        timeoutId = 0;
      }
      clearStatus();
    };
  }

  // src/panels/uihtmlBootstrap.entry.ts
  installUiHtmlBootstrap();
})();
