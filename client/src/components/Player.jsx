import { useCallback, useEffect, useRef, useState } from 'react';
import { streamUrl } from '../api.js';
import { clearProgress, formatClock, getProgress, saveProgress } from '../utils.js';
import { BackIcon, ReplayIcon } from './Icons.jsx';

/** Attende che l'aiutante del browser (service worker) sia attivo su questa pagina. */
async function serviceWorkerReady(waitMs = 4500) {
  if (!('serviceWorker' in navigator)) return false;
  if (navigator.serviceWorker.controller) return true;
  const timeout = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  navigator.serviceWorker.register('/sw.js').catch(() => {});
  await Promise.race([navigator.serviceWorker.ready, timeout(waitMs * 0.6)]);
  if (navigator.serviceWorker.controller) return true;
  await Promise.race([
    new Promise((resolve) => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true })),
    timeout(waitMs * 0.4),
  ]);
  return Boolean(navigator.serviceWorker.controller);
}

export default function Player({ video, onClose }) {
  const ref = useRef(null);
  const lastSave = useRef(0);
  const hideTimer = useRef(null);
  const [error, setError] = useState('');
  const [resumedAt, setResumedAt] = useState(null);
  const [chrome, setChrome] = useState(true);
  const [loading, setLoading] = useState(true);
  const [source, setSource] = useState(null); // { url, via }
  const resumeAt = useRef(null); // punto da cui ripartire dopo un rinnovo
  const retries = useRef(0);
  const hasPlayed = useRef(false); // il video è partito con il metodo attuale
  const [tech, setTech] = useState(null); // "Dettagli tecnici"
  const candidates = useRef([]); // metodi di accesso possibili, in ordine
  const methodIndex = useRef(0);
  const accessNote = useRef('');
  const swMissing = useRef(false); // l'account di servizio vede il file ma l'aiutante non è attivo

  const loadSource = useCallback(
    async ({ fresh = false } = {}) => {
      try {
        let [res, swReady] = await Promise.all([
          fetch(`/api/videos/${video.id}/source${fresh ? '?fresh=1' : ''}`),
          serviceWorkerReady(),
        ]);
        if (!res.ok) throw new Error(res.status === 401 ? 'sessione' : `errore ${res.status}`);
        const opts = await res.json();
        // Il file è leggibile solo con l'account di servizio: vale la pena aspettare l'aiutante più a lungo
        if (opts.token && !swReady) swReady = await serviceWorkerReady(8000);
        swMissing.current = Boolean(opts.token && !swReady);
        const list = [];
        if (opts.mode === 'proxy') list.push({ via: 'server', url: opts.url });
        else {
          if (opts.token && swReady) {
            list.push({
              via: 'account di servizio',
              url:
                `/gdrive-sw/${encodeURIComponent(opts.fileId)}?access_token=${encodeURIComponent(opts.token)}` +
                (opts.size ? `&size=${opts.size}` : '') +
                (opts.mimeType ? `&type=${encodeURIComponent(opts.mimeType)}` : ''),
            });
          }
          if (opts.keyUrl) list.push({ via: 'chiave API', url: opts.keyUrl });
          if (!list.length) list.push({ via: 'download diretto', url: opts.publicUrl });
        }
        candidates.current = list;
        accessNote.current = opts.serviceAccount ? `Account di servizio: ${opts.serviceAccount}` : '';
        methodIndex.current = Math.min(methodIndex.current, list.length - 1);
        setSource({ ...list[methodIndex.current], loadedAt: Date.now() });
      } catch (err) {
        setLoading(false);
        setError({
          title: err.message === 'sessione' ? 'Sessione scaduta' : 'Connessione non riuscita',
          text:
            err.message === 'sessione'
              ? 'Ricarica la pagina ed entra di nuovo con la password.'
              : 'Il server non risponde. Controlla la connessione o che il sito sia acceso, poi riprova.',
          details: [],
        });
      }
    },
    [video.id]
  );

  useEffect(() => {
    loadSource();
  }, [loadSource]);

  // Dopo un cambio o un rinnovo il browser deve ricaricare il video anche se l'indirizzo è identico
  useEffect(() => {
    if (source && retries.current > 0) ref.current?.load();
  }, [source]);

  const close = useCallback(() => {
    const el = ref.current;
    if (el && el.currentTime) saveProgress(video.id, el.currentTime, el.duration);
    onClose();
  }, [video.id, onClose]);

  const poke = useCallback(() => {
    setChrome(true);
    clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => {
      if (ref.current && !ref.current.paused) setChrome(false);
    }, 3000);
  }, []);

  useEffect(() => {
    document.body.classList.add('no-scroll');
    const onKey = (e) => {
      if (e.key === 'Escape' && !document.fullscreenElement) close();
      const el = ref.current;
      if (!el || e.target.tagName === 'INPUT') return;
      if (e.key === ' ' || e.key === 'k') {
        e.preventDefault();
        el.paused ? el.play() : el.pause();
      } else if (e.key === 'ArrowRight') el.currentTime += 10;
      else if (e.key === 'ArrowLeft') el.currentTime -= 10;
      else if (e.key === 'f') document.fullscreenElement ? document.exitFullscreen() : el.requestFullscreen?.();
      poke();
    };
    document.addEventListener('keydown', onKey);
    poke();
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.classList.remove('no-scroll');
      clearTimeout(hideTimer.current);
    };
  }, [close, poke]);

  function onLoadedMetadata() {
    const el = ref.current;
    hasPlayed.current = true; // il metodo di accesso funziona: in caso di errore si rinnova il permesso
    if (resumeAt.current !== null) {
      // Ripresa dopo il rinnovo automatico del permesso di Google
      el.currentTime = resumeAt.current;
      resumeAt.current = null;
      el.play().catch(() => {});
      return;
    }
    const p = getProgress(video.id);
    if (p && p.time > 5 && p.time < el.duration - 15) {
      el.currentTime = p.time;
      setResumedAt(p.time);
      setTimeout(() => setResumedAt(null), 6000);
    }
  }

  function onTimeUpdate() {
    const el = ref.current;
    const now = Date.now();
    if (now - lastSave.current > 4000) {
      lastSave.current = now;
      saveProgress(video.id, el.currentTime, el.duration);
    }
  }

  async function diagnose() {
    const mediaError = ref.current?.error;
    const code = mediaError ? ` (codice ${mediaError.code}${mediaError.message ? `: ${mediaError.message}` : ''})` : '';
    // In modalità diretta: chiede a Google un pezzetto del video e mostra la sua risposta esatta
    if (source && source.via !== 'server') {
      try {
        const res = await fetch(source.url, { headers: { Range: 'bytes=0-63' } });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          let reason = text.slice(0, 200);
          try {
            const e = JSON.parse(text).error;
            reason = [e.errors?.[0]?.reason || e.status, e.message].filter(Boolean).join(': ');
          } catch {
            /* risposta non JSON */
          }
          if (swMissing.current) {
            setError({
              title: 'Serve ricaricare la pagina',
              text:
                'Questo video si apre con l’account di servizio, che ha bisogno dell’aiutante del browser. ' +
                'L’aiutante si è appena installato e diventa attivo ricaricando la pagina.',
              details: [],
              reload: true,
            });
            return;
          }
          setError({
            title: 'Google ha rifiutato la richiesta del video',
            text: /quota/i.test(reason)
              ? 'Google ha raggiunto il limite giornaliero di download per questo video. Si sblocca da solo entro 24 ore.'
              : res.status === 404 || res.status === 403
                ? 'Probabilmente la cartella del video su Drive non è condivisa con l’account di servizio del sito ' +
                  '(l’indirizzo che finisce con .iam.gserviceaccount.com). Condividila come Visualizzatore e riprova.'
                : 'Riprova tra qualche minuto. Se l’errore resta, manda uno screenshot di questo messaggio.',
            details: [
              accessNote.current,
              `Metodi provati: ${candidates.current.slice(0, methodIndex.current + 1).map((c) => c.via).join(' → ')}`,
              `Ultimo: ${source.via || '?'} · risposta di Google: ${res.status}`,
              reason || '(nessun dettaglio)',
              code.trim(),
            ].filter(Boolean),
          });
          return;
        }
      } catch (err) {
        setError({
          title: 'Il browser non riesce a contattare Google',
          text:
            'La richiesta del video a Google è stata bloccata prima di partire (rete, estensione del browser ' +
            'o blocco degli annunci). Prova a disattivare eventuali blocchi o ad aprire il sito da un altro browser.',
          details: [`Accesso: ${source.via || '?'}`, err.message, code.trim()].filter(Boolean),
        });
        return;
      }
    }
    try {
      const res = await fetch(streamUrl(video), { headers: { Range: 'bytes=0-63' } });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError({
          title: 'Google Drive non ha consegnato il video',
          text:
            res.status === 401
              ? 'La sessione è scaduta: ricarica la pagina ed entra di nuovo.'
              : 'Il file non è scaricabile. Controlla che sia condiviso con “Chiunque abbia il link” e che il ' +
                'proprietario non abbia disattivato l’opzione per scaricare.',
          details: data.details || [data.error || `Errore ${res.status}`],
        });
        return;
      }
      const reader = res.body.getReader();
      const { value = new Uint8Array() } = await reader.read();
      reader.cancel().catch(() => {});
      const head = value.slice(0, 64);
      const brand = new TextDecoder().decode(head.slice(8, 12));
      const probe = await fetch(`/api/videos/${video.id}/probe`).then((r) => r.json()).catch(() => null);
      const isMov = brand === 'qt  ';
      if (source && source.via !== 'server' && probe?.verdict === 'ok') {
        setError({
          title: 'Google non ha consegnato il video al browser',
          text:
            'Il file è compatibile e il server riesce a leggerlo, ma il tuo browser non è riuscito a scaricarlo ' +
            'direttamente da Google. Riprova tra qualche minuto; se succede con tutti i video, segnalalo.',
          details: [`Video: ${probe.video?.name || '?'} · Audio: ${probe.audio?.name || '?'}${code}`],
        });
        return;
      }
      setError({
        title: 'Il browser non riesce a leggere questo video',
        text:
          'Il file arriva correttamente da Drive, ma il formato non è supportato da questo browser' +
          (isMov
            ? '. È un file .MOV, probabilmente registrato con iPhone in formato HEVC: prova ad aprirlo con Safari o con un altro dispositivo, oppure convertilo in MP4 (H.264) con HandBrake.'
            : '. Prova con un altro browser (Chrome, Safari) oppure convertilo in MP4 (H.264) con HandBrake.'),
        details: [
          `Tipo file: ${video.mimeType || 'sconosciuto'}${brand.trim() ? ` · formato “${brand.trim()}”` : ''}${code}`,
          ...(probe?.video ? [`Video: ${probe.video.name} (${probe.video.codec})`] : []),
          ...(probe?.audio ? [`Audio: ${probe.audio.name} (${probe.audio.codec})`] : []),
          ...(probe?.message ? [probe.message] : []),
          ...(res.status === 200 ? ['Il server ha ricevuto il file intero invece di una parte: lo streaming non supporta lo spostamento nel video.'] : []),
        ],
      });
    } catch {
      setError({
        title: 'Connessione non riuscita',
        text: 'Il server non risponde. Controlla la connessione o che il sito sia acceso, poi riprova.',
        details: [],
      });
    }
  }

  async function showTech() {
    const el = ref.current;
    const buffered = [];
    for (let i = 0; el && i < el.buffered.length; i++) {
      buffered.push(`${formatClock(el.buffered.start(i))}–${formatClock(el.buffered.end(i))}`);
    }
    const info = {
      browser: navigator.userAgent.match(/(Edg|OPR|Firefox|SamsungBrowser|CriOS|Chrome|Version)\/[\d.]+/g)?.pop() || navigator.userAgent.slice(0, 80),
      aiutante: navigator.serviceWorker?.controller ? 'attivo' : 'NON attivo',
      metodo: source?.via || '?',
      stato: el ? `pronto ${el.readyState}/4 · rete ${el.networkState} · ${el.paused ? 'in pausa' : 'in riproduzione'}` : '?',
      posizione: el ? `${formatClock(el.currentTime)} / ${formatClock(el.duration)}` : '?',
      caricato: buffered.join(', ') || 'niente',
      errore: el?.error ? `${el.error.code} ${el.error.message || ''}` : 'nessuno',
      richieste: [],
    };
    const sw = navigator.serviceWorker?.controller;
    if (sw) {
      info.richieste = await new Promise((resolve) => {
        const onMsg = (e) => {
          if (e.data?.type === 'sw-stats') {
            navigator.serviceWorker.removeEventListener('message', onMsg);
            resolve(e.data.stats);
          }
        };
        navigator.serviceWorker.addEventListener('message', onMsg);
        sw.postMessage('stats');
        setTimeout(() => resolve([]), 1500);
      });
    } else info.richieste = [{ detail: 'aiutante del browser non attivo su questa pagina' }];
    setTech(info);
  }

  function restart() {
    ref.current.currentTime = 0;
    clearProgress(video.id);
    setResumedAt(null);
  }

  return (
    <div className={`player ${chrome ? '' : 'player-idle'}`} onMouseMove={poke} onTouchStart={poke}>
      <video
        ref={ref}
        src={source?.url}
        controls
        autoPlay
        playsInline
        preload="auto"
        onLoadedMetadata={onLoadedMetadata}
        onTimeUpdate={onTimeUpdate}
        onWaiting={() => setLoading(true)}
        onPlaying={() => {
          setLoading(false);
          retries.current = 0;
          hasPlayed.current = true;
        }}
        onCanPlay={() => setLoading(false)}
        onPause={poke}
        onEnded={() => {
          clearProgress(video.id);
          setChrome(true);
        }}
        onError={() => {
          const el = ref.current;
          if (!source?.url || retries.current >= 4) {
            if (!source?.url) return;
          } else if (hasPlayed.current) {
            // Era partito: probabilmente il permesso è scaduto durante la visione. Ne chiede uno nuovo.
            retries.current += 1;
            hasPlayed.current = false;
            resumeAt.current = el?.currentTime > 0 ? el.currentTime : null;
            setLoading(true);
            loadSource({ fresh: true });
            return;
          } else if (methodIndex.current < candidates.current.length - 1) {
            // Non è mai partito con questo metodo: prova il successivo
            retries.current += 1;
            methodIndex.current += 1;
            setLoading(true);
            setSource({ ...candidates.current[methodIndex.current], loadedAt: Date.now() });
            return;
          }
          setLoading(false);
          setError({ title: 'Controllo in corso…', text: 'Sto cercando di capire perché il video non parte.', details: [] });
          diagnose();
        }}
      />

      <div className="player-top">
        <button className="icon-btn player-back" onClick={close} aria-label="Torna indietro">
          <BackIcon width={30} height={30} />
        </button>
        <div className="player-title">
          <span className="muted">Stai guardando</span>
          <strong>
            {video.title} <span className="muted">· {video.year}</span>
          </strong>
        </div>
      </div>

      {loading && !error && <div className="spinner" aria-label="Caricamento" />}

      <button className="btn btn-glass btn-sm player-tech-btn" onClick={() => (tech ? setTech(null) : showTech())}>
        {tech ? 'Chiudi dettagli' : 'Dettagli tecnici'}
      </button>
      {tech && (
        <div className="player-tech">
          <div>Browser: {tech.browser} · aiutante: {tech.aiutante}</div>
          <div>Metodo: {tech.metodo}</div>
          <div>Stato: {tech.stato}</div>
          <div>Posizione: {tech.posizione}</div>
          <div>Caricato: {tech.caricato}</div>
          <div>Errore video: {tech.errore}</div>
          <div>Ultime richieste a Google:</div>
          <ul>
            {tech.richieste.length === 0 && <li>nessuna</li>}
            {tech.richieste.map((r, i) => (
              <li key={i}>
                {[
                  r.at,
                  r.range && `byte ${r.range}${r.total ? `/${r.total}` : ''}`,
                  r.status && `esito ${r.status}`,
                  r.ms && `risposta in ${r.ms} ms`,
                  r.received && `${r.received}${r.done ? ' (completo)' : ''}`,
                  r.speed && `velocità ${r.speed}`,
                  r.detail,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </li>
            ))}
          </ul>
          <button className="btn btn-light btn-sm" onClick={showTech}>
            Aggiorna
          </button>
        </div>
      )}

      {resumedAt !== null && (
        <div className="player-toast">
          Ripreso da {formatClock(resumedAt)}
          <button className="btn btn-glass btn-sm" onClick={restart}>
            <ReplayIcon width={16} height={16} /> Ricomincia
          </button>
        </div>
      )}

      {error && (
        <div className="player-error">
          <h3>{error.title}</h3>
          <p>{error.text}</p>
          {error.details?.length > 0 && (
            <ul className="player-error-details">
              {error.details.map((d) => (
                <li key={d}>{d}</li>
              ))}
            </ul>
          )}
          <div className="player-error-actions">
            {error.reload && (
              <button
                className="btn btn-primary"
                onClick={() => {
                  try {
                    sessionStorage.setItem('archivio:autoplay', video.id);
                  } catch {
                    /* memoria non disponibile */
                  }
                  window.location.reload();
                }}
              >
                Ricarica e riproduci
              </button>
            )}
            <button className="btn btn-light" onClick={close}>
              Torna all'archivio
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
