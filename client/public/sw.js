/*
 * Aiutante del browser (service worker) per la riproduzione dei video.
 * Il player chiede /gdrive-sw/<idFile>?access_token=…: questa richiesta non lascia il
 * dispositivo, qui viene trasformata in una richiesta a Google Drive con il permesso
 * nell'intestazione "Authorization" (l'unico modo che Google accetta per i download).
 * Il video arriva direttamente da Google, senza passare dal server del sito.
 */
const DRIVE = 'https://www.googleapis.com/drive/v3/files/';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith('/gdrive-sw/')) return;

  const fileId = decodeURIComponent(url.pathname.slice('/gdrive-sw/'.length));
  const token = url.searchParams.get('access_token');
  const headers = { Authorization: `Bearer ${token}` };
  const range = event.request.headers.get('range');
  if (range) headers.Range = range;

  event.respondWith(
    fetch(`${DRIVE}${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true&acknowledgeAbuse=true`, {
      headers,
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
    }).catch(
      (err) =>
        new Response(JSON.stringify({ error: { message: `Richiesta a Google non riuscita: ${err.message}` } }), {
          status: 502,
          headers: { 'Content-Type': 'application/json' },
        })
    )
  );
});
