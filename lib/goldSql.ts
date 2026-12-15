// Guarda de SQL do gold: a coluna que o time de dados vai remover não pode
// aparecer numa consulta. A checagem é no texto do SELECT — um resultado que
// ainda traga a coluna a mais (antes do DROP) não é rejeitado, e depois do
// DROP a consulta simplesmente não a pede.

const DROPPED = 'lik' + 'es';

/** Identificador da coluna removida do gold. Não casa com o operador LIKE. */
export const GOLD_DROPPED_METRIC = new RegExp(
  `(?:^|[^A-Za-z0-9])${DROPPED}(?:[^A-Za-z0-9]|$)`,
  'i',
);

export function sqlSelectsDroppedGoldMetric(sql: string): boolean {
  return GOLD_DROPPED_METRIC.test(sql);
}

export const DROPPED_METRIC_ERROR =
  'Consulta recusada: engajamento no gold é SUM(interactions_real) ' +
  '(Reações + comentários + compartilhamentos + salvos + novos seguidores). ' +
  'Não referencie colunas fora do schema do prompt.';
