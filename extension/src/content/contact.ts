// HumanUp ATS - à qui part l'invitation ou le message LinkedIn
// Au clic (ou à la touche Entrée), on retient la personne visée. Quand LinkedIn confirme l'envoi
// (vu par le service worker), on transmet seulement son identifiant. Si on n'est pas sûr de la
// personne (conversation de groupe, page inconnue), on ne transmet rien.
// Quand une conversation est ouverte et que l'autre personne a répondu, on transmet son identifiant
// et la date de sa réponse. Le texte des messages n'est jamais lu.

(() => {
  type Target = { ids: string[]; at: number };
  const INVITE_TTL = 5 * 60_000; // le temps d'écrire une note
  const MESSAGE_TTL = 60_000;
  let invite: Target | null = null;
  let message: Target | null = null;

  const slugOf = (href: string | null): string | null => {
    const m = href?.match(/\/in\/([^/?#]+)/);
    if (!m) return null;
    try { return decodeURIComponent(m[1]); } catch { return m[1]; }
  };
  const vanityOf = (href: string | null): string | null => {
    if (!href?.includes('custom-invite')) return null;
    try { return new URL(href, location.href).searchParams.get('vanityName'); } catch { return null; }
  };
  const links = (root: ParentNode) =>
    [...new Set([...root.querySelectorAll('a[href*="/in/"]')].map((a) => slugOf(a.getAttribute('href'))).filter((x): x is string => !!x))];
  const uniq = (list: (string | null | undefined)[]) => [...new Set(list.filter((x): x is string => !!x))];

  /** Bouton « Se connecter » : le numéro de membre ou le nom public y est écrit, quelle que soit la langue. */
  function inviteIds(path: Element[]): string[] {
    for (const el of path.slice(0, 8)) {
      const member = el.getAttribute('componentkey')?.match(/invitation:urn:li:member:(\d+)/)?.[1];
      const vanity = vanityOf(el.getAttribute('href'));
      if (member || vanity) return uniq([member && `member:${member}`, vanity]);
    }
    // ancienne présentation du profil : seul le libellé du bouton le dit
    const button = path.slice(0, 5).find((el) => /^(invite|inviter|invitez)\s/i.test(el.getAttribute('aria-label') ?? ''));
    if (!button) return [];
    const name = button.getAttribute('aria-label')!.toLowerCase();
    const page = pagePerson();
    return page && name.includes(page.name) ? [page.slug] : [];
  }

  /** Profil ouvert dans la page : nom public de l'adresse, nom affiché dans le titre. */
  function pagePerson(): { slug: string; name: string } | null {
    try {
      const top = window.top ?? window;
      const slug = slugOf(top.location.pathname);
      const name = top.document.title.replace(/^\(\d+\+?\)\s*/, '').split(' | ')[0].trim().toLowerCase();
      return slug && name ? { slug, name } : null;
    } catch {
      return null;
    }
  }

  /** Conversation : l'autre personne, jamais soi ; rien pour un groupe. */
  function messageIds(path: Element[]): string[] {
    const convo = path.find((el) => el.matches('.msg-convo-wrapper, .msg-overlay-conversation-bubble, .msg-thread'));
    if (!convo) return [];
    const others = uniq([...convo.querySelectorAll('.msg-s-event-listitem--other')].flatMap((el) => links(el)));
    if (others.length) return others.length === 1 ? others : [];
    const card = uniq([...convo.querySelectorAll('[class*="profile-card"]')].flatMap((el) => links(el)));
    if (card.length) return card.length === 1 ? card : [];
    // premier message, écrit depuis un profil : l'en-tête doit porter le même nom que la page
    const page = pagePerson();
    const header = convo.querySelector('[class*="bubble-header"], header')?.textContent?.toLowerCase() ?? '';
    return page && header.includes(page.name) ? [page.slug] : [];
  }

  /** Date d'un message, écrite dans son identifiant : elle ne dépend pas de la langue de la page. */
  function sentAt(item: Element): number {
    const urn = item.getAttribute('data-event-urn') ?? item.closest('[data-event-urn]')?.getAttribute('data-event-urn');
    const code = urn?.match(/,2-([\w+/-]{20})/)?.[1];
    if (!code) return 0;
    try { return Number(atob(code.replace(/-/g, '+').replace(/_/g, '/')).match(/^\d{13}/)?.[0] ?? 0); } catch { return 0; }
  }

  const REPLY_MAX_AGE = 30 * 24 * 3600 * 1000;
  const reported = new Map<string, number>();

  function reportReplies(): void {
    if (document.visibilityState !== 'visible') return;
    const roots: ParentNode[] = [document];
    const outlet = document.querySelector('#interop-outlet')?.shadowRoot;
    if (outlet) roots.push(outlet);
    const convos = new Set(roots.flatMap((r) => [...r.querySelectorAll('.msg-s-event-listitem--other')])
      .map((el) => el.closest('.msg-convo-wrapper, .msg-overlay-conversation-bubble, .msg-thread')).filter((x): x is Element => !!x));
    for (const convo of convos) {
      const received = [...convo.querySelectorAll('.msg-s-event-listitem--other')];
      const who = uniq(received.flatMap((el) => links(el)));
      if (who.length !== 1) continue; // groupe ou personne inconnue
      const at = Math.max(...received.map(sentAt));
      if (at <= (reported.get(who[0]) ?? 0) || Date.now() - at > REPLY_MAX_AGE) continue;
      reported.set(who[0], at);
      chrome.runtime.sendMessage({ type: 'LINKEDIN_REPLY', linkedinIds: who, at }).catch(() => undefined);
    }
  }
  setInterval(() => { try { reportReplies(); } catch { /* page en cours de changement */ } }, 3000);

  const elements = (e: Event) => e.composedPath().filter((x): x is Element => x instanceof Element);
  const target = (ids: string[]): Target | null => (ids.length ? { ids, at: Date.now() } : null);

  window.addEventListener('click', (e) => {
    const path = elements(e);
    if (path.some((el) => el.matches('.msg-form__send-button, .msg-form__send-btn'))) {
      message = target(messageIds(path));
      return;
    }
    const inDialog = path.some((el) => el.matches('[role="dialog"], dialog'));
    if (path.some((el) => el.matches('.artdeco-modal__dismiss'))) invite = null; // fenêtre fermée sans envoyer
    const ids = inviteIds(path);
    if (ids.length) invite = target(ids);
    else if (!inDialog) invite = null; // passé à autre chose
  }, true);

  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    const path = elements(e);
    if (path.some((el) => el.matches('.msg-form, [class*="msg-form__contenteditable"]'))) message = target(messageIds(path));
  }, true);

  chrome.runtime.onMessage.addListener((m: { type?: string; kind?: string }) => {
    if (m?.type !== 'LINKEDIN_SENT') return false;
    const isInvite = m.kind === 'invite';
    const vanity = isInvite ? vanityOf(location.href) : null;
    const t = vanity ? target([vanity]) : isInvite ? invite : message;
    if (isInvite) invite = null; else message = null;
    if (t && Date.now() - t.at < (isInvite ? INVITE_TTL : MESSAGE_TTL)) {
      chrome.runtime.sendMessage({ type: 'LINKEDIN_CONTACT', linkedinIds: t.ids }).catch(() => undefined);
    }
    return false;
  });
})();
