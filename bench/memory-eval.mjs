#!/usr/bin/env node
// How well structured memory's recall finds the right fact, on a small fixed set of questions.
//
//   node bench/memory-eval.mjs [--dist <package dir>] [--noise 300] [--budget low,mid]
//     [--rerank] [--verbose]
//
// --rerank adds the local reranker. Uses the local embedding model (no key, downloaded once) and the in-memory store. The facts are
// written by a scripted "extraction model", so the numbers measure recall, not a language model.
// Compare two builds by pointing --dist at each. Every question names the one fact that answers it;
// hit@k is how often it is among the first k, MRR the mean of 1/position.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? fallback : process.argv[at + 1];
};
const dist = resolve(arg('dist', 'packages/adonis'), 'dist/src/memory/index.js');
const memory = await import(pathToFileURL(dist).href);
const { InMemoryMemoryStore, MemoryService, resolveMemoryEmbeddings } = memory;

const NOW = new Date('2026-06-15T12:00:00Z');
/** [id, fact, entities, date]; facts of one group are retained together. */
const DOCUMENTS = [
  [
    ['launch-date', 'The Atlas launch was moved to September 3', ['Atlas'], '2026-06-10'],
    [
      'launch-owner',
      'Marina Lopes is in charge of the Atlas launch',
      ['Marina Lopes', 'Atlas'],
      '2026-06-10',
    ],
    [
      'launch-risk',
      'The payment provider has not certified the new checkout yet',
      ['Atlas'],
      '2026-06-10',
    ],
  ],
  [
    [
      'contract',
      'Bo Chen renegotiates the supplier contract every year',
      ['Bo Chen', 'Norte Papel'],
      '2026-03-02',
    ],
    ['supplier', 'Norte Papel delivers with two weeks of delay', ['Norte Papel'], '2026-03-02'],
  ],
  [
    ['ana-diet', 'Ana não come glúten', ['Ana'], '2026-02-11'],
    ['ana-city', 'Ana mudou para Recife', ['Ana'], '2026-05-20'],
    [
      'ana-job',
      'Ana coordena o laboratório de microscopia',
      ['Ana', 'Laboratório de Microscopia'],
      '2026-02-11',
    ],
  ],
  [
    [
      'lab-hours',
      'O laboratório de microscopia fecha às sextas',
      ['Laboratório de Microscopia'],
      '2026-04-08',
    ],
    [
      'lab-budget',
      'A verba do equipamento novo foi negada',
      ['Laboratório de Microscopia'],
      '2026-06-09',
    ],
  ],
  [
    ['thesis', 'A defesa da tese do Caio é em 14 de agosto', ['Caio'], '2026-06-01'],
    ['advisor', 'A orientadora do Caio é a professora Helena', ['Caio', 'Helena'], '2026-06-01'],
    ['helena-trip', 'Helena passa julho inteiro em Lisboa', ['Helena'], '2026-06-12'],
  ],
  [
    ['db', 'The team decided to store events in ClickHouse', ['ClickHouse'], '2026-01-19'],
    [
      'db-why',
      'Aggregations in Postgres took more than a minute',
      ['Postgres', 'ClickHouse'],
      '2026-01-19',
    ],
    ['error', 'Error E4021 means the license has expired', ['E4021'], '2026-01-25'],
  ],
  [
    ['retro', 'The retro asked for shorter meetings', ['Retro'], '2026-06-08'],
    ['oncall', 'Priya handles incidents on weekends', ['Priya'], '2026-06-08'],
  ],
];
/** [kind, question, id of the fact that answers it] */
const QUESTIONS = [
  ['paraphrase', 'when do we go live with Atlas?', 'launch-date'],
  ['paraphrase', 'who should I call if the site goes down on Sunday?', 'oncall'],
  ['paraphrase', 'what food does Ana have to avoid?', 'ana-diet'],
  ['paraphrase', 'onde a Ana mora agora?', 'ana-city'],
  ['paraphrase', 'conseguimos dinheiro para comprar o microscópio?', 'lab-budget'],
  ['paraphrase', 'why did we leave Postgres for analytics?', 'db-why'],
  ['paraphrase', 'quem orienta a tese do Caio?', 'advisor'],
  ['paraphrase', 'my licence is not valid anymore, which code is that?', 'error'],
  ['paraphrase', 'who runs the Atlas release?', 'launch-owner'],
  ['paraphrase', 'em que dia o Caio apresenta a tese?', 'thesis'],
  ['paraphrase', 'the microscopy lab opening days', 'lab-hours'],
  ['paraphrase', 'who talks prices with our paper supplier?', 'contract'],
  ['paraphrase', 'people complained that meetings take too long', 'retro'],
  ['paraphrase', 'qual é o trabalho da Ana?', 'ana-job'],
  ['exact', 'E4021', 'error'],
  ['exact', 'what do we use ClickHouse for?', 'db'],
  ['exact', 'Norte Papel', 'supplier'],
  // The answer shares an entity with the facts the question resembles, not its words.
  ['linked', 'is anything blocking the launch Marina runs?', 'launch-risk'],
  ['linked', 'o lugar que a Ana coordena abre na sexta?', 'lab-hours'],
  ['linked', 'a orientadora do Caio vai estar no Brasil em julho?', 'helena-trip'],
  ['linked', 'does the company whose contract Bo renegotiates deliver on time?', 'supplier'],
  ['linked', 'what could delay what Marina Lopes is responsible for?', 'launch-risk'],
  ['linked', 'the people Bo negotiates with: are they punctual?', 'supplier'],
  ['linked', 'a equipe que a Ana lidera conseguiu a verba?', 'lab-budget'],
  ['linked', 'quando o Caio pode encontrar a orientadora pessoalmente?', 'helena-trip'],
  ['linked', 'what was slow before we adopted ClickHouse?', 'db-why'],
  ['time', 'what came up last week about meetings?', 'retro'],
  ['time', 'o que mudou na semana passada sobre a verba?', 'lab-budget'],
  ['time', 'decisões de 2026-01 sobre banco de dados', 'db'],
  // Names inside other words: "semana" is not Ana, "about" is not Bo.
  ['decoy', 'qual semana o Caio defende?', 'thesis'],
  ['decoy', 'tell me about weekend incidents', 'oncall'],
];
const SUBJECTS = [
  'invoice',
  'chair',
  'printer',
  'newsletter',
  'parking spot',
  'coffee machine',
  'badge',
  'backup',
  'window',
  'catering',
];
const EVENTS = [
  'was replaced',
  'arrived late',
  'needs a new owner',
  'costs less this year',
  'was moved to floor',
];

