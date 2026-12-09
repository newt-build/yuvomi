// @ts-nocheck - Qualifikations-Harness: synthetische Fixtures und HTTP-Handles, kein Produktionspfad.
/**
 * Modul: Fixture-Upstream fuer die Image-Qualifikation (AG-52, item 42)
 * Zweck: Ein synthetisches AgentOS, das im Qualifikationslauf die
 *        Logopedia-API spielt. Es liefert EINE vertragsgueltige Sitzung fuer
 *        den heutigen Europe/Rome-Tag, speichert Fortschritte im Speicher und
 *        protokolliert jede Anfrage (Pfad, Methode, Query, Authorization),
 *        damit der Lauf beweisen kann, dass History nie abgefragt und der
 *        Dienst-Token nur serverseitig benutzt wird.
 *
 * KEINE echten Daten, keine Aussenwelt: der Server lauscht nur auf der
 * Loopback-Adresse des Runners und wird nach dem Lauf beendet.
 *
 * Benutzung: `node test/qual/logopedia-image-upstream.mjs [port]`; druckt
 * `READY <port>` und schreibt bei SIGTERM die Aufzeichnung als JSON.
 * Alternativ als Modul: `startFixtureUpstream({ port })`.
 */
import http from 'node:http';

const TR_DR_WORDS = [
  'treno', 'drago', 'trucco', 'trono', 'tromba', 'tratta', 'drupa', 'drappo', 'tribù', 'truciolo',
  'dritto', 'trifoglio', 'trave', 'dromedario', 'tram', 'dritta', 'trota', 'drone', 'truppa', 'trivella',
];

