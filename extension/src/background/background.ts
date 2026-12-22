// HumanUp ATS - service worker
// Quand un profil LinkedIn est visité, le content script envoie sa photo. Si ce
// profil est déjà un candidat de l'ATS sans photo hébergée, l'ATS la télécharge
// et la garde (les liens LinkedIn expirent). Rien n'est créé : seuls les candidats
// existants sont mis à jour.

const API_BASE_URL = 'https://ats.propium.co/api/v1';

async function storedToken(): Promise<string | null> {
  const s = await chrome.storage.session.get('accessToken');
  return (s.accessToken as string) || null;
}

// Session ouverte dans l'ATS (cookie de rafraîchissement) → nouveau jeton sans se reconnecter.
async function refreshToken(): Promise<string | null> {
  try {
    const res = await fetch(`${API_BASE_URL}/auth/refresh`, { method: 'POST', credentials: 'include' });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.accessToken) return null;
    await chrome.storage.session.set({ accessToken: data.accessToken });
    return data.accessToken as string;
  } catch {
    return null;
  }
}

async function post(path: string, body: unknown, token: string): Promise<Response> {
  return fetch(`${API_BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

// Un même profil n'est envoyé qu'une fois par session du navigateur.
const seen = new Set<string>();

// Appel à l'ATS au nom de la personne connectée ; null si elle ne l'est pas.
async function postAuth(path: string, body: unknown): Promise<{ res: Response; token: string } | null> {
  let token = (await storedToken()) ?? (await refreshToken());
  if (!token) return null;
  let res = await post(path, body, token);
  if (res.status === 401) {
    token = await refreshToken();
    if (!token) return null;
    res = await post(path, body, token);
  }
  return { res, token };
}

async function profileSeen(linkedinUrl: string, photoUrl: string): Promise<void> {
  if (seen.has(linkedinUrl)) return;
  const r = await postAuth('/candidats/photo-linkedin', { linkedinUrl, photoUrl });
  if (!r) return; // pas connecté à l'ATS : on ne fait rien
  const { res, token } = r;
  if (!res.ok) return;
  seen.add(linkedinUrl);
  // Le serveur n'a pas pu récupérer l'image : on l'envoie depuis le navigateur.
  const data = await res.json().catch(() => null);
  if (data?.needsUpload && data.candidatId) await uploadPhoto(data.candidatId, photoUrl, token);
}

async function uploadPhoto(candidatId: string, photoUrl: string, token: string): Promise<void> {
  const img = await fetch(photoUrl);
  if (!img.ok) return;
  const blob = await img.blob();
  if (!/^image\/(jpeg|png|webp)$/.test(blob.type) || blob.size > 5 * 1024 * 1024) return;
  const fd = new FormData();
  fd.append('file', blob, 'photo.jpg');
  await fetch(`${API_BASE_URL}/candidats/${candidatId}/photo`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: fd });
}

// ─── Prises de contact et réponses LinkedIn ─────────────────────────────
// LinkedIn accepte une invitation ou un message → le content script dit à qui → l'ATS prévient Blue,
// qui passe le profil en « Contacted ». Une réponse vue dans une conversation ouverte le passe en « Replied ».
// On ne regarde que l'adresse et le résultat de l'envoi, jamais le contenu.

type Contact = { kind?: 'replied'; linkedinIds: string[]; at: string };
const QUEUE_MAX_AGE = 30 * 24 * 3600 * 1000;

const isInvite = (url: string) =>
  /voyagerRelationshipsDashMemberRelationships\?.*action=verifyQuotaAndCreate/.test(url) || /sduiid=[\w.]*addaAddConnection/i.test(url);
const isMessage = (url: string) => /voyagerMessagingDashMessengerMessages\?.*action=createMessage/.test(url);

chrome.webRequest.onCompleted.addListener(
  (d) => {
    if (d.method !== 'POST' || d.tabId < 0 || d.statusCode < 200 || d.statusCode >= 300) return;
    const kind = isInvite(d.url) ? 'invite' : isMessage(d.url) ? 'message' : null;
    if (kind) chrome.tabs.sendMessage(d.tabId, { type: 'LINKEDIN_SENT', kind }).catch(() => undefined);
  },
  { urls: ['https://www.linkedin.com/voyager/api/*', 'https://www.linkedin.com/flagship-web/*'] },
);

// File d'attente : rien n'est perdu si la personne n'est pas connectée à l'ATS ou si le réseau coupe.
let flushing: Promise<void> = Promise.resolve();
function flushContacts(add?: Contact): Promise<void> {
  flushing = flushing.then(async () => {
    const s = await chrome.storage.local.get('blueContacts');
    let queue = [...((s.blueContacts as Contact[]) ?? []), ...(add ? [add] : [])]
      .filter((c) => Date.now() - Date.parse(c.at) < QUEUE_MAX_AGE);
    await chrome.storage.local.set({ blueContacts: queue });
    while (queue.length) {
      const r = await postAuth('/integrations/blue/contact', queue[0]);
      // 400 : demande refusée pour de bon, la renvoyer n'y changerait rien
      if (!r || (!r.res.ok && r.res.status !== 400)) return;
      queue = queue.slice(1);
      await chrome.storage.local.set({ blueContacts: queue });
    }
  }).catch(() => undefined);
  return flushing;
}
// Chaque réponse part une seule fois, même si la conversation est rouverte.
let replying: Promise<void> = Promise.resolve();
function replySeen(id: string, at: number): Promise<void> {
  replying = replying.then(async () => {
    const s = await chrome.storage.local.get('blueReplies');
    const known = Object.fromEntries(Object.entries((s.blueReplies as Record<string, number>) ?? {}).filter(([, t]) => Date.now() - t < QUEUE_MAX_AGE));
    if (at <= (known[id] ?? 0)) return;
    await chrome.storage.local.set({ blueReplies: { ...known, [id]: at } });
    void flushContacts({ kind: 'replied', linkedinIds: [id], at: new Date(at).toISOString() });
  }).catch(() => undefined);
  return replying;
}
chrome.runtime.onStartup.addListener(() => void flushContacts());

chrome.runtime.onMessage.addListener((message: { type?: string; linkedinUrl?: string; photoUrl?: string; linkedinIds?: string[]; at?: number }) => {
  if (message?.type === 'LINKEDIN_CONTACT' && message.linkedinIds?.length) {
    void flushContacts({ linkedinIds: message.linkedinIds, at: new Date().toISOString() });
  }
  if (message?.type === 'LINKEDIN_REPLY' && message.linkedinIds?.[0] && message.at) {
    void replySeen(message.linkedinIds[0], message.at);
  }
  if (message?.type === 'PROFILE_SEEN' && message.linkedinUrl && message.photoUrl) {
    void profileSeen(message.linkedinUrl, message.photoUrl).catch(() => undefined);
  }
  return false;
});
