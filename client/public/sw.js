/*
 * Aiutante del browser (service worker) per la riproduzione dei video.
 *
 * Il player chiede /gdrive-sw/<idFile>?access_token=…&size=…&type=…: questa richiesta non
 * lascia il dispositivo. Qui viene trasformata in una richiesta a Google Drive con il permesso
 * nell'intestazione "Authorization" (l'unico modo che Google accetta per i download).
 * Il video arriva direttamente da Google, senza passare dal server del sito.
 *
 * Il video viene chiesto a pezzi da 8 MB e le informazioni sulla posizione nel file
 * (Content-Range) vengono scritte qui, così il browser può avanzare e saltare liberamente.
 */
const DRIVE = 'https://www.googleapis.com/drive/v3/files/';
const CHUNK = 8 * 1024 * 1024;
const stats = []; // ultime richieste, per i "Dettagli tecnici" del player

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('message', (event) => {
  if (event.data === 'stats') event.source?.postMessage({ type: 'sw-stats', stats: stats.slice(-12) });
});

function record(entry) {
  const item = { at: new Date().toLocaleTimeString(), ...entry };
  stats.push(item);
  if (stats.length > 50) stats.shift();
  return item;
}

/**
 * Passa i dati del pezzo al player misurandone la velocità (Mbit/s).
 * Se il player abbandona il pezzo (per esempio dopo un salto), interrompe subito
 * il download da Google, così non rallenta il pezzo nuovo.
 */
function measured(body, item, abort) {
  const t0 = Date.now();
  let bytes = 0;
  const reader = body.getReader();
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          item.done = true;
          controller.close();
          return;
        }
        bytes += value.byteLength;
        const s = (Date.now() - t0) / 1000;
        if (s > 0.5) item.speed = `${((bytes * 8) / s / 1e6).toFixed(1)} Mbit/s`;
        item.received = `${(bytes / 1e6).toFixed(1)} MB in ${s.toFixed(1)} s`;
        controller.enqueue(value);
      } catch (err) {
        item.detail = `interrotto: ${err.message}`;
        controller.error(err);
      }
    },
    cancel() {
      item.detail = 'abbandonato dal player (salto)';
      reader.cancel().catch(() => {});
      abort.abort();
    },
  });
}

function jsonError(status, message) {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function handle(request, url) {
  const fileId = decodeURIComponent(url.pathname.slice('/gdrive-sw/'.length));
  const token = url.searchParams.get('access_token');
  const size = Number(url.searchParams.get('size')) || null;
  const type = url.searchParams.get('type') || 'video/mp4';

  const m = /^bytes=(\d+)-(\d*)$/.exec((request.headers.get('range') || 'bytes=0-').trim());
  const start = m ? Number(m[1]) : 0;
  let end = m && m[2] !== '' ? Number(m[2]) : start + CHUNK - 1;
  end = Math.min(end, start + CHUNK - 1);
  if (size) {
    if (start >= size) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    }
    end = Math.min(end, size - 1);
  }

  const t0 = Date.now();
  const abort = new AbortController();
  let upstream;
  try {
    upstream = await fetch(
      `${DRIVE}${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true&acknowledgeAbuse=true`,
      {
        headers: { Authorization: `Bearer ${token}`, Range: `bytes=${start}-${end}` },
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
        signal: abort.signal,
      }
    );
  } catch (err) {
    record({ range: `${start}-${end}`, status: 'errore di rete', detail: err.message });
    return jsonError(502, `Richiesta a Google non riuscita: ${err.message}`);
  }

  if (upstream.status !== 206 && upstream.status !== 200) {
    const text = await upstream.text().catch(() => '');
    record({ range: `${start}-${end}`, status: upstream.status, detail: text.slice(0, 160), ms: Date.now() - t0 });
    return new Response(text, { status: upstream.status, headers: { 'Content-Type': 'application/json' } });
  }

  // Lunghezza effettiva del pezzo (Content-Length è sempre leggibile); se manca, si usa quella richiesta
  const length = Number(upstream.headers.get('content-length')) || end - start + 1;
  const realEnd = start + length - 1;
  const total = size || '*';
  const item = record({ range: `${start}-${realEnd}`, status: upstream.status, ms: Date.now() - t0, total });

  if (upstream.status === 200 && start > 0) {
    // Google ha ignorato la richiesta di un pezzo: si passa la risposta così com'è
    return upstream;
  }
  return new Response(measured(upstream.body, item, abort), {
    status: 206,
    headers: {
      'Content-Type': type.startsWith('video/') ? type.replace('quicktime', 'mp4') : 'video/mp4',
      'Content-Length': String(length),
      'Content-Range': `bytes ${start}-${realEnd}/${total}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    },
  });
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith('/gdrive-sw/')) return;
  event.respondWith(handle(event.request, url));
});
