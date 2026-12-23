/**
 * Full against half precision in the pgvector index of structured memory: size, build time, how many
 * of the true nearest units it finds, and latency with the index in memory and after a cold start.
 *
 *   docker run -d --name halfvec --shm-size=2g -e POSTGRES_PASSWORD=x \
 *     -p 127.0.0.1:55999:5432 pgvector/pgvector:0.8.6-pg17 -c shared_buffers=256MB
 *   node bench/memory-halfvec.mjs postgres://postgres:x@127.0.0.1:55999/postgres 100000 halfvec
 *
 * The third argument is the container. It is restarted, and its files dropped from the page cache, for
 * the cold numbers.
 * The vectors are synthetic: unit vectors of 512 dimensions, in topics, from 48 hidden factors plus
 * noise.
 */
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';

const pg = createRequire(new URL('../packages/adonis/package.json', import.meta.url))('pg');
const [url, rows = '100000', container] = process.argv.slice(2);
const COUNT = Number(rows);
const WIDTH = 512;
const FACTORS = 48;
const TOPICS = 400;
const QUERIES = 100;
const K = 10;

let state = 42;
const random = () => {
  state = (state * 1664525 + 1013904223) >>> 0;
  return (state + 0.5) / 4294967296;
};
const normal = () => Math.sqrt(-2 * Math.log(random())) * Math.cos(2 * Math.PI * random());
const vectorOf = (n, make) => Float64Array.from({ length: n }, make);
const basis = Array.from({ length: FACTORS }, () => vectorOf(WIDTH, normal));
const topics = Array.from({ length: TOPICS }, () => vectorOf(FACTORS, normal));
function sample() {
  const topic = topics[Math.floor(random() * TOPICS)];
  const out = new Float64Array(WIDTH);
  for (let f = 0; f < FACTORS; f += 1) {
    const weight = topic[f] + 0.7 * normal();
    const row = basis[f];
    for (let i = 0; i < WIDTH; i += 1) out[i] += weight * row[i];
  }
  let norm = 0;
  for (let i = 0; i < WIDTH; i += 1) {
    out[i] += 1.5 * normal();
    norm += out[i] ** 2;
  }
  norm = Math.sqrt(norm);
  return `[${Array.from(out, (x) => (x / norm).toFixed(5)).join(',')}]`;
}

const connect = async () => {
  for (let attempt = 0; ; attempt += 1) {
    const client = new pg.Client({ connectionString: url });
    client.on('error', () => {});
    try {
      await client.connect();
      return client;
    } catch (error) {
      if (attempt > 60) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
};
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
const p95 = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length * 0.95)];

let db = await connect();
await db.query('CREATE EXTENSION IF NOT EXISTS vector');
await db.query('DROP TABLE IF EXISTS bench_unit');
await db.query('CREATE UNLOGGED TABLE bench_unit (id int, embedding_vec vector)');
await db.query('ALTER TABLE bench_unit ALTER embedding_vec SET STORAGE EXTERNAL');
const copy = spawn(
  'docker',
  ['exec', '-i', container, 'psql', '-U', 'postgres', '-qc', 'COPY bench_unit FROM STDIN'],
  { stdio: ['pipe', 'inherit', 'inherit'] },
);
for (let n = 0; n < COUNT; n += 1) {
  if (!copy.stdin.write(`${n}\t${sample()}\n`)) await once(copy.stdin, 'drain');
}
copy.stdin.end();
await once(copy, 'close');
await db.query('VACUUM ANALYZE bench_unit');
const queries = Array.from({ length: QUERIES }, sample);

const nearest = (type) =>
  `SELECT id FROM bench_unit WHERE vector_dims(embedding_vec) = ${WIDTH}
   ORDER BY (embedding_vec::${type}(${WIDTH})) <=> $1::${type}(${WIDTH}) LIMIT ${K}`;
const exact = [];
for (const query of queries) {
  exact.push(new Set((await db.query(nearest('vector'), [query])).rows.map((row) => row.id)));
}

console.log(`${COUNT} vectors, ${WIDTH} dimensions, ${QUERIES} queries, top ${K}`);
for (const type of ['vector', 'halfvec']) {
  await db.query('DROP INDEX IF EXISTS bench_idx');
  await db.query("SET maintenance_work_mem = '1GB'");
  let started = performance.now();
  await db.query(
    `CREATE INDEX bench_idx ON bench_unit USING hnsw ((embedding_vec::${type}(${WIDTH})) ${type}_cosine_ops)
     WHERE vector_dims(embedding_vec) = ${WIDTH}`,
  );
  const built = Math.round((performance.now() - started) / 1000);
  const [{ size }] = (
    await db.query(`SELECT round(pg_relation_size('bench_idx') / 1048576.0) AS size`)
  ).rows;
  await db.end();

  // Empties Postgres' own cache, then forgets the database files (only them) from the system's.
  execFileSync('docker', ['restart', container]);
  execFileSync('docker', [
    'exec',
    container,
    'sh',
    '-c',
    'sync; find "$PGDATA/base" -type f -exec dd if={} of=/dev/null iflag=nocache count=0 status=none \\;',
  ]);
  db = await connect();
  await db.query('SELECT 1');
  const run = async () => {
    const times = [];
    let found = 0;
    for (const [i, query] of queries.entries()) {
      started = performance.now();
      const { rows: hits } = await db.query(nearest(type), [query]);
      times.push(performance.now() - started);
      found += hits.filter((row) => exact[i].has(row.id)).length;
    }
    return { times, recall: found / (QUERIES * K) };
  };
  const cold = await run();
  await run();
  const warm = await run();
  const ms = (x) => `${x.toFixed(1)} ms`;
  console.log(
    `${type}: index ${size} MB, built in ${built} s, recall@${K} ${(warm.recall * 100).toFixed(1)}%, ` +
      `warm ${ms(median(warm.times))} (p95 ${ms(p95(warm.times))}), first pass ${ms(median(cold.times))} (p95 ${ms(p95(cold.times))})`,
  );
}
await db.end();
