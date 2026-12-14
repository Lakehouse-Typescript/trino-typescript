import type { Expression } from '../sql/ast.js';
import type { JoinReorderingStrategy } from '../sql/session-properties.js';
import type { JoinSource, PlanSource, RelationSource, ScanSource } from './plan.js';

interface JoinPredicate {
  readonly expression: Expression;
  readonly leftRelation: number;
  readonly rightRelation: number;
}

interface JoinOrderCandidate {
  readonly order: readonly number[];
  readonly estimatedRows: number;
  readonly averageRowBytes: number;
  readonly estimatedCost: number;
  readonly crossJoins: number;
}

const maximumEnumeratedRelations = 13;

export function optimizeJoinOrder(
  source: PlanSource,
  strategy: JoinReorderingStrategy,
  maximumJoins: number,
): PlanSource {
  if (strategy === 'NONE' || source.kind !== 'join') return source;

  const relations: ScanSource[] = [];
  const rawPredicates: Expression[] = [];
  if (!flattenJoinTree(source, relations, rawPredicates)
    || relations.length < 3
    || (strategy === 'AUTOMATIC' && relations.length - 1 > maximumJoins)) {
    return source;
  }

  const relationByKey = new Map<string, number>();
  relations.forEach((relation, index) => {
    relation.keys.forEach((key) => relationByKey.set(key, index));
  });
  const predicates: JoinPredicate[] = [];
  for (const expression of rawPredicates) {
    const predicate = joinPredicate(expression, relationByKey);
    if (predicate === undefined) return source;
    predicates.push(predicate);
  }

  const hasCompleteStatistics = relations.every((relation) => {
    const rowCount = relation.statistics?.rowCount;
    const dataSizeBytes = relation.statistics?.dataSizeBytes;
    return rowCount !== undefined && Number.isFinite(rowCount) && rowCount >= 0
      && dataSizeBytes !== undefined && Number.isFinite(dataSizeBytes) && dataSizeBytes >= 0;
  });
  const effectiveStrategy = strategy === 'AUTOMATIC' && !hasCompleteStatistics
    ? 'ELIMINATE_CROSS_JOINS'
    : strategy;
  if (effectiveStrategy === 'ELIMINATE_CROSS_JOINS' && predicates.length === 0) return source;

  const candidate = relations.length <= maximumEnumeratedRelations
    ? enumerateJoinOrder(relations, predicates, effectiveStrategy, hasCompleteStatistics)
    : greedyJoinOrder(relations, predicates, effectiveStrategy, hasCompleteStatistics);
  if (candidate === undefined || candidate.order.every((relation, index) => relation === index)) return source;

  return buildJoinTree(relations, predicates, candidate.order);
}

function flattenJoinTree(
  source: RelationSource,
  relations: ScanSource[],
  predicates: Expression[],
): boolean {
  if (source.kind === 'scan') {
    relations.push(source);
    return true;
  }
  if (source.kind !== 'join'
    || (source.joinType !== 'INNER' && source.joinType !== 'CROSS')
    || source.usingColumns !== undefined
    || source.rightNeedsOuterContext === true
    || !flattenJoinTree(source.left, relations, predicates)
    || !flattenJoinTree(source.right, relations, predicates)) {
    return false;
  }
  if (source.condition !== undefined) {
    const terms: Expression[] = [];
    splitConjunction(source.condition, terms);
    for (const term of terms) {
      if (term.kind === 'literal' && term.value === true) continue;
      predicates.push(term);
    }
  }
  return true;
}

function splitConjunction(expression: Expression, output: Expression[]): void {
  if (expression.kind === 'binary' && expression.operator === 'AND') {
    splitConjunction(expression.left, output);
    splitConjunction(expression.right, output);
    return;
  }
  output.push(expression);
}

function joinPredicate(
  expression: Expression,
  relationByKey: ReadonlyMap<string, number>,
): JoinPredicate | undefined {
  if (expression.kind !== 'binary' || expression.operator !== '=') return undefined;
  const leftRelation = columnRelation(expression.left, relationByKey);
  const rightRelation = columnRelation(expression.right, relationByKey);
  if (leftRelation === undefined || rightRelation === undefined || leftRelation === rightRelation) return undefined;
  return { expression, leftRelation, rightRelation };
}

function columnRelation(expression: Expression, relationByKey: ReadonlyMap<string, number>): number | undefined {
  if (expression.kind !== 'column' || expression.parts.length !== 1 || expression.outerDepth !== undefined) {
    return undefined;
  }
  return relationByKey.get(expression.parts[0]!);
}

