/* Display only. Permissions stay with the service and its authenticated session. */
(() => {
  const labels = Object.freeze({
    free: "Free",
    pro_x1: "Pro ×1",
    pro_x2: "Pro ×2",
    pro_x5: "Pro ×5",
    max: "Max",
    super_admin: "Super Admin",
  });
  const clean = value => String(value ?? "").trim();
  const normalize = value => clean(value).toLowerCase().replace(/[ _-]*[×x]\s*(?=\d)/g, "_x").replace(/[ -]+/g, "_");
  const valid = id => Object.prototype.hasOwnProperty.call(labels, id);

  function planOf(user) {
    const role = normalize(typeof user === "string" ? user : user?.role);
    if (role === "super_admin" || user?.is_super_admin === true || user?.isSuperAdmin === true) return "super_admin";
    for (const value of [user?.plan, user?.policy?.plan, user?.plan_label, user?.policy?.plan_label]) {
      const id = normalize(value);
      if (valid(id)) return id;
    }
    if (valid(role)) return role;
    if (role === "admin" || user?.is_admin === true || user?.isAdmin === true) return "max";
    return role === "premium" || role === "pro" ? "pro_x1" : "free";
  }

  function sameAccount(a, b) {
    if (!a || !b) return false;
    let match = false;
    for (const [left, right] of [
      [clean(a.uid), clean(b.uid)],
      [clean(a.account_id || a.accountId), clean(b.account_id || b.accountId)],
      [clean(a.email).toLowerCase(), clean(b.email).toLowerCase()],
    ]) {
      if (!left || !right) continue;
      if (left !== right) return false;
      match = true;
    }
    return match;
  }

  function applyAvatar(element, user) {
    if (!element) return;
    const plan = user && planOf(user);
    if (!plan) element.removeAttribute("data-aulama-plan");
    else if (element.getAttribute("data-aulama-plan") !== plan) element.setAttribute("data-aulama-plan", plan);
  }

  window.AulamaMembership = Object.freeze({ planOf, label: user => labels[planOf(user)], sameAccount, applyAvatar });
})();

;/* Display only. Callers must pass the identity attached to the visible self-avatar. */
(() => {
  "use strict";
  const M = window.AulamaMembership;
  if (!M || window.AulamaMemberView) return;
  const ids = new Set(["free", "pro_x1", "pro_x2", "pro_x5", "max", "super_admin"]);

  function plan(user) {
    if (!user || user.authenticated === false || user.signed_in === false) return;
    if (![user.uid, user.email, user.account_id, user.accountId].some(
      value => typeof value === "string" && value.trim().length > 0
    )) return;
    const id = user.plan ?? user.policy?.plan;
    // A product subscription (notably XBoard's data.plan) is never an Aulama tier.
    if (ids.has(id)) return M.planOf(id);
    if (id == null && user.role === "super_admin") return M.planOf("super_admin");
  }
  function label(user) {
    const id = plan(user);
    return id ? M.label(id) : "";
  }
  function paint(avatar, user) {
    if (!avatar) return;
    const id = plan(user);
    M.applyAvatar(avatar, id || null);
    if (id) avatar.title = M.label(id);
    else avatar.removeAttribute("title");
  }

  // Only used for the authenticated Bus /profile response, never local demo profiles.
  // Keep an opaque per-object reference. No email, UID or result in browser storage.
  const busSessions = new WeakMap();
  function busAccount(account) {
    if (account && typeof account === "object" && (account.uid || account.email)) {
      busSessions.set(account, null);
    }
    return account;
  }
  function useBusPlan(React, account) {
    const [current, setCurrent] = React.useState(null);
    const valid = busSessions.has(account);
    const direct = valid && plan(account);
    React.useEffect(() => {
      if (!valid || direct) return;
      let active = true;
      let pending = busSessions.get(account);
      if (!pending) {
        pending = fetch("/hermes-auth/me", {
          credentials: "same-origin", cache: "no-store", redirect: "error"
        }).then(r => r.ok ? r.json() : null).then(me =>
          me && M.sameAccount(account, me) ? plan(me) : undefined
        ).catch(() => undefined);
        busSessions.set(account, pending);
      }
      pending.then(id => { if (active) setCurrent({ account, id }); });
      return () => { active = false; };
    }, [account, valid, direct]);
    return direct || (valid && current?.account === account ? current.id : undefined);
  }

  window.AulamaMemberView = Object.freeze({ plan, label, paint, busAccount, useBusPlan });
})();

;/* TransComic only has a home link. Keep its action and 'A' fallback. */
(() => {
  "use strict";
  const V = window.AulamaMemberView;
  const root = document.getElementById("root");
  if (!V || !root) return;
  const selector = '.app-topbar .topbar-actions > a.aulama-link[href="/"], .app-header .header-actions > a.aulama-link[href="/"]';
  let activeLink, pending, reset;
  function clear() {
    pending?.abort();
    pending = null;
    reset?.();
    reset = null;
    activeLink = null;
  }
  function photoURL(value) {
    if (typeof value !== "string" || !value) return "";
    if (/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(value)) return value;
    try {
      const parsed = new URL(value, location.origin);
      if (parsed.username || parsed.password) return "";
      if (parsed.origin === location.origin && /^\/(?![\/\\])/.test(value)) return parsed.href;
      if (parsed.protocol === "https:" && /^https:\/\//i.test(value)) return parsed.href;
    } catch { /* Invalid avatar, keep 'A'. */ }
    return "";
  }
  async function connect() {
    const link = root.querySelector(selector);
    if (link === activeLink) return;
    clear();
    if (!link) return;
    activeLink = link;
    const ticket = pending = new AbortController();
    try {
      const response = await fetch("/hermes-auth/me", {
        credentials: "same-origin", cache: "no-store", redirect: "error", signal: ticket.signal
      });
      if (!response.ok) return;
      const me = await response.json();
      if (!link.isConnected || ticket !== pending || !V.plan(me) || !(me.uid || me.email)) return;
      const name = V.label(me);
      const caption = link.getAttribute("aria-label") || "返回 Aulama";
      const title = link.getAttribute("title");
      const badge = document.createElement("small");
      badge.className = "aulama-service-plan comic-plan";
      badge.textContent = name;
      badge.setAttribute("aria-hidden", "true");
      link.before(badge);
      V.paint(link, me);
      link.title = caption + " · " + name;
      link.setAttribute("aria-label", link.title);
      const original = link.textContent;
      const photo = photoURL(me.photo_url || me.photoURL);
      if (photo) {
        const image = new Image();
        image.alt = "";
        image.referrerPolicy = "no-referrer";
        image.onload = () => {
          if (ticket === pending && link.isConnected) link.replaceChildren(image);
        };
        image.src = photo;
      }
      reset = () => {
        V.paint(link, null);
        link.textContent = original;
        link.setAttribute("aria-label", caption);
        if (title !== null) link.title = title;
        badge.remove();
      };
    } catch { /* No session or offline. Leave the original link untouched. */ }
  }
  // Only watch React's root mount/unmount, not library contents or reader pages.
  new MutationObserver(connect).observe(root, { childList: true });
  window.addEventListener("pagehide", clear);
  window.addEventListener("pageshow", event => { if (event.persisted) connect(); });
  window.addEventListener("storage", event => {
    if ([null,"aulama:profile-sync","aulama:home-account-cache","aulama:logout-at"].includes(event.key)) clear();
  });
  connect();
})();
