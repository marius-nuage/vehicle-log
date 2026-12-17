// Changer ce numéro à chaque modification d'un fichier de l'application :
// c'est ce qui force les téléphones à télécharger la nouvelle version.
// Cache distinct de l'application en service : les deux versions cohabitent sur le même site.
const VERSION_CACHE = 'logistique-test-v10';

const FICHIERS_APPLICATION = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './admin.js',
  './carburant.js',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './banniere.webp'
];

self.addEventListener('install', (event) => {
  // GitHub Pages autorise 10 minutes de cache HTTP : sans « reload », une nouvelle version pourrait enregistrer d'anciens fichiers.
  const requetes = FICHIERS_APPLICATION.map((fichier) => new Request(fichier, { cache: 'reload' }));
  event.waitUntil(caches.open(VERSION_CACHE).then((cache) => cache.addAll(requetes)));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cles) =>
      // L'application en service et la version de test partagent le site : chacune ne supprime que ses propres caches.
      Promise.all(cles.filter((cle) => cle.startsWith('logistique-test-') && cle !== VERSION_CACHE).map((cle) => caches.delete(cle)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  // Seuls les fichiers de l'application passent par le cache, jamais les envois vers Apps Script.
  if (new URL(event.request.url).origin !== self.location.origin) return;

  event.respondWith(
    caches.match(event.request, { ignoreSearch: true })
      .then((enCache) => enCache || fetch(event.request))
  );
});