const normalizeWord = (text) => text
  .trim().normalize('NFKC').toLowerCase().normalize('NFD')
  .replace(/\p{M}/gu, '').replace(/[^a-z']/g, '');

export const SESSION_ID = 'sess-image-qual-1';
export const SERVICE_TOKEN = process.env.QUAL_UPSTREAM_TOKEN || 'qual-fixture-service-token-0123456789';

function word(index) {
  return {
    id: `word.${String(index).padStart(2, '0')}`,
    text: TR_DR_WORDS[index],
    normalization: normalizeWord(TR_DR_WORDS[index]),
    focus: 'tr_dr',
    subgroup: 'gruppo_consonantico',
    difficulty: 'easy',
    ageRange: { min: 5, max: 9 },
    reviewState: 'approved',
    origin: 'seed.catalog.v1',
    version: 'v1',
  };
}

function exercise(overrides = {}) {
  return {
    id: 'exercise.warmup.comandi',
    phase: 1,
    name: 'Lista di Comandi',
    description: 'Segui i comandi uno alla volta.',
    instruction: 'Tocca il naso, poi applaudi.',
    mode: 'instruction',
    targetSeconds: 180,
    recommendedRepetitions: 5,
    safetyConstraints: 'Nessun oggetto in bocca.',
    active: true,
    catalogVersion: 'v1',
    ...overrides,
  };
}

function story() {
  return {
    schemaVersion: 'road-games.story.v1',
    storyId: 'story.leo.stella',
    version: 'v1',
    title: 'Leo e la stella',
    language: 'it',
    ageRange: { min: 6, max: 8 },
    rightsClass: 'product_safe_original',
    lifecycle: 'published',
    origin: 'curated',
    estimatedSeconds: 240,
    segments: [
      { number: 1, title: 'La partenza', text: 'Leo il gattino esce di casa.', estimatedSeconds: 90, requiredFocus: 'tr_dr' },
      { number: 2, title: 'La stella', text: 'Leo trova la sua stella.', estimatedSeconds: 70, requiredFocus: 'tr_dr' },
    ],
    questions: [
      {
        id: 'story.q1', order: 1, prompt: 'Cosa cerca Leo?', type: 'comprehension', segmentNumber: 1,
        options: ['La palla', 'La stella', 'La luna'],
        feedbackPerOption: ['Non questa volta.', 'Sì, la stella!', 'Quasi!'],
        preferredOptionIndexes: [1],
      },
      {
        id: 'story.q2', order: 2, prompt: 'Come si sente Leo?', type: 'empathy', segmentNumber: 2,
        options: ['Triste', 'Contento', 'Assonnato'],
        feedbackPerOption: ['Non credo.', 'Sì, è contento!', 'Forse più tardi.'],
        preferredOptionIndexes: [1],
      },
      {
        id: 'story.q3', order: 3, prompt: 'Cosa farai domani?', type: 'autonomy',
        options: ['Guardare la stella', 'Non so', 'Riposo'],
        feedbackPerOption: ['Che bella idea!', 'Va bene anche così.', 'Anche riposare è giusto.'],
        preferredOptionIndexes: [0],
      },
    ],
    topics: [],
  };
}

/** Die synthetische Sitzung fuer einen Tag. */
export function sessionFor(plannedDate) {
  return {
    schemaVersion: 'logopedia.daily-session.v1',
    sessionId: SESSION_ID,
    plannedDate,
    focus: 'tr_dr',
    status: 'scheduled',
    estimatedDurationMinutes: 15,
    stages: [
      { kind: 'instruction', phase: 1, title: 'Riscaldamento', instruction: 'Segui i comandi.', estimatedSeconds: 180, exercise: exercise() },
      { kind: 'timer', phase: 2, title: 'Vibrazione', instruction: 'Ripeti le sillabe.', estimatedSeconds: 180, exercise: exercise({ id: 'exercise.phase2.motore', phase: 2, name: 'Suono del Motore', mode: 'timer' }) },
      { kind: 'word_list', phase: 3, title: 'Precisione', instruction: 'Ripeti ogni parola 3-5 volte con attenzione.', estimatedSeconds: 300, words: Array.from({ length: 20 }, (_, index) => word(index)) },
      { kind: 'story', phase: 5, title: 'La storia del giorno', instruction: 'Leggi e rispondi.', estimatedSeconds: 240, targetFocus: 'tr_dr', story: story() },
    ],
    planVersion: 'v1',
  };
}

/**
 * Startet den Fixture-Upstream. Er lauscht NUR auf Loopback: der Container
 * laeuft in der Qualifikation mit `--network host`, sein 127.0.0.1 ist also
 * dasselbe Loopback wie das des Runners - kein Interface im Netz. `requests`
 * sammelt jede Anfrage fuer die Zusicherungen des Laufs.
 */
export function startFixtureUpstream({ port = 9099 } = {}) {
  const progress = new Map();
  const requests = [];
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date());

  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://fixture');
    requests.push({
      method: request.method,
      path: url.pathname,
      query: url.search,
      authorization: request.headers.authorization ?? null,
      contentType: request.headers['content-type'] ?? null,
    });
    const json = (status, body) => {
      const payload = `${JSON.stringify(body)}\n`;
      response.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      response.end(payload);
    };
    if (request.headers.authorization !== `Bearer ${SERVICE_TOKEN}`) return json(401, { error: 'no token' });

    if (url.pathname === '/logopedia/session/today') {
      if (url.searchParams.get('date') !== today) return json(404, { error: 'not found' });
      return json(200, sessionFor(today));
    }
    const progressMatch = /^\/logopedia\/sessions\/([^/]+)\/progress$/.exec(url.pathname);
    if (progressMatch && request.method === 'GET') {
      const stored = progress.get(progressMatch[1]);
      return stored ? json(200, stored) : json(404, { error: 'no progress' });
    }
    if (progressMatch && request.method === 'POST') {
      let raw = '';
      request.on('data', (chunk) => { raw += chunk; });
      request.on('end', () => {
        try {
          const body = JSON.parse(raw);
          progress.set(progressMatch[1], body);
          json(200, body);
        } catch {
          json(400, { error: 'invalid json' });
        }
      });
      return undefined;
    }
    const completeMatch = /^\/logopedia\/sessions\/([^/]+)\/complete$/.exec(url.pathname);
    if (completeMatch && request.method === 'POST') {
      let raw = '';
      request.on('data', (chunk) => { raw += chunk; });
      request.on('end', () => {
        try {
          const body = JSON.parse(raw);
          progress.set(completeMatch[1], body);
          json(200, body);
        } catch {
          json(400, { error: 'invalid json' });
        }
      });
      return undefined;
    }
    if (url.pathname === '/logopedia/sessions') return json(200, { sessions: [] });
    if (url.pathname.startsWith('/logopedia/sessions/')) return json(404, { error: 'not found' });
    return json(404, { error: 'unknown path' });
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        today,
        requests,
        progress,
        close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(() => done(undefined)); }),
      });
    });
  });
}

const invokedDirectly = process.argv[1] && process.argv[1].endsWith('logopedia-image-upstream.mjs');
if (invokedDirectly) {
  const upstream = await startFixtureUpstream({ port: Number(process.argv[2] || 9099) });
  process.stdout.write(`READY ${upstream.port}\n`);
  const stop = async () => {
    process.stdout.write(`${JSON.stringify({ today: upstream.today, requests: upstream.requests })}\n`);
    await upstream.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