function enumerateJoinOrder(
  relations: readonly ScanSource[],
  predicates: readonly JoinPredicate[],
  strategy: Exclude<JoinReorderingStrategy, 'NONE'>,
  useStatistics: boolean,
): JoinOrderCandidate | undefined {
  let current = new Map<string, JoinOrderCandidate>();
  relations.forEach((relation, index) => {
    const statistics = relation.statistics;
    const rows = useStatistics ? statistics!.rowCount! : 1;
    const averageRowBytes = useStatistics && rows > 0 ? statistics!.dataSizeBytes! / rows : 0;
    const candidate: JoinOrderCandidate = {
      order: [index],
      estimatedRows: rows,
      averageRowBytes,
      estimatedCost: 0,
      crossJoins: 0,
    };
    current.set(String(index), candidate);
  });

  for (let depth = 1; depth < relations.length; depth++) {
    const next = new Map<string, JoinOrderCandidate>();
    for (const candidate of current.values()) {
      const included = new Set(candidate.order);
      for (let nextRelation = 0; nextRelation < relations.length; nextRelation++) {
        if (included.has(nextRelation)) continue;
        const connected = hasConnectingPredicate(predicates, included, nextRelation);
        const rightRows = useStatistics ? relations[nextRelation]!.statistics!.rowCount! : 1;
        const rightAverageRowBytes = useStatistics && rightRows > 0
          ? relations[nextRelation]!.statistics!.dataSizeBytes! / rightRows
          : 0;
        const joinedRelations = new Set(included);
        joinedRelations.add(nextRelation);
        const estimatedRows = useStatistics
          ? estimateRows(relations, predicates, joinedRelations)
          : 1;
        const averageRowBytes = candidate.averageRowBytes + rightAverageRowBytes;
        const outputBytes = useStatistics ? safeMultiply(estimatedRows, averageRowBytes) : 0;
        const expanded: JoinOrderCandidate = {
          order: [...candidate.order, nextRelation],
          estimatedRows,
          averageRowBytes,
          estimatedCost: safeAdd(candidate.estimatedCost, outputBytes),
          crossJoins: candidate.crossJoins + (connected ? 0 : 1),
        };
        const key = [...expanded.order].sort((left, right) => left - right).join(',');
        const previous = next.get(key);
        if (previous === undefined || isBetterOrder(expanded, previous, strategy, useStatistics)) {
          next.set(key, expanded);
        }
      }
    }
    current = next;
  }
  return current.get(relations.map((_relation, index) => index).join(','));
}

function greedyJoinOrder(
  relations: readonly ScanSource[],
  predicates: readonly JoinPredicate[],
  strategy: Exclude<JoinReorderingStrategy, 'NONE'>,
  useStatistics: boolean,
): JoinOrderCandidate | undefined {
  let best: JoinOrderCandidate | undefined;
  for (let start = 0; start < relations.length; start++) {
    const rowCount = useStatistics ? relations[start]!.statistics!.rowCount! : 1;
    const averageRowBytes = useStatistics && rowCount > 0
      ? relations[start]!.statistics!.dataSizeBytes! / rowCount
      : 0;
    let candidate: JoinOrderCandidate = {
      order: [start],
      estimatedRows: rowCount,
      averageRowBytes,
      estimatedCost: 0,
      crossJoins: 0,
    };
    while (candidate.order.length < relations.length) {
      const included = new Set(candidate.order);
      let next: JoinOrderCandidate | undefined;
      for (let nextRelation = 0; nextRelation < relations.length; nextRelation++) {
        if (included.has(nextRelation)) continue;
        const connected = hasConnectingPredicate(predicates, included, nextRelation);
        const rightRows = useStatistics ? relations[nextRelation]!.statistics!.rowCount! : 1;
        const rightAverageRowBytes = useStatistics && rightRows > 0
          ? relations[nextRelation]!.statistics!.dataSizeBytes! / rightRows
          : 0;
        const joinedRelations = new Set(included);
        joinedRelations.add(nextRelation);
        const estimatedRows = useStatistics
          ? estimateRows(relations, predicates, joinedRelations)
          : 1;
        const averageRowBytes = candidate.averageRowBytes + rightAverageRowBytes;
        const outputBytes = useStatistics ? safeMultiply(estimatedRows, averageRowBytes) : 0;
        const expanded: JoinOrderCandidate = {
          order: [...candidate.order, nextRelation],
          estimatedRows,
          averageRowBytes,
          estimatedCost: safeAdd(candidate.estimatedCost, outputBytes),
          crossJoins: candidate.crossJoins + (connected ? 0 : 1),
        };
        if (next === undefined || isBetterOrder(expanded, next, strategy, useStatistics)) next = expanded;
      }
      if (next === undefined) return undefined;
      candidate = next;
    }
    if (best === undefined || isBetterOrder(candidate, best, strategy, useStatistics)) best = candidate;
  }
  return best;
}