const { embedder, model } = await resolveMemoryEmbeddings('local');
const reranker = process.argv.includes('--rerank') ? memory.localReranker() : undefined;
let reply;
const service = new MemoryService({
  store: new InMemoryMemoryStore(),
  embedder,
  embeddingModel: model,
  now: () => NOW,
  reranker,
  modelProvider: {
    runTurn: async () => ({
      text: JSON.stringify(reply),
      toolCalls: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    }),
  },
});

const idOf = new Map();
async function retain(rows) {
  reply = {
    facts: rows.map(([, content, entities, date]) => ({
      kind: 'world',
      content,
      entities,
      occurredAt: `${date}T12:00:00Z`,
    })),
    entities: [...new Set(rows.flatMap((row) => row[2]))].map((name) => ({ name, type: 'other' })),
  };
  const { units } = await service.retain({ bankId: 'eval', content: 'scripted', async: false });
  for (const [index, [id]] of rows.entries()) idOf.set(units[index].id, id);
}

const noise = Number(arg('noise', '300'));
const noiseRows = Array.from({ length: noise }, (_, n) => [
  `noise-${n}`,
  `The ${SUBJECTS[n % SUBJECTS.length]} ${EVENTS[Math.floor(n / 10) % EVENTS.length]} ${n}`,
  [`${SUBJECTS[n % SUBJECTS.length]}`],
  `2026-0${1 + (n % 6)}-1${n % 10}`,
]);
for (let start = 0; start < noiseRows.length; start += 25) {
  await retain(noiseRows.slice(start, start + 25));
}
for (const rows of DOCUMENTS) await retain(rows);

const verbose = process.argv.includes('--verbose');
for (const budget of arg('budget', 'low,mid').split(',')) {
  const byKind = new Map();
  const times = [];
  for (const [kind, query, answer] of QUESTIONS) {
    const started = performance.now();
    const { hits } = await service.recall({
      bankId: 'eval',
      query,
      budget,
      limit: 10,
      maxTokens: 4000,
    });
    times.push(performance.now() - started);
    const position = hits.findIndex((hit) => idOf.get(hit.id) === answer) + 1;
    for (const key of [kind, 'all']) {
      const row = byKind.get(key) ?? { n: 0, hit1: 0, hit3: 0, hit8: 0, rr: 0 };
      row.n++;
      if (position === 1) row.hit1++;
      if (position > 0 && position <= 3) row.hit3++;
      if (position > 0 && position <= 8) row.hit8++;
      if (position > 0) row.rr += 1 / position;
      byKind.set(key, row);
    }
    if (verbose && position !== 1) {
      console.log(
        `  ${budget} [${kind}] ${query} -> ${position || 'missing'} (first: ${hits[0]?.content})`,
      );
    }
  }
  console.log(`budget: ${budget} (${noise} unrelated facts)`);
  console.table(
    Object.fromEntries(
      [...byKind].map(([kind, r]) => [
        kind,
        {
          questions: r.n,
          'hit@1': +(r.hit1 / r.n).toFixed(2),
          'hit@3': +(r.hit3 / r.n).toFixed(2),
          'hit@8': +(r.hit8 / r.n).toFixed(2),
          MRR: +(r.rr / r.n).toFixed(3),
        },
      ]),
    ),
  );
  times.sort((a, b) => a - b);
  console.log(`median recall: ${times[Math.floor(times.length / 2)].toFixed(1)} ms\n`);
}
