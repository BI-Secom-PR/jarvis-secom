// Falha se SQL ou prompt do gold ainda seleciona a coluna que será removida.
// Roda com npx tsx neste arquivo.
//
// Mantidos de propósito (não são a coluna do gold):
//   • like_count de comentário em app/api/sentimentos, SentimentosContainer e lib/sentimentos.ts
//   • o operador SQL LIKE

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DROPPED_METRIC_ERROR, sqlSelectsDroppedGoldMetric } from '../lib/goldSql';
import { SYSTEM_PROMPT } from '../lib/agent';
import { metricSelect, REAL_ENGAGEMENT } from '../lib/dashboard';

const dropped = 'lik' + 'es';
const NEEDLE = new RegExp(`(?:^|[^A-Za-z0-9])${dropped}(?:[^A-Za-z0-9]|$)`, 'i');
const COMMENT_LABEL = new RegExp('curt' + 'idas', 'i');
const SELECT_STAR_GOLD = /SELECT\s+\*\s+FROM\s+gold_/i;

const ROOT = path.resolve(__dirname, '..');
const SKIP_DIR = new Set(['node_modules', '.next', '.git', 'verification', 'coverage', 'out']);
const TEXT_EXT = new Set(['.ts', '.tsx', '.md', '.sql', '.json']);

/** like_count de comentário, não métrica do gold. */
const COMMENT_LABEL_OK = [
  `${path.sep}app${path.sep}api${path.sep}sentimentos${path.sep}`,
  `${path.sep}components${path.sep}SentimentosContainer.tsx`,
  `${path.sep}lib${path.sep}sentimentos.ts`,
];

function walk(dir: string, out: string[]) {
  for (const name of fs.readdirSync(dir)) {
    if (SKIP_DIR.has(name)) continue;
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (TEXT_EXT.has(path.extname(name))) out.push(full);
  }
  return out;
}

const files = walk(ROOT, []);
const hits: string[] = [];
for (const file of files) {
  const rel = path.relative(ROOT, file);
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (NEEDLE.test(line)) hits.push(`${rel}:${i + 1}: coluna gold: ${line.trim()}`);
    if (COMMENT_LABEL.test(line) && !COMMENT_LABEL_OK.some((p) => file.includes(p))) {
      hits.push(`${rel}:${i + 1}: rotulo de comentario: ${line.trim()}`);
    }
    if (SELECT_STAR_GOLD.test(line)) hits.push(`${rel}:${i + 1}: SELECT * em gold: ${line.trim()}`);
  });
}

assert.deepEqual(hits, [], `referências indevidas:\n${hits.join('\n')}`);

assert.equal(sqlSelectsDroppedGoldMetric(`SELECT SUM(${dropped}) FROM gold_campaigns_classified`), true);
assert.equal(sqlSelectsDroppedGoldMetric('SELECT campaign_name FROM t WHERE name LIKE \'%foo%\''), false);
assert.equal(sqlSelectsDroppedGoldMetric('SELECT like_count FROM silver_social_comments'), false);
assert.match(DROPPED_METRIC_ERROR, /interactions_real/);
assert.doesNotMatch(SYSTEM_PROMPT, NEEDLE);
assert.doesNotMatch(REAL_ENGAGEMENT, NEEDLE);
assert.doesNotMatch(metricSelect('gold_campaigns_classified'), NEEDLE);
assert.doesNotMatch(metricSelect('gold_platforms_campaigns'), NEEDLE);
assert.match(SYSTEM_PROMPT, /SUM\(interactions_real\)/);
assert.match(SYSTEM_PROMPT, /Reações/);

console.log(`ok — varredura gold sem a coluna removida (${files.length} arquivos)`);