function estimateRows(
  relations: readonly ScanSource[],
  predicates: readonly JoinPredicate[],
  included: ReadonlySet<number>,
): number {
  const remaining = new Set(included);
  let estimatedRows = 1;
  while (remaining.size > 0) {
    const first = remaining.values().next().value as number | undefined;
    if (first === undefined) break;
    remaining.delete(first);
    const component = [first];
    const stack = [first];
    while (stack.length > 0) {
      const relation = stack.pop()!;
      for (const predicate of predicates) {
        if (predicate.leftRelation === relation && remaining.delete(predicate.rightRelation)) {
          component.push(predicate.rightRelation);
          stack.push(predicate.rightRelation);
        } else if (predicate.rightRelation === relation && remaining.delete(predicate.leftRelation)) {
          component.push(predicate.leftRelation);
          stack.push(predicate.leftRelation);
        }
      }
    }
    const componentRows = component.map((index) => relations[index]!.statistics!.rowCount!);
    const componentEstimate = componentRows.some((rows) => rows === 0) ? 0 : Math.max(...componentRows);
    estimatedRows = safeMultiply(estimatedRows, componentEstimate);
  }
  return estimatedRows;
}

function hasConnectingPredicate(
  predicates: readonly JoinPredicate[],
  included: ReadonlySet<number>,
  nextRelation: number,
): boolean {
  return predicates.some((predicate) =>
    predicate.leftRelation === nextRelation && included.has(predicate.rightRelation)
      || predicate.rightRelation === nextRelation && included.has(predicate.leftRelation));
}

function isBetterOrder(
  candidate: JoinOrderCandidate,
  previous: JoinOrderCandidate,
  strategy: Exclude<JoinReorderingStrategy, 'NONE'>,
  useStatistics: boolean,
): boolean {
  if (strategy === 'ELIMINATE_CROSS_JOINS') {
    if (candidate.crossJoins !== previous.crossJoins) return candidate.crossJoins < previous.crossJoins;
  } else if (useStatistics && candidate.estimatedCost !== previous.estimatedCost) {
    return candidate.estimatedCost < previous.estimatedCost;
  }
  if (candidate.crossJoins !== previous.crossJoins) return candidate.crossJoins < previous.crossJoins;
  for (let index = 0; index < candidate.order.length; index++) {
    const candidateRelation = candidate.order[index]!;
    const previousRelation = previous.order[index]!;
    if (candidateRelation !== previousRelation) return candidateRelation < previousRelation;
  }
  return false;
}

function buildJoinTree(
  relations: readonly ScanSource[],
  predicates: readonly JoinPredicate[],
  order: readonly number[],
): JoinSource {
  const firstRelation = order[0];
  if (firstRelation === undefined) throw new Error('Join reordering produced an empty join order');
  let current: RelationSource = relations[firstRelation]!;
  const included = new Set([firstRelation]);
  const usedPredicates = new Set<number>();
  for (const relationIndex of order.slice(1)) {
    const conditions: Expression[] = [];
    predicates.forEach((predicate, predicateIndex) => {
      if (usedPredicates.has(predicateIndex)) return;
      const connectsInputs = predicate.leftRelation === relationIndex && included.has(predicate.rightRelation)
        || predicate.rightRelation === relationIndex && included.has(predicate.leftRelation);
      if (!connectsInputs) return;
      usedPredicates.add(predicateIndex);
      conditions.push(predicate.expression);
    });
    const condition = conditions.reduce<Expression | undefined>((combined, next) => combined === undefined
      ? next
      : { kind: 'binary', operator: 'AND', left: combined, right: next }, undefined);
    current = {
      kind: 'join',
      joinType: condition === undefined ? 'CROSS' : 'INNER',
      left: current,
      right: relations[relationIndex]!,
      ...(condition === undefined ? {} : { condition }),
    };
    included.add(relationIndex);
  }
  return current as JoinSource;
}

function safeMultiply(left: number, right: number): number {
  const product = left * right;
  return Number.isFinite(product) ? product : Number.MAX_VALUE;
}

function safeAdd(left: number, right: number): number {
  const sum = left + right;
  return Number.isFinite(sum) ? sum : Number.MAX_VALUE;
}
