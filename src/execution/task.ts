import type { Column, ConnectorSession, ConnectorSplit, QueryEvaluationContext, Row, TrinoType } from '../types.js';
import type { Expression } from '../sql/ast.js';

export interface Projection {
  readonly name: string;
  readonly type: TrinoType;
  readonly expression: Expression;
}

export type AggregateExpression = Extract<Expression, { readonly kind: 'call' }>;

export interface AggregateSpec {
  readonly expression: AggregateExpression;
  readonly resultType: TrinoType;
}

export interface PartialAggregationPlan {
  readonly groupBy: readonly Expression[];
  readonly aggregates: readonly AggregateSpec[];
}

export interface ExchangeTarget {
  readonly workerId: string;
  readonly endpoint: string;
}

export interface ExchangeSink {
  readonly exchangeId: string;
  readonly side: 'left' | 'right';
  readonly outputKeys: readonly string[];
  readonly hashKeys: readonly string[];
  readonly targets: readonly ExchangeTarget[];
  readonly distribution?: 'hash' | 'broadcast' | 'roundRobin';
}

export type WorkerTaskSource =
  | { readonly kind: 'single' }
  | {
      readonly kind: 'scan';
      readonly catalog: string;
      readonly schema: string;
      readonly table: string;
      readonly split: ConnectorSplit;
      readonly columns: readonly Column[];
      readonly connectorSession: ConnectorSession;
    };

export interface WorkerTask {
  readonly taskId: string;
  readonly transactionId?: string;
  readonly source: WorkerTaskSource;
  readonly projections: readonly Projection[];
  readonly partialAggregation?: PartialAggregationPlan;
  readonly filter?: Expression;
  readonly evaluationContext?: QueryEvaluationContext;
  readonly exchangeSink?: ExchangeSink;
}

export interface PartitionedJoinTask {
  readonly taskId: string;
  readonly exchangeId?: string;
  readonly buildSide?: 'left' | 'right';
  readonly joinType: 'INNER' | 'LEFT' | 'RIGHT' | 'FULL' | 'CROSS';
  readonly leftRows: readonly Row[];
  readonly rightRows: readonly Row[];
  readonly leftKeys: readonly string[];
  readonly rightKeys: readonly string[];
  readonly hashKeys: readonly { readonly leftKey: string; readonly rightKey: string }[];
  readonly condition?: Expression;
  readonly evaluationContext?: QueryEvaluationContext;
}

export interface PartitionedJoinExchangeInput {
  readonly buildSide: 'left' | 'right';
  readonly buildRows: PartitionedJoinBuildRows;
  readonly probeRows: AsyncIterable<Row>;
}

export interface PartitionedJoinBuildRows {
  readonly length: number;
  readonly spilledBytes: number;
  get(index: number): Promise<Row | undefined>;
}

export interface ExecutionProgress {
  readonly totalSplits: number;
  readonly workerIds: Set<string>;
  readonly evaluationContext?: QueryEvaluationContext;
  completedSplits: number;
  runningSplits: number;
  spilledBytes: number;
}
