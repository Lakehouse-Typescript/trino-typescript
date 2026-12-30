import { formatSqlIdentifier } from '../sql/identifiers.js';
import { TrinoSqlError } from '../sql/errors.js';
import { randomUUID } from 'node:crypto';
import { normalizeName, type CatalogManager, type Connector, type ConnectorBranchRetention, type ConnectorCommentTarget, type MaterializedViewDefinition, type MaterializedViewProcedureArgument, type MaterializedViewPropertyChange, type ObjectPrivilege, type PrivilegeObject, type PrivilegeOperations, type RoleOperations, type SecurityPrincipal, type StoredPrivilegeGrant, type TableAlteration } from '../connectors/connector.js';
import { shouldYieldForEvents, yieldForEvents } from './checkpoint.js';
import { compareFunctionCatalogRows, functionCatalogColumns, listFunctionCatalog } from './function-catalog.js';
import type { TableFunctionArgumentValue } from '../connectors/connector.js';
import type { ViewDefinition } from '../connectors/connector.js';
import type {
  Column,
  ColumnStatistics,
  ConnectorSession,
  QueryColumn,
  QueryEvaluationContext,
  Row,
  SessionAuthorizationCheck,
  SessionContext,
  TableHandle,
  TableStatistics,
  TrinoType,
  TrinoValue,
} from '../types.js';
import {
  decimalTypeParameters,
  isArrayValue,
  isCharValue,
  isDecimalValue,
  isCharacterType,
  isIntegerType,
  isIntervalValue,
  isMapValue,
  isNumberValue,
  isRowValue,
  isTemporalValue,
} from '../types.js';
import type {
  AnalyzeStatement,
  AlterSchemaStatement,
  AlterBranchStatement,
  AlterMaterializedViewStatement,
  AlterViewStatement,
  CallStatement,
  CommentStatement,
  CreateTableStatement,
  CreateMaterializedViewStatement,
  CreateViewStatement,
  CreateSchemaStatement,
  CreateBranchStatement,
  CreateFunctionStatement,
  AlterTableStatement,
  CreateCatalogStatement,
  DropCatalogStatement,
  DeleteStatement,
  DescribeInputStatement,
  DescribeOutputStatement,
  DropFunctionStatement,
  CreateRoleStatement,
  DropRoleStatement,
  GrantRolesStatement,
  RevokeRolesStatement,
  GrantPrivilegesStatement,
  RevokePrivilegesStatement,
  DenyPrivilegesStatement,
  SetRoleStatement,
  ShowRolesStatement,
  ShowRoleGrantsStatement,
  ShowGrantsStatement,
  PrivilegeObjectSpecification,
  RolePrincipalSpecification,
  TruncateStatement,
  DeallocatePrepareStatement,
  DropSchemaStatement,
  DropBranchStatement,
  DropTableStatement,
  DropMaterializedViewStatement,
  DropViewStatement,
  RefreshMaterializedViewStatement,
  Expression,
  ExplainStatement,
  ExplainAnalyzeStatement,
  ExecuteStatement,
  ExecuteImmediateStatement,
  InlineFunctionDefinition,
  InsertStatement,
  MergeStatement,
  MergeWhenClause,
  JsonTableColumn,
  JsonTableReference,
  QueryStatement,
  PrepareStatement,
  ResetSessionStatement,
  ResetSessionAuthorizationStatement,
  SetSessionStatement,
  SetSessionAuthorizationStatement,
  SetPathStatement,
  SetTimeZoneStatement,
  StartTransactionStatement,
  SqlLiteral,
  ShowCatalogsStatement,
  ShowColumnsStatement,
  ShowSchemasStatement,
  ShowTablesStatement,
  ShowBranchesStatement,
  ShowSessionStatement,
  ShowFunctionsStatement,
  ShowCreateStatement,
  ShowStatsStatement,
  SelectStatement,
  UpdateStatement,
  UseStatement,
  CommitStatement,
  RollbackStatement,
  WindowFrameBound,
  WindowSpecification,
} from '../sql/ast.js';
import { aggregateCallChildren, mapAggregateCallChildren } from '../sql/ast.js';
import {
  attachSubqueryResults,
  containsAggregate,
  compareSortValues,
  evaluate,
  evaluateJsonTableRows,
  evaluateGrouped,
  expressionKey,
  expressionType,
  getSubqueryResults,
  queryKey,
} from '../sql/evaluator.js';
import { bindSqlParameters, replaceSqlParameterMarkers, SqlParseError, tokenize } from '../sql/lexer.js';
import { parseQuery, parseSqlPath, parseStatement } from '../sql/parser.js';
import {
  applyQuerySessionProperties,
  parseDataSizeBytes,
  parseJoinDistributionType,
  parseJoinReorderingStrategy,
  parseMaxReorderedJoins,
  parsePartitionCount,
  spatialPartitionCount,
  sessionPropertyValue,
} from '../sql/session-properties.js';
import {
  planQuery,
  type JoinSource,
  type JsonTableSource,
  type QueryPostProcessPlan,
  type PlanSource,
  type QueryPlan,
  type RelationSource,
  type ScanSource,
  type SampleSource,
  type SelectPlan,
  type SubquerySource,
  type PlannedTableFunctionArgument,
  type TableFunctionSource,
  type UnnestSource,
} from './plan.js';
import { SplitScheduler } from './scheduler.js';
import { TopN } from './top-n.js';
import type { ExecutionProgress, ExchangeSink, ExchangeTarget, PartitionedJoinTask, Projection } from './task.js';
import { addInput, createAccumulator, encodeAccumulator, finalizeAccumulator, mergeAccumulator } from './aggregation.js';
import { evaluateWindowedRows } from './window.js';
import { evaluateMatchRecognize } from './match-recognize.js';
import { LocalWorker, type Worker } from './worker.js';
import { hashJoinKey, joinPartitionForKey } from './join-hash.js';
import { decimalCanonicalString, decimalFromString, decimalRescale, decimalToString } from '../sql/decimal.js';
import { numberCanonicalString, numberFromString, numberToDouble } from '../sql/number.js';
import { binaryKey, checkedInteger, normalizeUuid } from '../sql/primitives.js';
import { commonTemporalType, formatTemporalValue, isTemporalType, temporalComparisonKey, temporalValue } from '../sql/temporal.js';
import { castInterval, intervalToMilliseconds, intervalToString, intervalTypeParameters, isIntervalType } from '../sql/interval.js';
import { trimCharPadding } from '../sql/characters.js';
import { INFORMATION_SCHEMA_SCHEMA } from '../connectors/information-schema.js';
import { coerceNestedValue, parseComplexType, trinoGroupingKey, trinoGroupingValueKey, trinoValueKey } from '../sql/complex.js';

export interface PreparedQuery {
  readonly columns: readonly QueryColumn[];
  readonly rows: AsyncIterable<readonly TrinoValue[]>;
  readonly progress: ExecutionProgress;
  readonly updateType?: string;
  readonly updateCount?: number;
  readonly addedPrepare?: string;
  readonly deallocatedPrepare?: string;
  readonly setCatalog?: string;
  readonly setSchema?: string;
  readonly setSession?: string;
  readonly setAuthorizationUser?: string;
  readonly resetAuthorizationUser?: boolean;
  readonly setPath?: string;
  readonly setRole?: string;
  readonly clearSession?: string;
  readonly startedTransactionId?: string;
  readonly clearTransactionId?: boolean;
}

interface MergeProjectionLayout {
  readonly targetIdIndex: number;
  readonly sourceIdIndex: number;
  readonly actionCodeIndex: number;
  readonly targetValueIndexes: readonly number[];
  readonly insertValueIndexes: readonly number[];
}

interface ExplainNode {
  readonly name: string;
  readonly details: readonly string[];
  readonly children: readonly ExplainNode[];
}

export class QueryEngine {
  private readonly scheduler: SplitScheduler;
  private readonly transactionWorker: LocalWorker;
  private readonly workers: readonly Worker[];
  readonly #transactions = new Map<string, { readonly readOnly: boolean }>();
  #activeQueries = 0;
  #catalogMutationInProgress = false;
  private readonly recursiveInputs = new WeakMap<ExecutionProgress, Map<number, readonly (readonly TrinoValue[])[]>>();

  constructor(
    private readonly catalogs: CatalogManager,
    workers?: readonly Worker[],
    maxConcurrentTasks?: number,
    private readonly defaultPath?: string,
    private readonly checkCanImpersonateUser?: SessionAuthorizationCheck,
  ) {
    this.workers = workers ?? [new LocalWorker('local', catalogs)];
    this.transactionWorker = new LocalWorker('local-transaction', catalogs);
    this.scheduler = new SplitScheduler(this.workers, maxConcurrentTasks);
  }

  queryStarted(): void {
    this.#activeQueries++;
  }

  queryFinished(): void {
    this.#activeQueries = Math.max(0, this.#activeQueries - 1);
  }

  async prepare(
    sql: string,
    session: SessionContext,
    signal: AbortSignal,
    queryId: string,
    queryStartTime = Date.now(),
    preparedStatementStack: readonly string[] = [],
  ): Promise<PreparedQuery> {
    if ((session.path === undefined || session.path.trim().length === 0) && this.defaultPath !== undefined) {
      session = { ...session, path: this.defaultPath };
    }
    const inlineFunctionScope = await this.loadInlineFunctionScope(session, collectFunctionCallNames(sql));
    const statement = parseStatement(sql, inlineFunctionScope);
    const evaluationContext = createQueryEvaluationContext(session, queryStartTime);
    if (this.#catalogMutationInProgress) throw new SqlParseError('Catalog management is in progress', 0);
    if (statement.kind === 'startTransaction') return this.startTransaction(statement, session);
    if (statement.kind === 'commit') return this.commitTransaction(statement, session);
    if (statement.kind === 'rollback') return this.rollbackTransaction(statement, session);
    if (session.transactionId !== undefined && !this.#transactions.has(session.transactionId)) {
      throw new SqlParseError(`Transaction ${session.transactionId} is not active`, 0);
    }
    if (statement.kind === 'createCatalog') return this.prepareCreateCatalog(statement, session, evaluationContext);
    if (statement.kind === 'dropCatalog') return this.prepareDropCatalog(statement, session);
    if (statement.kind === 'createFunction') return this.prepareCreateFunction(statement, session);
    if (statement.kind === 'dropFunction') return this.prepareDropFunction(statement, session);
    if (statement.kind === 'createRole') return this.prepareCreateRole(statement, session);
    if (statement.kind === 'dropRole') return this.prepareDropRole(statement, session);
    if (statement.kind === 'grantRoles') return this.prepareGrantRoles(statement, session);
    if (statement.kind === 'revokeRoles') return this.prepareRevokeRoles(statement, session);
    if (statement.kind === 'grantPrivileges') return this.prepareGrantPrivileges(statement, session);
    if (statement.kind === 'revokePrivileges') return this.prepareRevokePrivileges(statement, session);
    if (statement.kind === 'denyPrivileges') return this.prepareDenyPrivileges(statement, session);
    if (statement.kind === 'setRole') return this.prepareSetRole(statement, session);
    if (statement.kind === 'analyze') return this.prepareAnalyze(statement, session, evaluationContext);
    if (statement.kind === 'call') return this.prepareCall(statement, session, signal, evaluationContext);
    if (statement.kind === 'comment') return this.prepareComment(statement, session);
    if (statement.kind === 'alterSchema') return this.prepareAlterSchema(statement, session);
    if (statement.kind === 'createBranch') return this.prepareCreateBranch(statement, session, evaluationContext);
    if (statement.kind === 'alterBranch') return this.prepareAlterBranch(statement, session);
    if (statement.kind === 'dropBranch') return this.prepareDropBranch(statement, session);
    if (statement.kind === 'alterView') return this.prepareAlterView(statement, session);
    if (statement.kind === 'alterMaterializedView') {
      return this.prepareAlterMaterializedView(statement, session, signal, evaluationContext);
    }
    if (statement.kind === 'prepare') return this.preparePreparedStatement(statement);
    if (statement.kind === 'execute') {
      return this.executePreparedStatement(statement, session, signal, queryId, evaluationContext, preparedStatementStack);
    }
    if (statement.kind === 'executeImmediate') {
      return this.executeImmediateStatement(statement, session, signal, queryId, evaluationContext, preparedStatementStack);
    }
    if (statement.kind === 'describeInput') return this.prepareDescribeInput(statement, session, evaluationContext);
    if (statement.kind === 'describeOutput') return this.prepareDescribeOutput(statement, session, evaluationContext);
    if (statement.kind === 'deallocatePrepare') return this.deallocatePreparedStatement(statement, session);
    if (statement.kind === 'use') return this.prepareUse(statement, session);
    if (statement.kind === 'setSession') return this.prepareSetSession(statement, session, evaluationContext);
    if (statement.kind === 'resetSession') return this.prepareResetSession(statement, session);
    if (statement.kind === 'setSessionAuthorization') return this.prepareSetSessionAuthorization(statement, session);
    if (statement.kind === 'resetSessionAuthorization') return this.prepareResetSessionAuthorization(session);
    if (statement.kind === 'setPath') return this.prepareSetPath(statement, session);
    if (statement.kind === 'setTimeZone') return this.prepareSetTimeZone(statement, evaluationContext);
    if (statement.kind === 'query') return this.prepareQuery(statement, session, signal, queryId, evaluationContext);
    if (statement.kind === 'explain') return this.prepareExplain(statement, session, evaluationContext);
    if (statement.kind === 'explainAnalyze') {
      return this.prepareExplainAnalyze(statement, session, signal, queryId, evaluationContext);
    }
    if (statement.kind === 'alterTable') return this.prepareAlterTable(statement, session, signal, evaluationContext);
    if (statement.kind === 'createTable') return this.prepareCreateTable(statement, session, signal, queryId, evaluationContext);
    if (statement.kind === 'createView') return this.prepareCreateView(statement, session, evaluationContext);
    if (statement.kind === 'createMaterializedView') {
      return this.prepareCreateMaterializedView(statement, session, evaluationContext);
    }
    if (statement.kind === 'createSchema') return this.prepareCreateSchema(statement, session, evaluationContext);
    if (statement.kind === 'dropSchema') return this.prepareDropSchema(statement, session);
    if (statement.kind === 'dropTable') return this.prepareDropTable(statement, session, signal);
    if (statement.kind === 'dropView') return this.prepareDropView(statement, session);
    if (statement.kind === 'dropMaterializedView') return this.prepareDropMaterializedView(statement, session);
    if (statement.kind === 'refreshMaterializedView') {
      return this.prepareRefreshMaterializedView(statement, session, signal, queryId, evaluationContext);
    }
    if (statement.kind === 'insert') return this.prepareInsert(statement, session, signal, queryId, evaluationContext);
    if (statement.kind === 'truncate') return this.prepareTruncate(statement, session, signal);
    if (statement.kind === 'update' || statement.kind === 'delete') {
      return this.prepareMutation(statement, session, signal, queryId, evaluationContext);
    }
    if (statement.kind === 'merge') return this.prepareMerge(statement, session, signal, queryId, evaluationContext);
    return this.prepareShow(statement, session, evaluationContext);
  }

  private preparePreparedStatement(statement: PrepareStatement): PreparedQuery {
    return {
      ...emptyPreparedQuery('PREPARE'),
      addedPrepare: `${statement.name}=${encodeURIComponent(statement.statement)}`,
    };
  }

  private async prepareDescribeInput(
    statement: DescribeInputStatement,
    session: SessionContext,
    evaluationContext: QueryEvaluationContext,
  ): Promise<PreparedQuery> {
    const prepared = findPreparedStatement(session.preparedStatements, statement.name);
    if (prepared === undefined) throw new SqlParseError(`Prepared statement ${statement.name} does not exist`, 0);
    const parameterCount = parameterMarkerCount(prepared.statement);
    let types: readonly TrinoType[] = Array.from({ length: parameterCount }, () => 'unknown' as const);
    const functionScope = await this.loadInlineFunctionScope(session, collectFunctionCallNames(prepared.statement));
    const preparedStatement = parseStatement(replaceSqlParameterMarkers(prepared.statement, 'NULL'), functionScope);
    if (preparedStatement.kind === 'query') {
      const planned = await this.planDescribedQuery(prepared.statement, session, evaluationContext);
      types = inferParameterTypes(planned.plan, parameterCount);
    }
    return valuesPreparedQuery(describeInputColumns, types.map((type, position) => [position, type]));
  }

  private async prepareDescribeOutput(
    statement: DescribeOutputStatement,
    session: SessionContext,
    evaluationContext: QueryEvaluationContext,
  ): Promise<PreparedQuery> {
    const prepared = statement.source.kind === 'prepared'
      ? findPreparedStatement(session.preparedStatements, statement.source.name)
      : undefined;
    const sql = statement.source.kind === 'query' ? statement.source.sql : prepared?.statement;
    if (sql === undefined) {
      throw new SqlParseError(`Prepared statement ${statement.source.kind === 'prepared' ? statement.source.name : ''} does not exist`, 0);
    }
    if (prepared !== undefined) {
      const functionScope = await this.loadInlineFunctionScope(session, collectFunctionCallNames(sql));
      const parsed = parseStatement(replaceSqlParameterMarkers(sql, 'NULL'), functionScope);
      if (parsed.kind === 'createTable') {
        const rows = parsed.query === undefined ? [] : [['rows', '', '', '', 'bigint', 8, false] as const];
        return valuesPreparedQuery(describeOutputMetadataColumns, rows);
      }
      if (parsed.kind !== 'query') return valuesPreparedQuery(describeOutputMetadataColumns, []);
    }
    const { query, plan } = await this.planDescribedQuery(sql, session, evaluationContext);
    const rows = describeOutputColumns(plan, query);
    return valuesPreparedQuery(describeOutputMetadataColumns, rows);
  }

  private async planDescribedQuery(
    sql: string,
    session: SessionContext,
    evaluationContext: QueryEvaluationContext,
  ): Promise<{ readonly query: QueryStatement; readonly plan: QueryPlan }> {
    const functionScope = await this.loadInlineFunctionScope(session, collectFunctionCallNames(sql));
    const query = parseQuery(sql, functionScope, true);
    const querySession = applyQuerySessionProperties(query, session, evaluationContext);
    const queryEvaluationContext = createQueryEvaluationContext(querySession, evaluationContext.queryStartTime);
    const plan = await planQuery(
      withoutQuerySessionProperties(query),
      this.catalogs,
      querySession,
      new Map(),
      undefined,
      [],
      queryEvaluationContext,
    );
    return { query, plan };
  }

  private async loadInlineFunctionScope(
    session: SessionContext,
    functionNames: readonly string[],
  ): Promise<ReadonlyMap<string, readonly InlineFunctionDefinition[]>> {
    const scope = new Map<string, InlineFunctionDefinition[]>();
    const activeCatalog = session.catalog ?? this.catalogs.listCatalogs()[0];
    const activeSchema = session.schema ?? 'default';
    const searchPath = session.path === undefined || session.path.trim().length === 0
      ? []
      : parseSqlPath(session.path);
    const add = (name: string, definition: InlineFunctionDefinition): void => {
      const key = normalizeName(name);
      const overloads = scope.get(key) ?? [];
      const signature = functionParameterSignature(definition);
      if (!overloads.some((candidate) => functionParameterSignature(candidate) === signature)) {
        overloads.push(definition);
        scope.set(key, overloads);
      }
    };

    const targets = new Map<string, {
      readonly catalog: string;
      readonly schema: string;
      readonly names: Set<string>;
      readonly unqualifiedNames: Set<string>;
    }>();
    const addTarget = (catalog: string, schema: string, name: string, unqualified = false): void => {
      const key = `${normalizeName(catalog)}.${normalizeName(schema)}`;
      const existing = targets.get(key);
      if (existing === undefined) {
        targets.set(key, {
          catalog,
          schema,
          names: new Set([normalizeName(name)]),
          unqualifiedNames: new Set(unqualified ? [normalizeName(name)] : []),
        });
      } else {
        existing.names.add(normalizeName(name));
        if (unqualified) existing.unqualifiedNames.add(normalizeName(name));
      }
    };
    for (const functionName of functionNames) {
      const parts = functionName.split('.');
      if (parts.length === 1) {
        if (searchPath.length > 0) {
          for (const element of searchPath) {
            const catalog = element.catalog ?? activeCatalog;
            if (catalog !== undefined) addTarget(catalog, element.schema, parts[0]!, true);
          }
        } else if (activeCatalog !== undefined) {
          addTarget(activeCatalog, activeSchema, parts[0]!, true);
        }
      } else if (parts.length === 2 && activeCatalog !== undefined) {
        addTarget(activeCatalog, parts[0]!, parts[1]!);
      } else if (parts.length === 3) {
        addTarget(parts[0]!, parts[1]!, parts[2]!);
      }
    }

    for (const { catalog, schema, names, unqualifiedNames } of targets.values()) {
      let connector: Connector;
      try {
        connector = this.catalogs.get(catalog, session.transactionId);
      } catch {
        connector = this.catalogs.get(catalog);
      }
      if (connector.listFunctions === undefined) continue;
      const functions = await connector.listFunctions(schema);
      for (const stored of functions) {
        const functionName = stored.definition.name;
        if (!names.has(normalizeName(functionName))) continue;
        add(`${catalog}.${schema}.${functionName}`, stored.definition);
        if (normalizeName(catalog) === normalizeName(activeCatalog ?? '')) {
          add(`${schema}.${functionName}`, stored.definition);
          if (normalizeName(schema) === normalizeName(activeSchema)) add(functionName, stored.definition);
        }
        if (unqualifiedNames.has(normalizeName(functionName))) add(functionName, stored.definition);
      }
    }
    return scope;
  }

  private async prepareCreateFunction(statement: CreateFunctionStatement, session: SessionContext): Promise<PreparedQuery> {
    const target = resolveStatementTarget(statement.name, this.catalogs, session);
    ensureWritableSchema(target.catalog, target.schema);
    await checkCanManageFunctionAccess(
      target.connector,
      'CREATE', target.schema, target.table, toConnectorSessionForStatement(session, target.catalog, target.schema),
    );
    const createFunction = target.connector.createFunction;
    if (createFunction === undefined) throw new Error(`Connector ${target.catalog} does not support catalog functions`);
    await createFunction.call(target.connector, target.schema, {
      definition: statement.definition,
      createSql: statement.createSql,
    }, statement.replace);
    return emptyPreparedQuery('CREATE FUNCTION');
  }

  private async prepareDropFunction(statement: DropFunctionStatement, session: SessionContext): Promise<PreparedQuery> {
    const target = resolveStatementTarget(statement.name, this.catalogs, session);
    ensureWritableSchema(target.catalog, target.schema);
    await checkCanManageFunctionAccess(
      target.connector,
      'DROP', target.schema, target.table, toConnectorSessionForStatement(session, target.catalog, target.schema),
    );
    const dropFunction = target.connector.dropFunction;
    if (dropFunction === undefined) throw new Error(`Connector ${target.catalog} does not support catalog functions`);
    await dropFunction.call(
      target.connector,
      target.schema,
      target.table,
      statement.parameterTypes,
      statement.ifExists,
    );
    return emptyPreparedQuery('DROP FUNCTION');
  }

  private async prepareCreateRole(statement: CreateRoleStatement, session: SessionContext): Promise<PreparedQuery> {
    ensureSecurityOperationOutsideTransaction(session, 'CREATE ROLE');
    await this.checkCatalogRoleAccess(statement.catalog, 'CREATE', [statement.role], session);
    const operations = this.requireRoleOperations(statement.catalog);
    const admin = statement.admin === undefined
      ? { kind: 'USER', name: session.user } as const
      : resolveRolePrincipal(statement.admin, session, statement.catalog);
    await operations.createRole(statement.role, admin);
    return emptyPreparedQuery('CREATE ROLE');
  }

  private async prepareDropRole(statement: DropRoleStatement, session: SessionContext): Promise<PreparedQuery> {
    ensureSecurityOperationOutsideTransaction(session, 'DROP ROLE');
    await this.checkCatalogRoleAccess(statement.catalog, 'DROP', [statement.role], session);
    const operations = this.requireRoleOperations(statement.catalog);
    await operations.dropRole(statement.role, statement.ifExists);
    return emptyPreparedQuery('DROP ROLE');
  }

  private async prepareGrantRoles(statement: GrantRolesStatement, session: SessionContext): Promise<PreparedQuery> {
    ensureSecurityOperationOutsideTransaction(session, 'GRANT role');
    await this.checkCatalogRoleAccess(statement.catalog, 'GRANT', statement.roles, session);
    const operations = this.requireRoleOperations(statement.catalog);
    const grantor = statement.grantor === undefined
      ? { kind: 'USER', name: session.user } as const
      : resolveRolePrincipal(statement.grantor, session, statement.catalog);
    const grantees = statement.grantees.map((principal) => resolveRolePrincipal(principal, session, statement.catalog));
    await operations.grantRoles(statement.roles, grantees, grantor, statement.adminOption);
    return emptyPreparedQuery('GRANT ROLE');
  }

  private async prepareRevokeRoles(statement: RevokeRolesStatement, session: SessionContext): Promise<PreparedQuery> {
    ensureSecurityOperationOutsideTransaction(session, 'REVOKE role');
    await this.checkCatalogRoleAccess(statement.catalog, 'REVOKE', statement.roles, session);
    const operations = this.requireRoleOperations(statement.catalog);
    const grantor = statement.grantor === undefined
      ? { kind: 'USER', name: session.user } as const
      : resolveRolePrincipal(statement.grantor, session, statement.catalog);
    const grantees = statement.grantees.map((principal) => resolveRolePrincipal(principal, session, statement.catalog));
    await operations.revokeRoles(statement.roles, grantees, grantor, statement.adminOptionOnly);
    return emptyPreparedQuery('REVOKE ROLE');
  }

  private async prepareGrantPrivileges(statement: GrantPrivilegesStatement, session: SessionContext): Promise<PreparedQuery> {
    ensureSecurityOperationOutsideTransaction(session, 'GRANT privilege');
    const target = resolvePrivilegeObject(statement.object, this.catalogs, session);
    ensureWritableSchema(target.catalog, target.object.schema);
    await this.requireExistingPrivilegeObject(target.catalog, target.connector, target.object);
    const operations = this.requirePrivilegeOperations(target.catalog);
    const grantees = statement.grantees.map((principal) => resolveRolePrincipal(principal, session, target.catalog));
    const connectorSession = toConnectorSessionForStatement(session, target.catalog, target.object.schema);
    await target.connector.checkCanManagePrivileges?.(
      'GRANT', target.object, statement.privileges, grantees, connectorSession,
    );
    await operations.grantPrivileges(
      target.object,
      statement.privileges,
      grantees,
      { kind: 'USER', name: session.user },
      statement.grantOption,
    );
    return emptyPreparedQuery('GRANT');
  }

  private async prepareRevokePrivileges(statement: RevokePrivilegesStatement, session: SessionContext): Promise<PreparedQuery> {
    ensureSecurityOperationOutsideTransaction(session, 'REVOKE privilege');
    const target = resolvePrivilegeObject(statement.object, this.catalogs, session);
    ensureWritableSchema(target.catalog, target.object.schema);
    await this.requireExistingPrivilegeObject(target.catalog, target.connector, target.object);
    const operations = this.requirePrivilegeOperations(target.catalog);
    const grantees = statement.grantees.map((principal) => resolveRolePrincipal(principal, session, target.catalog));
    const connectorSession = toConnectorSessionForStatement(session, target.catalog, target.object.schema);
    await target.connector.checkCanManagePrivileges?.(
      statement.grantOptionOnly ? 'REVOKE_GRANT_OPTION' : 'REVOKE',
      target.object,
      statement.privileges,
      grantees,
      connectorSession,
    );
    await operations.revokePrivileges(
      target.object,
      statement.privileges,
      grantees,
      { kind: 'USER', name: session.user },
      statement.grantOptionOnly,
    );
    return emptyPreparedQuery('REVOKE');
  }

  private async prepareDenyPrivileges(statement: DenyPrivilegesStatement, session: SessionContext): Promise<PreparedQuery> {
    ensureSecurityOperationOutsideTransaction(session, 'DENY privilege');
    const target = resolvePrivilegeObject(statement.object, this.catalogs, session);
    ensureWritableSchema(target.catalog, target.object.schema);
    await this.requireExistingPrivilegeObject(target.catalog, target.connector, target.object);
    const denyPrivileges = target.connector.denyPrivileges;
    if (denyPrivileges === undefined) throw new Error(`Connector ${target.catalog} does not support DENY`);
    const grantees = statement.grantees.map((principal) => resolveRolePrincipal(principal, session, target.catalog));
    const connectorSession = toConnectorSessionForStatement(session, target.catalog, target.object.schema);
    await target.connector.checkCanManagePrivileges?.(
      'DENY', target.object, statement.privileges, grantees, connectorSession,
    );
    await denyPrivileges.call(
      target.connector,
      target.object,
      statement.privileges,
      grantees,
      { kind: 'USER', name: session.user },
    );
    return emptyPreparedQuery('DENY');
  }

  private requirePrivilegeOperations(catalog: string): PrivilegeOperations {
    const operations = this.catalogs.getPrivilegeOperations(catalog);
    if (operations === undefined) throw new Error(`Connector ${catalog} does not support privilege management`);
    return operations;
  }

  private async requireExistingPrivilegeObject(
    catalog: string,
    connector: Connector,
    object: PrivilegeObject,
  ): Promise<void> {
    const schemas = await connector.listSchemas();
    if (!schemas.some((schema) => normalizeName(schema) === normalizeName(object.schema))) {
      throw new Error(`Schema ${catalog}.${object.schema} does not exist`);
    }
    if (object.kind === 'SCHEMA') return;
    const table = await connector.getTable(object.schema, object.table);
    const view = await connector.getView?.(object.schema, object.table);
    const materializedView = await connector.getMaterializedView?.(object.schema, object.table);
    if (table === undefined && view === undefined && materializedView === undefined) {
      throw new Error(`Table ${catalog}.${object.schema}.${object.table} does not exist`);
    }
  }

  private async prepareSetRole(statement: SetRoleStatement, session: SessionContext): Promise<PreparedQuery> {
    const operations = this.requireRoleOperations(statement.catalog);
    if (statement.role !== 'ALL' && statement.role !== 'NONE') {
      const availableRoles = await operations.listRoles();
      if (!availableRoles.some((role) => normalizeName(role) === normalizeName(statement.role))) {
        throw new Error(`Role ${statement.role} does not exist`);
      }
      const grantedRoles = await rolesGrantedToUser(operations, session.user);
      if (!grantedRoles.has(normalizeName(statement.role))) {
        throw new Error(`Role ${statement.role} has not been granted to user ${session.user}`);
      }
    }
    const scope = statement.catalog ?? 'system';
    const selected = statement.role === 'ALL' || statement.role === 'NONE'
      ? statement.role
      : normalizeName(statement.role);
    return {
      ...emptyPreparedQuery('SET ROLE'),
      setRole: `${encodeURIComponent(scope)}=ROLE{${encodeURIComponent(selected)}}`,
    };
  }

  private async prepareSetSessionAuthorization(
    statement: SetSessionAuthorizationStatement,
    session: SessionContext,
  ): Promise<PreparedQuery> {
    ensureSessionAuthorizationSupported(session, 'SET SESSION AUTHORIZATION');
    ensureSecurityOperationOutsideTransaction(session, 'SET SESSION AUTHORIZATION');
    if (statement.user.length === 0) throw new Error('Authorization user cannot be empty');
    const originalUser = session.originalUser ?? session.user;
    if (originalUser !== statement.user) {
      if (this.checkCanImpersonateUser === undefined) {
        throw new Error(`User ${originalUser} is not authorized to impersonate user ${statement.user}`);
      }
      await this.checkCanImpersonateUser(originalUser, statement.user);
    }
    return {
      ...emptyPreparedQuery('SET SESSION AUTHORIZATION'),
      setAuthorizationUser: statement.user,
    };
  }

  private prepareResetSessionAuthorization(session: SessionContext): PreparedQuery {
    ensureSessionAuthorizationSupported(session, 'RESET SESSION AUTHORIZATION');
    ensureSecurityOperationOutsideTransaction(session, 'RESET SESSION AUTHORIZATION');
    return {
      ...emptyPreparedQuery('RESET SESSION AUTHORIZATION'),
      resetAuthorizationUser: true,
    };
  }

  private requireRoleOperations(catalog?: string): RoleOperations {
    const operations = this.catalogs.getRoleOperations(catalog);
    if (operations === undefined) {
      throw new Error(catalog === undefined
        ? 'System role management is not supported'
        : `Connector ${catalog} does not support role management`);
    }
    return operations;
  }

  private async checkCatalogRoleAccess(
    catalog: string | undefined,
    action: 'CREATE' | 'DROP' | 'GRANT' | 'REVOKE',
    roles: readonly string[],
    session: SessionContext,
  ): Promise<void> {
    if (catalog === undefined) return;
    const connector = this.catalogs.get(catalog);
    await connector.checkCanManageRoles?.(
      action,
      roles,
      toConnectorSessionForStatement(session, catalog, session.schema ?? 'default'),
    );
  }

  private async executePreparedStatement(
    statement: ExecuteStatement,
    session: SessionContext,
    signal: AbortSignal,
    queryId: string,
    evaluationContext: QueryEvaluationContext,
    preparedStatementStack: readonly string[],
  ): Promise<PreparedQuery> {
    const key = normalizeName(statement.name);
    if (preparedStatementStack.includes(key)) {
      throw new SqlParseError(`Prepared statement ${statement.name} recursively executes itself`, 0);
    }
    if (preparedStatementStack.length >= 64) {
      throw new SqlParseError('Prepared statement execution exceeds the maximum nesting depth of 64', 0);
    }
    const prepared = findPreparedStatement(session.preparedStatements, statement.name);
    if (prepared === undefined) throw new SqlParseError(`Prepared statement ${statement.name} does not exist`, 0);
    let boundSql: string;
    try {
      boundSql = bindSqlParameters(prepared.statement, statement.parameters);
    } catch (error) {
      throw new SqlParseError(error instanceof Error ? error.message : String(error), 0);
    }
    return this.prepare(
      boundSql,
      session,
      signal,
      queryId,
      evaluationContext.queryStartTime,
      [...preparedStatementStack, key],
    );
  }

  private async executeImmediateStatement(
    statement: ExecuteImmediateStatement,
    session: SessionContext,
    signal: AbortSignal,
    queryId: string,
    evaluationContext: QueryEvaluationContext,
    preparedStatementStack: readonly string[],
  ): Promise<PreparedQuery> {
    let boundSql: string;
    try {
      boundSql = bindSqlParameters(statement.statement, statement.parameters, 'EXECUTE IMMEDIATE');
    } catch (error) {
      throw new SqlParseError(error instanceof Error ? error.message : String(error), 0);
    }
    return this.prepare(boundSql, session, signal, queryId, evaluationContext.queryStartTime, preparedStatementStack);
  }

  private deallocatePreparedStatement(statement: DeallocatePrepareStatement, session: SessionContext): PreparedQuery {
    const prepared = findPreparedStatement(session.preparedStatements, statement.name);
    if (prepared === undefined) {
      throw new SqlParseError(`Prepared statement ${statement.name} does not exist`, 0);
    }
    return {
      ...emptyPreparedQuery('DEALLOCATE PREPARE'),
      deallocatedPrepare: prepared.name,
    };
  }

  private async prepareUse(statement: UseStatement, session: SessionContext): Promise<PreparedQuery> {
    const catalog = statement.catalog ?? session.catalog ?? this.catalogs.listCatalogs()[0];
    if (catalog === undefined) throw new SqlParseError('USE requires a registered catalog', 0);
    const connector = this.catalogs.get(catalog, session.transactionId);
    const schemas = await connector.listSchemas();
    const schema = schemas.find((candidate) => normalizeName(candidate) === normalizeName(statement.schema));
    if (schema === undefined && normalizeName(statement.schema) !== INFORMATION_SCHEMA_SCHEMA) {
      throw new SqlParseError(`Schema ${statement.schema} does not exist in catalog ${catalog}`, 0);
    }
    return {
      ...emptyPreparedQuery('USE'),
      ...(statement.catalog !== undefined || session.catalog === undefined ? { setCatalog: catalog } : {}),
      setSchema: schema ?? statement.schema,
    };
  }

  private prepareSetSession(
    statement: SetSessionStatement,
    session: SessionContext,
    evaluationContext: QueryEvaluationContext,
  ): PreparedQuery {
    let value: TrinoValue;
    try {
      value = evaluate(statement.expression, {}, evaluationContext);
    } catch (error) {
      throw new SqlParseError(error instanceof Error ? error.message : String(error), 0);
    }
    const serialized = sessionPropertyValue(value);
    const normalizedName = normalizeName(statement.name);
    if (normalizedName === 'join_distribution_type') parseJoinDistributionType(serialized);
    if (normalizedName === 'join_max_broadcast_table_size') parseDataSizeBytes(serialized);
    if (normalizedName === 'join_reordering_strategy') parseJoinReorderingStrategy(serialized);
    if (normalizedName === 'max_reordered_joins') parseMaxReorderedJoins(serialized);
    if (normalizedName === 'max_hash_partition_count' || normalizedName === 'fault_tolerant_execution_max_partition_count') parsePartitionCount(serialized, normalizedName);
    return {
      ...emptyPreparedQuery('SET SESSION'),
      setSession: `${matchingSessionPropertyName(session, statement.name)}=${encodeURIComponent(serialized)}`,
    };
  }

  private prepareResetSession(statement: ResetSessionStatement, session: SessionContext): PreparedQuery {
    return {
      ...emptyPreparedQuery('RESET SESSION'),
      clearSession: matchingSessionPropertyName(session, statement.name),
    };
  }

  private async prepareSetPath(statement: SetPathStatement, session: SessionContext): Promise<PreparedQuery> {
    if (!session.clientCapabilities?.some((capability) => normalizeName(capability) === 'path')) {
      throw new Error('SET PATH is not supported by this client');
    }
    for (const element of statement.path) {
      const catalog = element.catalog ?? session.catalog;
      if (catalog === undefined) {
        throw new SqlParseError('Catalog must be specified for each path element when the session catalog is not set', 0);
      }
      const connector = this.catalogs.get(catalog, session.transactionId);
      const schemas = await connector.listSchemas();
      if (normalizeName(element.schema) !== INFORMATION_SCHEMA_SCHEMA
        && !schemas.some((schema) => normalizeName(schema) === normalizeName(element.schema))) {
        throw new Error(`Schema ${element.schema} does not exist in catalog ${catalog}`);
      }
    }
    return { ...emptyPreparedQuery('SET PATH'), setPath: statement.rawPath };
  }

  private prepareSetTimeZone(
    statement: SetTimeZoneStatement,
    evaluationContext: QueryEvaluationContext,
  ): PreparedQuery {
    if (statement.expression === undefined) {
      return { ...emptyPreparedQuery('SET TIME ZONE'), clearSession: 'time_zone' };
    }
    let value: TrinoValue;
    try {
      value = evaluate(statement.expression, {}, evaluationContext);
    } catch (error) {
      throw new SqlParseError(error instanceof Error ? error.message : String(error), 0);
    }
    const timeZone = timeZoneFromValue(value);
    return {
      ...emptyPreparedQuery('SET TIME ZONE'),
      setSession: `time_zone=${encodeURIComponent(timeZone)}`,
    };
  }

  private async startTransaction(statement: StartTransactionStatement, session: SessionContext): Promise<PreparedQuery> {
    if (session.transactionId !== undefined) throw new SqlParseError('A transaction is already active', 0);
    const transactionId = randomUUID();
    await this.catalogs.beginTransaction(transactionId, statement.readOnly);
    const workers = statement.readOnly ? this.transactionWorkers() : [];
    const begunWorkers: Worker[] = [];
    try {
      for (const worker of workers) {
        if (worker.beginTransaction === undefined) {
          throw new SqlParseError(`Worker ${worker.id} does not support read-only transactions`, 0);
        }
        await worker.beginTransaction(transactionId, true);
        begunWorkers.push(worker);
      }
    } catch (error) {
      await Promise.allSettled(begunWorkers.map((worker) => worker.rollbackTransaction?.(transactionId)));
      await this.catalogs.rollbackTransaction(transactionId);
      throw error;
    }
    this.#transactions.set(transactionId, { readOnly: statement.readOnly });
    return {
      ...emptyPreparedQuery('START TRANSACTION'),
      startedTransactionId: transactionId,
    };
  }

  private async prepareCreateCatalog(
    statement: CreateCatalogStatement,
    session: SessionContext,
    evaluationContext: QueryEvaluationContext,
  ): Promise<PreparedQuery> {
    if (session.transactionId !== undefined || this.#transactions.size > 0) {
      throw new SqlParseError('Catalogs cannot be created while transactions are active', 0);
    }
    if (this.#catalogMutationInProgress) throw new SqlParseError('Catalog management is in progress', 0);
    const properties = catalogPropertiesForStatement(statement, evaluationContext);
    this.#catalogMutationInProgress = true;
    const createdWorkers: Worker[] = [];
    let createdOnCoordinator = false;
    try {
      await this.catalogs.createCatalog(statement.name, statement.connectorType, properties);
      createdOnCoordinator = true;
      for (const worker of this.catalogWorkers()) {
        if (worker.createCatalog === undefined) {
          throw new SqlParseError(`Worker ${worker.id} does not support dynamic catalogs`, 0);
        }
        await worker.createCatalog(statement.name, statement.connectorType, properties);
        createdWorkers.push(worker);
      }
    } catch (error) {
      await Promise.allSettled(createdWorkers.map((worker) => worker.dropCatalog?.(statement.name)));
      if (createdOnCoordinator) await this.catalogs.dropCatalog(statement.name, true).catch(() => false);
      throw error;
    } finally {
      this.#catalogMutationInProgress = false;
    }
    return emptyPreparedQuery('CREATE CATALOG');
  }

  private async prepareDropCatalog(statement: DropCatalogStatement, session: SessionContext): Promise<PreparedQuery> {
    if (session.transactionId !== undefined || this.#transactions.size > 0) {
      throw new SqlParseError('Catalogs cannot be dropped while transactions are active', 0);
    }
    if (this.#activeQueries > 1) {
      throw new SqlParseError('Finish active queries before dropping a catalog', 0);
    }
    if (this.#catalogMutationInProgress) throw new SqlParseError('Catalog management is in progress', 0);
    if (!this.catalogs.isDynamicCatalog(statement.name)) {
      throw new SqlParseError(`Catalog ${statement.name} is not dynamically managed`, 0);
    }
    const definition = this.catalogs.getDynamicCatalogDefinition(statement.name);
    if (definition === undefined) throw new SqlParseError(`Catalog ${statement.name} does not exist`, 0);
    this.#catalogMutationInProgress = true;
    const droppedWorkers: Worker[] = [];
    try {
      for (const worker of this.catalogWorkers()) {
        if (worker.dropCatalog === undefined) {
          throw new SqlParseError(`Worker ${worker.id} does not support dynamic catalogs`, 0);
        }
        await worker.dropCatalog(statement.name);
        droppedWorkers.push(worker);
      }
      await this.catalogs.dropCatalog(statement.name);
    } catch (error) {
      await Promise.allSettled(droppedWorkers.map((worker) => worker.createCatalog?.(
        statement.name,
        definition.connectorType,
        definition.properties,
      )));
      throw error;
    } finally {
      this.#catalogMutationInProgress = false;
    }
    return emptyPreparedQuery('DROP CATALOG');
  }

  private async commitTransaction(_statement: CommitStatement, session: SessionContext): Promise<PreparedQuery> {
    const transactionId = this.activeTransactionId(session);
    const transaction = this.#transactions.get(transactionId);
    if (transaction === undefined) throw new SqlParseError(`Transaction ${transactionId} is not active`, 0);
    await this.catalogs.prepareTransaction(transactionId);
    if (transaction.readOnly) {
      for (const worker of this.transactionWorkers()) await worker.prepareTransaction?.(transactionId);
    }
    await this.catalogs.commitTransaction(transactionId);
    if (transaction.readOnly) {
      for (const worker of this.transactionWorkers()) await worker.commitTransaction?.(transactionId);
    }
    this.#transactions.delete(transactionId);
    return { ...emptyPreparedQuery('COMMIT'), clearTransactionId: true };
  }

  private async rollbackTransaction(_statement: RollbackStatement, session: SessionContext): Promise<PreparedQuery> {
    const transactionId = this.activeTransactionId(session);
    if (!this.#transactions.has(transactionId)) throw new SqlParseError(`Transaction ${transactionId} is not active`, 0);
    await this.catalogs.rollbackTransaction(transactionId);
    for (const worker of this.transactionWorkers()) await worker.rollbackTransaction?.(transactionId);
    this.#transactions.delete(transactionId);
    return { ...emptyPreparedQuery('ROLLBACK'), clearTransactionId: true };
  }

  private activeTransactionId(session: SessionContext): string {
    if (session.transactionId === undefined) throw new SqlParseError('No transaction is active', 0);
    return session.transactionId;
  }

  private transactionWorkers(): readonly Worker[] {
    return this.workers.filter((worker) => !(worker instanceof LocalWorker && worker.usesCatalogs(this.catalogs)));
  }

  private catalogWorkers(): readonly Worker[] {
    return this.transactionWorkers();
  }

  private async prepareExplain(
    statement: ExplainStatement,
    session: SessionContext,
    evaluationContext: QueryEvaluationContext,
  ): Promise<PreparedQuery> {
    const querySession = applyQuerySessionProperties(statement.query, session, evaluationContext);
    const plan = await planQuery(
      withoutQuerySessionProperties(statement.query),
      this.catalogs,
      querySession,
      new Map(),
      undefined,
      [],
      evaluationContext,
    );
    if (statement.type === 'VALIDATE') {
      return valuesPreparedQuery([{ name: 'Valid', type: 'boolean' }], [[true]]);
    }

    const explainPlan = statement.type === 'IO'
      ? buildExplainIoNode(plan)
      : buildExplainNode(plan);
    const result = statement.format === 'JSON'
      ? JSON.stringify(statement.type === 'IO'
        ? collectExplainIo(plan)
        : { type: statement.type, plan: explainPlan }, null, 2) ?? ''
      : statement.format === 'GRAPHVIZ'
        ? renderExplainGraphviz(explainPlan)
        : renderExplainText(statement.type, explainPlan);
    return valuesPreparedQuery([{ name: 'Query Plan', type: 'varchar' }], [[result]]);
  }

  private async prepareExplainAnalyze(
    statement: ExplainAnalyzeStatement,
    session: SessionContext,
    signal: AbortSignal,
    queryId: string,
    evaluationContext: QueryEvaluationContext,
  ): Promise<PreparedQuery> {
    const startedAt = Date.now();
    if (statement.statement.kind === 'query') {
      const querySession = applyQuerySessionProperties(statement.statement, session, evaluationContext);
      const queryEvaluationContext = createQueryEvaluationContext(querySession, evaluationContext.queryStartTime);
      const planned = await planQuery(
        withoutQuerySessionProperties(statement.statement),
        this.catalogs,
        querySession,
        new Map(),
        undefined,
        [],
        queryEvaluationContext,
      );
      const planText = renderExplainText('DISTRIBUTED', buildExplainNode(planned));
      const progress: ExecutionProgress = {
        totalSplits: countSplits(planned),
        workerIds: new Set(),
        completedSplits: 0,
        runningSplits: 0,
        spilledBytes: 0,
        evaluationContext: queryEvaluationContext,
      };
      const plan = await this.resolveExpressionSubqueries(planned, queryId, signal, progress);
      const queryRows = this.executePlan(plan, queryId, signal, progress);
      return {
        columns: [{ name: 'Query Plan', type: 'varchar' }],
        rows: explainAnalyzeQueryRows(queryRows, planText, progress, startedAt, statement.verbose),
        progress,
      };
    }

    const prepared = await this.prepare(statement.statementSql, session, signal, queryId, evaluationContext.queryStartTime);
    const {
      columns: _columns,
      rows,
      progress,
      updateType,
      updateCount,
      ...metadata
    } = prepared;
    return {
      ...metadata,
      columns: [{ name: 'Query Plan', type: 'varchar' }],
      rows: explainAnalyzeStatementRows(
        rows,
        statement.statementSql,
        progress,
        startedAt,
        statement.verbose,
        updateType,
        updateCount,
      ),
      progress,
    };
  }

  private async prepareQuery(
    statement: QueryStatement,
    session: SessionContext,
    signal: AbortSignal,
    queryId: string,
    evaluationContext: QueryEvaluationContext,
  ): Promise<PreparedQuery> {
    const querySession = applyQuerySessionProperties(statement, session, evaluationContext);
    const queryEvaluationContext = createQueryEvaluationContext(querySession, evaluationContext.queryStartTime);
    const planned = await planQuery(
      withoutQuerySessionProperties(statement),
      this.catalogs,
      querySession,
      new Map(),
      undefined,
      [],
      queryEvaluationContext,
    );
    const progress: ExecutionProgress = {
      totalSplits: countSplits(planned),
      workerIds: new Set(),
      completedSplits: 0,
      runningSplits: 0,
      spilledBytes: 0,
      evaluationContext: queryEvaluationContext,
    };
    const plan = await this.resolveExpressionSubqueries(planned, queryId, signal, progress);
    const rows = this.executePlan(plan, queryId, signal, progress);
    return { columns: plan.outputColumns, rows, progress };
  }

  private async prepareCreateTable(
    statement: CreateTableStatement,
    session: SessionContext,
    signal: AbortSignal,
    queryId: string,
    evaluationContext: QueryEvaluationContext,
  ): Promise<PreparedQuery> {
    const target = resolveStatementTarget(statement.name, this.catalogs, session);
    ensureWritableSchema(target.catalog, target.schema);
    if (await target.connector.getMaterializedView?.(target.schema, target.table) !== undefined) {
      throw new Error(`Table ${target.catalog}.${target.schema}.${target.table} already exists`);
    }
    if (statement.replace && await target.connector.getView?.(target.schema, target.table) !== undefined) {
      throw new Error(`View ${target.catalog}.${target.schema}.${target.table} already exists`);
    }
    const existing = await target.connector.getTable(target.schema, target.table);
    if (existing !== undefined && statement.ifNotExists) return emptyPreparedQuery('CREATE TABLE');
    if (existing !== undefined && !statement.replace) {
      throw new Error(`Table ${target.catalog}.${target.schema}.${target.table} already exists`);
    }

    const createTable = target.connector.createTable;
    const createOrReplaceTable = target.connector.createOrReplaceTable;
    if (statement.replace && createOrReplaceTable === undefined) {
      throw new Error(`Connector ${target.catalog} does not support CREATE OR REPLACE TABLE`);
    }
    if (!statement.replace && createTable === undefined) {
      throw new Error(`Connector ${target.catalog} does not support CREATE TABLE`);
    }
    const properties = Object.create(null) as Record<string, TrinoValue>;
    for (const property of statement.properties ?? []) {
      const name = normalizeName(property.name);
      if (Object.hasOwn(properties, name)) {
        throw new SqlParseError(`Table property ${property.name} is specified more than once`, 0);
      }
      try {
        properties[name] = evaluate(property.value, {}, evaluationContext);
      } catch (error) {
        throw new SqlParseError(error instanceof Error ? error.message : String(error), 0);
      }
    }
    if (statement.columns !== undefined) {
      const columns: Column[] = statement.columns.map((column) => ({ ...column }));
      if (statement.replace) {
        await createOrReplaceTable!.call(
          target.connector,
          target.schema,
          target.table,
          columns,
          undefined,
          signal,
          properties,
        );
      } else {
        await createTable!.call(
          target.connector,
          target.schema,
          target.table,
          columns,
          statement.ifNotExists,
          undefined,
          signal,
          properties,
        );
      }
      return emptyPreparedQuery('CREATE TABLE');
    }

    if (statement.query === undefined) throw new Error('CREATE TABLE requires column definitions or AS query');
    const source = await this.prepareQuery(statement.query, session, signal, `${queryId}.ctas`, evaluationContext);
    const columns: Column[] = source.columns.map((column) => ({ ...column, nullable: true }));
    const rows = queryRowsAsRecords(source.rows, columns);
    const created = statement.replace
      ? await createOrReplaceTable!.call(
        target.connector,
        target.schema,
        target.table,
        columns,
        rows,
        signal,
        properties,
      )
      : await createTable!.call(
        target.connector,
        target.schema,
        target.table,
        columns,
        statement.ifNotExists,
        rows,
        signal,
        properties,
      );
    if (!created.created) return emptyPreparedQuery('CREATE TABLE');
    return emptyPreparedQuery('CREATE TABLE', source.progress, created.updateCount);
  }

  private async prepareCreateView(
    statement: CreateViewStatement,
    session: SessionContext,
    evaluationContext: QueryEvaluationContext,
  ): Promise<PreparedQuery> {
    const target = resolveStatementTarget(statement.name, this.catalogs, session);
    ensureWritableSchema(target.catalog, target.schema);
    if (await target.connector.getTable(target.schema, target.table) !== undefined) {
      throw new Error(`Table ${target.catalog}.${target.schema}.${target.table} already exists`);
    }

    const existing = await target.connector.getView?.(target.schema, target.table);
    if (existing !== undefined && statement.ifNotExists) return emptyPreparedQuery('CREATE VIEW');
    if (existing !== undefined && !statement.replace) {
      throw new Error(`View ${target.catalog}.${target.schema}.${target.table} already exists`);
    }

    const createView = target.connector.createView;
    if (createView === undefined) throw new Error(`Connector ${target.catalog} does not support CREATE VIEW`);
    const querySession = applyQuerySessionProperties(statement.query, session, evaluationContext);
    const plan = await planQuery(
      withoutQuerySessionProperties(statement.query),
      this.catalogs,
      querySession,
      new Map(),
      undefined,
      [],
      evaluationContext,
    );
    const definition: ViewDefinition = {
      query: statement.query,
      queryText: statement.queryText,
      columns: plan.outputColumns.map((column) => ({ name: column.name, type: column.type, nullable: true })),
      ...(session.catalog === undefined ? {} : { catalog: session.catalog }),
      ...(session.schema === undefined ? {} : { schema: session.schema }),
    };
    await createView.call(target.connector, target.schema, target.table, definition, statement.ifNotExists, statement.replace);
    return emptyPreparedQuery('CREATE VIEW');
  }

  private async prepareCreateMaterializedView(
    statement: CreateMaterializedViewStatement,
    session: SessionContext,
    evaluationContext: QueryEvaluationContext,
  ): Promise<PreparedQuery> {
    const target = resolveStatementTarget(statement.name, this.catalogs, session);
    ensureWritableSchema(target.catalog, target.schema);

    const existingMaterializedView = await target.connector.getMaterializedView?.(target.schema, target.table);
    if (existingMaterializedView !== undefined && statement.ifNotExists) {
      return emptyPreparedQuery('CREATE MATERIALIZED VIEW');
    }
    if (existingMaterializedView !== undefined && !statement.replace) {
      throw new Error(`Materialized view ${target.catalog}.${target.schema}.${target.table} already exists`);
    }
    if (existingMaterializedView === undefined
      && await target.connector.getTable(target.schema, target.table) !== undefined) {
      throw new Error(`Table ${target.catalog}.${target.schema}.${target.table} already exists`);
    }
    if (await target.connector.getView?.(target.schema, target.table) !== undefined) {
      throw new Error(`View ${target.catalog}.${target.schema}.${target.table} already exists`);
    }

    const createMaterializedView = target.connector.createMaterializedView;
    if (createMaterializedView === undefined) {
      throw new Error(`Connector ${target.catalog} does not support CREATE MATERIALIZED VIEW`);
    }
    const properties = Object.create(null) as Record<string, TrinoValue>;
    for (const property of statement.properties) {
      const name = normalizeName(property.name);
      if (Object.hasOwn(properties, name)) {
        throw new SqlParseError(`Materialized view property ${property.name} is specified more than once`, 0);
      }
      try {
        properties[name] = evaluate(property.value, {}, evaluationContext);
      } catch (error) {
        throw new SqlParseError(error instanceof Error ? error.message : String(error), 0);
      }
    }

    let gracePeriod: MaterializedViewDefinition['gracePeriod'];
    if (statement.gracePeriod !== undefined) {
      try {
        const value = evaluate(statement.gracePeriod, {}, evaluationContext);
        if (!isIntervalValue(value) || intervalTypeParameters(value.type)?.family !== 'dayTime') {
          throw new Error('GRACE PERIOD requires a day-time interval');
        }
        if (value.value < 0n) throw new Error('GRACE PERIOD must not be negative');
        gracePeriod = value;
      } catch (error) {
        throw new SqlParseError(error instanceof Error ? error.message : String(error), 0);
      }
    }
    if ((gracePeriod !== undefined || statement.staleBehavior === 'FAIL')
      && target.connector.isMaterializedViewStale === undefined) {
      throw new Error(`Connector ${target.catalog} does not support materialized view staleness checks`);
    }

    const querySession = applyQuerySessionProperties(statement.query, session, evaluationContext);
    const plan = await planQuery(
      withoutQuerySessionProperties(statement.query),
      this.catalogs,
      querySession,
      new Map(),
      undefined,
      [],
      evaluationContext,
    );
    const definition: MaterializedViewDefinition = {
      query: statement.query,
      queryText: statement.queryText,
      columns: plan.outputColumns.map((column) => ({ name: column.name, type: column.type, nullable: true })),
      ...(statement.comment === undefined ? {} : { comment: statement.comment }),
      ...(session.catalog === undefined ? {} : { catalog: session.catalog }),
      ...(session.schema === undefined ? {} : { schema: session.schema }),
      properties,
      owner: { kind: 'USER', name: session.user },
      ...(gracePeriod === undefined ? {} : { gracePeriod }),
      ...(statement.staleBehavior === undefined ? {} : { staleBehavior: statement.staleBehavior }),
      createSql: statement.createSql,
    };
    await createMaterializedView.call(
      target.connector,
      target.schema,
      target.table,
      definition,
      statement.ifNotExists,
      statement.replace,
    );
    return emptyPreparedQuery('CREATE MATERIALIZED VIEW');
  }

  private async prepareRefreshMaterializedView(
    statement: RefreshMaterializedViewStatement,
    session: SessionContext,
    signal: AbortSignal,
    queryId: string,
    evaluationContext: QueryEvaluationContext,
  ): Promise<PreparedQuery> {
    const target = resolveStatementTarget(statement.name, this.catalogs, session);
    const definition = await target.connector.getMaterializedView?.(target.schema, target.table);
    if (definition === undefined) {
      throw new Error(`Materialized view ${target.catalog}.${target.schema}.${target.table} does not exist`);
    }
    const refreshMaterializedView = target.connector.refreshMaterializedView;
    if (refreshMaterializedView === undefined) {
      throw new Error(`Connector ${target.catalog} does not support REFRESH MATERIALIZED VIEW`);
    }

    const querySession: SessionContext = {
      ...session,
      catalog: definition.catalog ?? target.catalog,
      schema: definition.schema ?? target.schema,
    };
    const source = await this.prepareQuery(
      definition.query,
      querySession,
      signal,
      `${queryId}.refresh-mv`,
      evaluationContext,
    );
    if (source.columns.length !== definition.columns.length
      || source.columns.some((column, index) => {
        const expected = definition.columns[index];
        return expected === undefined
          || normalizeName(column.name) !== normalizeName(expected.name)
          || normalizeName(column.type) !== normalizeName(expected.type);
      })) {
      throw new Error(`Materialized view ${target.catalog}.${target.schema}.${target.table} query output no longer matches its stored columns`);
    }

    const refreshedRows = await refreshMaterializedView.call(
      target.connector,
      target.schema,
      target.table,
      queryRowsAsRecords(source.rows, definition.columns),
      signal,
      toConnectorSessionForStatement(session, target.catalog, target.schema),
    );
    return emptyPreparedQuery('REFRESH MATERIALIZED VIEW', source.progress, refreshedRows ?? undefined);
  }

  private async prepareInsert(
    statement: InsertStatement,
    session: SessionContext,
    signal: AbortSignal,
    queryId: string,
    evaluationContext: QueryEvaluationContext,
  ): Promise<PreparedQuery> {
    const target = resolveStatementTarget(statement.name, this.catalogs, session);
    const table = await target.connector.getTable(target.schema, target.table);
    if (table === undefined) throw new Error(`Table ${target.catalog}.${target.schema}.${target.table} does not exist`);
    await target.connector.checkCanAccess?.(
      { kind: 'TABLE', schema: target.schema, table: target.table },
      'INSERT',
      toConnectorSessionForStatement(session, target.catalog, target.schema),
    );
    if (statement.branch === undefined) {
      if (target.connector.insertRows === undefined) throw new Error(`Connector ${target.catalog} does not support INSERT`);
    } else if (target.connector.insertRowsOnBranch === undefined) {
      throw new Error(`Connector ${target.catalog} does not support INSERT into branches`);
    }
    const columns = resolveInsertColumns(table.columns, statement.columns);
    const source = await this.prepareQuery(statement.source, session, signal, `${queryId}.insert`, evaluationContext);
    if (source.columns.length !== columns.length) {
      throw new Error(`INSERT source has ${source.columns.length} columns but target has ${columns.length}`);
    }
    const rows = queryRowsAsRecords(source.rows, columns);
    const updateCount = statement.branch === undefined
      ? await target.connector.insertRows!.call(target.connector, table, rows, signal)
      : await target.connector.insertRowsOnBranch!.call(target.connector, table, statement.branch, rows, signal);
    return emptyPreparedQuery('INSERT', source.progress, updateCount);
  }

  private async prepareTruncate(
    statement: TruncateStatement,
    session: SessionContext,
    signal: AbortSignal,
  ): Promise<PreparedQuery> {
    const target = resolveStatementTarget(statement.name, this.catalogs, session);
    const currentTable = await target.connector.getTable(target.schema, target.table);
    if (currentTable === undefined) throw new Error(`Table ${target.catalog}.${target.schema}.${target.table} does not exist`);
    const { table } = await selectTableWriteTarget(
      target.connector,
      currentTable,
      'main',
      toConnectorSessionForStatement(session, target.catalog, target.schema),
    );
    await target.connector.checkCanAccess?.(
      { kind: 'TABLE', schema: target.schema, table: target.table },
      'DELETE',
      toConnectorSessionForStatement(session, target.catalog, target.schema),
    );
    const replaceRows = target.connector.replaceRows;
    if (replaceRows === undefined) throw new Error(`Connector ${target.catalog} does not support TRUNCATE`);
    await replaceRows.call(target.connector, table, emptyRowRecords(), signal);
    return emptyPreparedQuery('TRUNCATE');
  }

  private async prepareCreateSchema(
    statement: CreateSchemaStatement,
    session: SessionContext,
    evaluationContext: QueryEvaluationContext,
  ): Promise<PreparedQuery> {
    const target = resolveSchemaTarget(statement.name, this.catalogs, session);
    ensureWritableSchema(target.catalog, target.schema);
    const createSchema = target.connector.createSchema;
    if (createSchema === undefined) throw new Error(`Connector ${target.catalog} does not support CREATE SCHEMA`);
    const properties = Object.create(null) as Record<string, TrinoValue>;
    for (const property of statement.properties) {
      const name = normalizeName(property.name);
      if (Object.hasOwn(properties, name)) {
        throw new SqlParseError(`Schema property ${property.name} is specified more than once`, 0);
      }
      try {
        properties[name] = evaluate(property.value, {}, evaluationContext);
      } catch (error) {
        throw new SqlParseError(error instanceof Error ? error.message : String(error), 0);
      }
    }
    const owner = statement.authorization === undefined
      ? undefined
      : resolveRolePrincipal(statement.authorization, session, target.catalog);
    await createSchema.call(target.connector, target.schema, statement.ifNotExists, properties, owner);
    return emptyPreparedQuery('CREATE SCHEMA');
  }

  private async prepareAlterTable(
    statement: AlterTableStatement,
    session: SessionContext,
    signal: AbortSignal,
    evaluationContext: QueryEvaluationContext,
  ): Promise<PreparedQuery> {
    const target = resolveStatementTarget(statement.name, this.catalogs, session);
    const table = await target.connector.getTable(target.schema, target.table);
    if (table === undefined) {
      if (statement.ifExists) return emptyPreparedQuery('ALTER TABLE');
      throw new Error(`Table ${target.catalog}.${target.schema}.${target.table} does not exist`);
    }
    const alterTable = target.connector.alterTable;
    if (alterTable === undefined) throw new Error(`Connector ${target.catalog} does not support ALTER TABLE`);
    await checkCanManageTableAccess(
      target.connector,
      'ALTER', { kind: 'TABLE', schema: target.schema, table: target.table },
      toConnectorSessionForStatement(session, target.catalog, target.schema),
    );

    const operation = statement.operation;
    let alteration: TableAlteration;
    if (operation.kind === 'renameTable') {
      const destination = resolveRenameTableTarget(operation.newName, target);
      alteration = { kind: 'renameTable', schema: destination.schema, name: destination.table };
    } else if (operation.kind === 'addColumn') {
      const exists = table.columns.some((column) => normalizeName(column.name) === normalizeName(operation.column.name));
      if (exists && operation.ifNotExists) return emptyPreparedQuery('ALTER TABLE');
      if (exists) throw new Error(`Column ${operation.column.name} already exists`);
      const defaultValue = operation.defaultValue === undefined
        ? undefined
        : evaluate(operation.defaultValue, {}, evaluationContext);
      alteration = {
        kind: 'addColumn',
        column: { ...operation.column },
        ...(defaultValue === undefined ? {} : { defaultValue }),
        ...(operation.position === undefined ? {} : { position: operation.position }),
      };
    } else if (operation.kind === 'dropColumn') {
      const exists = table.columns.some((column) => normalizeName(column.name) === normalizeName(operation.column));
      if (!exists && operation.ifExists) return emptyPreparedQuery('ALTER TABLE');
      if (!exists) throw new Error(`Column ${operation.column} does not exist`);
      alteration = { kind: 'dropColumn', column: operation.column };
    } else {
      const existing = table.columns.find((column) => normalizeName(column.name) === normalizeName(operation.column));
      if (existing === undefined && operation.ifExists) return emptyPreparedQuery('ALTER TABLE');
      if (existing === undefined) throw new Error(`Column ${operation.column} does not exist`);
      if (normalizeName(existing.name) === normalizeName(operation.newName)) return emptyPreparedQuery('ALTER TABLE');
      if (table.columns.some((column) => normalizeName(column.name) === normalizeName(operation.newName))) {
        throw new Error(`Column ${operation.newName} already exists`);
      }
      alteration = {
        kind: 'renameColumn',
        column: operation.column,
        newName: operation.newName,
      };
    }

    await alterTable.call(target.connector, table, alteration, signal);
    return emptyPreparedQuery('ALTER TABLE');
  }

  private async prepareCreateBranch(
    statement: CreateBranchStatement,
    session: SessionContext,
    evaluationContext: QueryEvaluationContext,
  ): Promise<PreparedQuery> {
    const target = resolveStatementTarget(statement.table, this.catalogs, session);
    const connectorSession = toConnectorSessionForStatement(session, target.catalog, target.schema);
    const table = await target.connector.getTable(target.schema, target.table, connectorSession);
    if (table === undefined) throw new Error(`Table ${target.catalog}.${target.schema}.${target.table} does not exist`);
    const createBranch = target.connector.createBranch;
    if (createBranch === undefined) throw new Error(`Connector ${target.catalog} does not support CREATE BRANCH`);
    if (!statement.replace && target.connector.listBranches !== undefined) {
      const branches = await target.connector.listBranches.call(target.connector, table, connectorSession);
      if (branches.some(({ name }) => name === statement.name)) {
        if (statement.ifNotExists) return emptyPreparedQuery('CREATE BRANCH');
        throw new Error(`Branch ${statement.name} already exists`);
      }
    }
    const retention = evaluateBranchRetention(statement.properties, evaluationContext);
    await createBranch.call(target.connector, table, statement.name, {
      replace: statement.replace,
      ifNotExists: statement.ifNotExists,
      ...(statement.sourceBranch === undefined ? {} : { sourceBranch: statement.sourceBranch }),
      retention,
    }, connectorSession);
    return emptyPreparedQuery('CREATE BRANCH');
  }

  private async prepareAlterBranch(
    statement: AlterBranchStatement,
    session: SessionContext,
  ): Promise<PreparedQuery> {
    const target = resolveStatementTarget(statement.table, this.catalogs, session);
    const connectorSession = toConnectorSessionForStatement(session, target.catalog, target.schema);
    const table = await target.connector.getTable(target.schema, target.table, connectorSession);
    if (table === undefined) throw new Error(`Table ${target.catalog}.${target.schema}.${target.table} does not exist`);
    const fastForwardBranch = target.connector.fastForwardBranch;
    if (fastForwardBranch === undefined) throw new Error(`Connector ${target.catalog} does not support ALTER BRANCH`);
    await fastForwardBranch.call(
      target.connector,
      table,
      statement.name,
      statement.targetBranch,
      connectorSession,
    );
    return emptyPreparedQuery('ALTER BRANCH');
  }

  private async prepareDropBranch(
    statement: DropBranchStatement,
    session: SessionContext,
  ): Promise<PreparedQuery> {
    const target = resolveStatementTarget(statement.table, this.catalogs, session);
    const connectorSession = toConnectorSessionForStatement(session, target.catalog, target.schema);
    const table = await target.connector.getTable(target.schema, target.table, connectorSession);
    if (table === undefined) throw new Error(`Table ${target.catalog}.${target.schema}.${target.table} does not exist`);
    const dropBranch = target.connector.dropBranch;
    if (dropBranch === undefined) throw new Error(`Connector ${target.catalog} does not support DROP BRANCH`);
    await dropBranch.call(target.connector, table, statement.name, statement.ifExists, connectorSession);
    return emptyPreparedQuery('DROP BRANCH');
  }

  private async prepareDropSchema(statement: DropSchemaStatement, session: SessionContext): Promise<PreparedQuery> {
    const target = resolveSchemaTarget(statement.name, this.catalogs, session);
    ensureWritableSchema(target.catalog, target.schema);
    const dropSchema = target.connector.dropSchema;
    if (dropSchema === undefined) throw new Error(`Connector ${target.catalog} does not support DROP SCHEMA`);
    await dropSchema.call(target.connector, target.schema, statement.ifExists, statement.behavior === 'CASCADE');
    return emptyPreparedQuery('DROP SCHEMA');
  }

  private async prepareAlterSchema(statement: AlterSchemaStatement, session: SessionContext): Promise<PreparedQuery> {
    const target = resolveSchemaTarget(statement.name, this.catalogs, session);
    ensureWritableSchema(target.catalog, target.schema);
    if (statement.operation.kind === 'setAuthorization') {
      const setAuthorization = target.connector.setSchemaAuthorization;
      if (setAuthorization === undefined) {
        throw new Error(`Connector ${target.catalog} does not support ALTER SCHEMA SET AUTHORIZATION`);
      }
      const owner = resolveRolePrincipal(statement.operation.principal, session, target.catalog);
      await setAuthorization.call(
        target.connector,
        target.schema,
        owner,
        toConnectorSessionForStatement(session, target.catalog, target.schema),
      );
      return emptyPreparedQuery('ALTER SCHEMA');
    }

    const renameSchema = target.connector.renameSchema;
    if (renameSchema === undefined) throw new Error(`Connector ${target.catalog} does not support ALTER SCHEMA RENAME`);
    await renameSchema.call(target.connector, target.schema, statement.operation.newName);
    const activeCatalog = session.catalog ?? this.catalogs.listCatalogs()[0];
    const updatesSessionSchema = activeCatalog !== undefined
      && normalizeName(activeCatalog) === normalizeName(target.catalog)
      && normalizeName(session.schema ?? '') === normalizeName(target.schema);
    return {
      ...emptyPreparedQuery('ALTER SCHEMA'),
      ...(updatesSessionSchema ? { setSchema: statement.operation.newName } : {}),
    };
  }

  private async prepareAlterView(statement: AlterViewStatement, session: SessionContext): Promise<PreparedQuery> {
    const target = resolveStatementTarget(statement.name, this.catalogs, session);
    const view = await target.connector.getView?.(target.schema, target.table);
    if (view === undefined) throw new Error(`View ${target.catalog}.${target.schema}.${target.table} does not exist`);
    const renameView = target.connector.renameView;
    if (renameView === undefined) throw new Error(`Connector ${target.catalog} does not support ALTER VIEW`);
    const destination = resolveRenameTableTarget(statement.newName, target);
    await renameView.call(target.connector, target.schema, target.table, destination.schema, destination.table);
    return emptyPreparedQuery('ALTER VIEW');
  }

  private async prepareAlterMaterializedView(
    statement: AlterMaterializedViewStatement,
    session: SessionContext,
    signal: AbortSignal,
    evaluationContext: QueryEvaluationContext,
  ): Promise<PreparedQuery> {
    const target = resolveStatementTarget(statement.name, this.catalogs, session);
    const definition = await target.connector.getMaterializedView?.(target.schema, target.table);
    if (definition === undefined) {
      if (statement.operation.kind === 'rename' && statement.operation.ifExists) {
        const table = await target.connector.getTable(target.schema, target.table);
        const view = await target.connector.getView?.(target.schema, target.table);
        if (table !== undefined || view !== undefined) {
          throw new Error(`Materialized view ${target.catalog}.${target.schema}.${target.table} does not exist`);
        }
        return emptyPreparedQuery('ALTER MATERIALIZED VIEW');
      }
      throw new Error(`Materialized view ${target.catalog}.${target.schema}.${target.table} does not exist`);
    }

    ensureWritableSchema(target.catalog, target.schema);
    const connectorSession = toConnectorSessionForStatement(session, target.catalog, target.schema);
    const operation = statement.operation;
    if (operation.kind === 'rename') {
      const destination = resolveRenameTableTarget(operation.newName, target);
      ensureWritableSchema(target.catalog, destination.schema);
      const renameMaterializedView = target.connector.renameMaterializedView;
      if (renameMaterializedView === undefined) {
        throw new Error(`Connector ${target.catalog} does not support ALTER MATERIALIZED VIEW RENAME`);
      }
      await renameMaterializedView.call(
        target.connector,
        target.schema,
        target.table,
        destination.schema,
        destination.table,
        connectorSession,
      );
      return emptyPreparedQuery('ALTER MATERIALIZED VIEW');
    }

    if (operation.kind === 'setProperties') {
      const setProperties = target.connector.setMaterializedViewProperties;
      if (setProperties === undefined) {
        throw new Error(`Connector ${target.catalog} does not support ALTER MATERIALIZED VIEW SET PROPERTIES`);
      }
      const properties = Object.create(null) as Record<string, MaterializedViewPropertyChange>;
      for (const property of operation.properties) {
        const name = normalizeName(property.name);
        if (Object.hasOwn(properties, name)) {
          throw new SqlParseError(`Materialized view property ${property.name} is specified more than once`, 0);
        }
        if ('isDefault' in property) {
          properties[name] = { kind: 'default' };
        } else {
          try {
            properties[name] = { kind: 'set', value: evaluate(property.value, {}, evaluationContext) };
          } catch (error) {
            throw new SqlParseError(error instanceof Error ? error.message : String(error), 0);
          }
        }
      }
      await setProperties.call(target.connector, target.schema, target.table, properties, connectorSession);
      return emptyPreparedQuery('ALTER MATERIALIZED VIEW');
    }

    if (operation.kind === 'setAuthorization') {
      const setAuthorization = target.connector.setMaterializedViewAuthorization;
      if (setAuthorization === undefined) {
        throw new Error(`Connector ${target.catalog} does not support ALTER MATERIALIZED VIEW SET AUTHORIZATION`);
      }
      const owner = resolveRolePrincipal(operation.principal, session, target.catalog);
      await setAuthorization.call(target.connector, target.schema, target.table, owner, connectorSession);
      return emptyPreparedQuery('ALTER MATERIALIZED VIEW');
    }

    const executeProcedure = target.connector.executeMaterializedViewProcedure;
    if (executeProcedure === undefined) {
      throw new Error(`Connector ${target.catalog} does not support ALTER MATERIALIZED VIEW EXECUTE`);
    }
    const seenArgumentNames = new Set<string>();
    const arguments_: MaterializedViewProcedureArgument[] = operation.arguments.map((argument) => {
      if (argument.name !== undefined) {
        const name = normalizeName(argument.name);
        if (seenArgumentNames.has(name)) throw new SqlParseError(`Duplicate procedure argument: ${argument.name}`, 0);
        seenArgumentNames.add(name);
      }
      try {
        return {
          ...(argument.name === undefined ? {} : { name: argument.name }),
          value: evaluate(argument.expression, {}, evaluationContext),
        };
      } catch (error) {
        throw new SqlParseError(error instanceof Error ? error.message : String(error), 0);
      }
    });
    await executeProcedure.call(
      target.connector,
      target.schema,
      target.table,
      operation.procedure,
      arguments_,
      signal,
      connectorSession,
      operation.where,
    );
    return emptyPreparedQuery('ALTER MATERIALIZED VIEW EXECUTE');
  }

  private async prepareDropTable(
    statement: DropTableStatement,
    session: SessionContext,
    signal: AbortSignal,
  ): Promise<PreparedQuery> {
    const target = resolveStatementTarget(statement.name, this.catalogs, session);
    await checkCanManageTableAccess(
      target.connector,
      'DROP', { kind: 'TABLE', schema: target.schema, table: target.table },
      toConnectorSessionForStatement(session, target.catalog, target.schema),
    );
    const dropTable = target.connector.dropTable;
    if (dropTable === undefined) throw new Error(`Connector ${target.catalog} does not support DROP TABLE`);
    await dropTable.call(target.connector, target.schema, target.table, statement.ifExists, signal);
    return emptyPreparedQuery('DROP TABLE');
  }

  private async prepareDropView(statement: DropViewStatement, session: SessionContext): Promise<PreparedQuery> {
    const target = resolveStatementTarget(statement.name, this.catalogs, session);
    await checkCanManageTableAccess(
      target.connector,
      'DROP', { kind: 'TABLE', schema: target.schema, table: target.table },
      toConnectorSessionForStatement(session, target.catalog, target.schema),
    );
    const dropView = target.connector.dropView;
    if (dropView === undefined) throw new Error(`Connector ${target.catalog} does not support DROP VIEW`);
    await dropView.call(target.connector, target.schema, target.table, statement.ifExists);
    return emptyPreparedQuery('DROP VIEW');
  }

  private async prepareDropMaterializedView(
    statement: DropMaterializedViewStatement,
    session: SessionContext,
  ): Promise<PreparedQuery> {
    const target = resolveStatementTarget(statement.name, this.catalogs, session);
    await checkCanManageTableAccess(
      target.connector,
      'DROP', { kind: 'TABLE', schema: target.schema, table: target.table },
      toConnectorSessionForStatement(session, target.catalog, target.schema),
    );
    const dropMaterializedView = target.connector.dropMaterializedView;
    if (dropMaterializedView === undefined) {
      throw new Error(`Connector ${target.catalog} does not support DROP MATERIALIZED VIEW`);
    }
    await dropMaterializedView.call(target.connector, target.schema, target.table, statement.ifExists);
    return emptyPreparedQuery('DROP MATERIALIZED VIEW');
  }

  private async prepareAnalyze(
    statement: AnalyzeStatement,
    session: SessionContext,
    evaluationContext: QueryEvaluationContext,
  ): Promise<PreparedQuery> {
    const target = resolveStatementTarget(statement.name, this.catalogs, session);
    const connectorSession = toConnectorSessionForStatement(session, target.catalog, target.schema);
    const table = await target.connector.getTable(target.schema, target.table, connectorSession);
    if (table === undefined) {
      const view = await target.connector.getView?.(target.schema, target.table, connectorSession);
      if (view !== undefined) throw new Error('ANALYZE is not supported for views');
      throw new Error(`Table ${target.catalog}.${target.schema}.${target.table} does not exist`);
    }

    const analyzeTable = target.connector.analyzeTable;
    if (analyzeTable === undefined) throw new Error(`Connector ${target.catalog} does not support ANALYZE`);
    const properties = Object.create(null) as Record<string, TrinoValue>;
    for (const property of statement.properties) {
      const name = normalizeName(property.name);
      if (Object.hasOwn(properties, name)) {
        throw new SqlParseError(`ANALYZE property ${property.name} is specified more than once`, 0);
      }
      try {
        properties[name] = evaluate(property.value, {}, evaluationContext);
      } catch (error) {
        throw new SqlParseError(error instanceof Error ? error.message : String(error), 0);
      }
    }
    await analyzeTable.call(target.connector, table, properties, connectorSession);
    return emptyPreparedQuery('ANALYZE');
  }

  private async prepareCall(
    statement: CallStatement,
    session: SessionContext,
    signal: AbortSignal,
    evaluationContext: QueryEvaluationContext,
  ): Promise<PreparedQuery> {
    if (session.transactionId !== undefined) {
      throw new Error('Procedures cannot be called within a transaction (use autocommit mode)');
    }
    const target = resolveStatementTarget(statement.name, this.catalogs, session);
    const getProcedure = target.connector.getProcedure;
    if (getProcedure === undefined) throw new Error(`Connector ${target.catalog} does not support procedures`);
    const connectorSession = toConnectorSessionForStatement(session, target.catalog, target.schema);
    const procedure = await getProcedure.call(target.connector, target.schema, target.table, connectorSession);
    if (procedure === undefined) {
      throw new Error(`Procedure ${target.catalog}.${target.schema}.${target.table} does not exist`);
    }

    const parametersByName = new Map<string, (typeof procedure.parameters)[number]>();
    let optionalParameterSeen = false;
    for (const parameter of procedure.parameters) {
      const key = normalizeName(parameter.name);
      if (key.length === 0) throw new Error('Procedure parameter names cannot be empty');
      if (parametersByName.has(key)) throw new Error(`Procedure has duplicate parameter ${parameter.name}`);
      parametersByName.set(key, parameter);
      if (parameter.required === false) optionalParameterSeen = true;
      else if (optionalParameterSeen) throw new Error('Optional procedure arguments must follow required arguments');
    }

    if (procedure.requiresNamedArguments && statement.arguments.some((argument) => argument.name === undefined)) {
      throw new SqlParseError('Only named arguments are allowed for this procedure', 0);
    }
    const expressionsByName = new Map<string, Expression>();
    for (let index = 0; index < statement.arguments.length; index++) {
      const argument = statement.arguments[index]!;
      const parameter = argument.name === undefined
        ? procedure.parameters[index]
        : parametersByName.get(normalizeName(argument.name));
      if (parameter === undefined) {
        if (argument.name !== undefined) throw new SqlParseError(`Unknown argument name: ${argument.name}`, 0);
        throw new SqlParseError('Too many arguments for procedure', 0);
      }
      const key = normalizeName(parameter.name);
      if (expressionsByName.has(key)) {
        throw new SqlParseError(`Duplicate procedure argument: ${argument.name ?? parameter.name}`, 0);
      }
      expressionsByName.set(key, argument.expression);
    }

    const values = Object.create(null) as Record<string, TrinoValue>;
    for (const parameter of procedure.parameters) {
      const key = normalizeName(parameter.name);
      const expression = expressionsByName.get(key);
      let value: TrinoValue;
      if (expression === undefined) {
        if (parameter.required !== false) {
          throw new SqlParseError(`Required procedure argument '${parameter.name}' is missing`, 0);
        }
        value = parameter.defaultValue ?? null;
      } else {
        try {
          value = evaluate(expression, {}, evaluationContext);
        } catch (error) {
          throw new SqlParseError(error instanceof Error ? error.message : String(error), 0);
        }
      }
      values[parameter.name] = coerceSetValue(value, parameter.type, `CALL argument ${parameter.name}`);
    }

    await procedure.execute(Object.freeze(values), connectorSession, signal);
    return emptyPreparedQuery('CALL');
  }

  private async prepareComment(statement: CommentStatement, session: SessionContext): Promise<PreparedQuery> {
    const targetName = statement.target.kind === 'column'
      ? statement.target.name.slice(0, -1)
      : statement.target.name;
    const target = resolveStatementTarget(targetName, this.catalogs, session);
    const connectorSession = toConnectorSessionForStatement(session, target.catalog, target.schema);
    const commentOn = target.connector.commentOn;
    if (commentOn === undefined) throw new Error(`Connector ${target.catalog} does not support COMMENT`);

    let connectorTarget: ConnectorCommentTarget;
    if (statement.target.kind === 'column') {
      connectorTarget = {
        kind: 'column',
        schema: target.schema,
        relation: target.table,
        column: statement.target.name.at(-1) ?? '',
      };
    } else {
      connectorTarget = {
        kind: statement.target.kind,
        schema: target.schema,
        name: target.table,
      };
    }
    await commentOn.call(target.connector, connectorTarget, statement.comment, connectorSession);
    return emptyPreparedQuery('COMMENT');
  }

  private async prepareShow(
    statement: ShowCatalogsStatement | ShowSchemasStatement | ShowTablesStatement | ShowColumnsStatement
      | ShowSessionStatement | ShowFunctionsStatement | ShowCreateStatement | ShowStatsStatement
      | ShowBranchesStatement | ShowRolesStatement | ShowRoleGrantsStatement | ShowGrantsStatement,
    session: SessionContext,
    evaluationContext: QueryEvaluationContext,
  ): Promise<PreparedQuery> {
    if (statement.kind === 'showCreateTable' || statement.kind === 'showCreateView'
      || statement.kind === 'showCreateMaterializedView'
      || statement.kind === 'showCreateSchema' || statement.kind === 'showCreateFunction') {
      return this.prepareShowCreate(statement, session);
    }
    if (statement.kind === 'showStats') return this.prepareShowStats(statement, session, evaluationContext);
    if (statement.kind === 'showBranches') {
      const target = resolveStatementTarget(statement.table, this.catalogs, session);
      const connectorSession = toConnectorSessionForStatement(session, target.catalog, target.schema);
      const table = await target.connector.getTable(target.schema, target.table, connectorSession);
      if (table === undefined) throw new Error(`Table ${target.catalog}.${target.schema}.${target.table} does not exist`);
      const listBranches = target.connector.listBranches;
      if (listBranches === undefined) throw new Error(`Connector ${target.catalog} does not support SHOW BRANCHES`);
      const branches = await listBranches.call(target.connector, table, connectorSession);
      return valuesPreparedQuery(
        [{ name: 'Branch', type: 'varchar' }],
        branches.map(({ name }) => [name]),
      );
    }
    if (statement.kind === 'showRoles') {
      const operations = this.requireRoleOperations(statement.catalog);
      const rows = (await operations.listRoles()).map((role) => [role]);
      return valuesPreparedQuery([{ name: 'Role', type: 'varchar' }], rows);
    }
    if (statement.kind === 'showRoleGrants') {
      const operations = this.requireRoleOperations(statement.catalog);
      const user = { kind: 'USER', name: session.user } as const;
      const grants = await operations.listRoleGrants(user);
      const rows = grants.map((grant) => [
        grant.role,
        grant.grantor.name,
        grant.grantee.kind,
        grant.grantee.name,
        grant.adminOption,
      ]);
      return valuesPreparedQuery([
        { name: 'Role', type: 'varchar' },
        { name: 'Grantor', type: 'varchar' },
        { name: 'Grantee Type', type: 'varchar' },
        { name: 'Grantee', type: 'varchar' },
        { name: 'Admin Option', type: 'boolean' },
      ], rows);
    }
    if (statement.kind === 'showGrants') {
      const target = statement.object === undefined
        ? { ...resolveCatalogTarget(undefined, this.catalogs, session), object: undefined }
        : resolvePrivilegeObject(statement.object, this.catalogs, session);
      const operations = this.requirePrivilegeOperations(target.catalog);
      const filter = target.object?.kind === 'TABLE'
        ? { schema: target.object.schema, table: target.object.table }
        : target.object?.kind === 'SCHEMA' ? { schema: target.object.schema } : undefined;
      const grants = await operations.listPrivilegeGrants(filter);
      const principals = await enabledPrivilegePrincipals(this.catalogs, target.catalog, session);
      const rows = grants
        .filter((grant) => principals.some((principal) => sameSecurityPrincipal(principal, grant.grantee)))
        .filter((grant) => privilegeGrantMatchesFilter(grant, target.object))
        .map((grant) => [
          grant.grantor.name,
          grant.grantee.name,
          grant.object.kind === 'SCHEMA'
            ? grant.object.schema
            : `${grant.object.schema}.${grant.object.table}`,
          grant.privilege,
          grant.grantOption ? 'YES' : 'NO',
        ]);
      return valuesPreparedQuery([
        { name: 'Grantor', type: 'varchar' },
        { name: 'Grantee', type: 'varchar' },
        { name: 'Table', type: 'varchar' },
        { name: 'Privilege', type: 'varchar' },
        { name: 'Grantable', type: 'varchar' },
      ], rows);
    }
    if (statement.kind === 'showSession') {
      const rows = showSessionProperties(session)
        .filter((property) => matchesLikePattern(property.name, statement.pattern, statement.escape))
        .sort((left, right) => left.name.localeCompare(right.name))
        .map((property) => [property.name, property.value, property.defaultValue, property.type, property.description]);
      return valuesPreparedQuery([
        { name: 'Name', type: 'varchar(57)' },
        { name: 'Value', type: 'varchar(14)' },
        { name: 'Default', type: 'varchar(14)' },
        { name: 'Type', type: 'varchar(7)' },
        { name: 'Description', type: 'varchar(152)' },
      ], rows);
    }
    if (statement.kind === 'showFunctions') {
      const functions = await listFunctionCatalog(this.catalogs, session, statement.schema);
      const columns = functionCatalogColumns(functions);
      const rows = functions
        .filter((row) => matchesLikePattern(row[0], statement.pattern, statement.escape))
        .sort(compareFunctionCatalogRows);
      return valuesPreparedQuery(columns, rows);
    }
    if (statement.kind === 'showCatalogs') {
      const rows = this.catalogs.listCatalogs()
        .filter((catalog) => matchesLikePattern(catalog, statement.pattern, statement.escape))
        .map((catalog) => [catalog]);
      return valuesPreparedQuery([{ name: 'Catalog', type: 'varchar' }], rows);
    }
    if (statement.kind === 'showSchemas') {
      const target = resolveCatalogTarget(statement.catalog, this.catalogs, session);
      const schemas = await this.catalogs.getForSchema(target.catalog, INFORMATION_SCHEMA_SCHEMA, session.transactionId).listSchemas();
      const rows = schemas
        .filter((schema) => matchesLikePattern(schema, statement.pattern, statement.escape))
        .sort()
        .map((schema) => [schema]);
      return valuesPreparedQuery([{ name: 'Schema', type: 'varchar' }], rows);
    }
    if (statement.kind === 'showTables') {
      const target = resolveShowSchemaTarget(statement.schema, this.catalogs, session);
      const schemas = await target.connector.listSchemas();
      if (!schemas.some((schema) => normalizeName(schema) === normalizeName(target.schema))) {
        throw new Error(`Schema ${target.catalog}.${target.schema} does not exist`);
      }
      const tables = await target.connector.listTables(target.schema);
      const views = await target.connector.listViews?.(target.schema) ?? [];
      const materializedViews = await target.connector.listMaterializedViews?.(target.schema) ?? [];
      const rows = [...new Set([...tables, ...views, ...materializedViews])]
        .filter((table) => matchesLikePattern(table, statement.pattern, statement.escape))
        .sort()
        .map((table) => [table]);
      return valuesPreparedQuery([{ name: 'Table', type: 'varchar' }], rows);
    }

    const target = resolveStatementTarget(statement.name, this.catalogs, session);
    const table = await target.connector.getTable(target.schema, target.table);
    const materializedView = await target.connector.getMaterializedView?.(target.schema, target.table);
    const view = table === undefined && materializedView === undefined
      ? await target.connector.getView?.(target.schema, target.table)
      : undefined;
    const columns = materializedView?.columns ?? table?.columns ?? view?.columns;
    if (columns === undefined) throw new Error(`Table ${target.catalog}.${target.schema}.${target.table} does not exist`);
    const rows = columns
      .filter((column) => !column.hidden && matchesLikePattern(column.name, statement.pattern, statement.escape))
      .map((column) => [column.name, column.type, '', column.comment ?? '']);
    return valuesPreparedQuery([
      { name: 'Column', type: 'varchar' },
      { name: 'Type', type: 'varchar' },
      { name: 'Extra', type: 'varchar' },
      { name: 'Comment', type: 'varchar' },
    ], rows);
  }

  private async prepareShowStats(
    statement: ShowStatsStatement,
    session: SessionContext,
    evaluationContext: QueryEvaluationContext,
  ): Promise<PreparedQuery> {
    if (statement.relation.kind === 'query') {
      return this.prepareShowStatsForQuery(statement.relation.query, session, evaluationContext);
    }

    const target = resolveStatementTarget(statement.relation.name, this.catalogs, session);
    const connectorSession = toConnectorSessionForStatement(session, target.catalog, target.schema);
    const table = await target.connector.getTable(target.schema, target.table, connectorSession);
    if (table !== undefined) {
      const statistics = await target.connector.getTableStatistics?.(table, connectorSession);
      return valuesPreparedQuery(showStatsColumns, showStatsTableRows(table.columns, statistics));
    }

    const view = await target.connector.getView?.(target.schema, target.table, connectorSession);
    if (view !== undefined) {
      const { catalog: _catalog, schema: _schema, ...sessionDefaults } = session;
      const viewSession: SessionContext = {
        ...sessionDefaults,
        ...(view.catalog === undefined ? {} : { catalog: view.catalog }),
        ...(view.schema === undefined ? {} : { schema: view.schema }),
      };
      return this.prepareShowStatsForQuery(view.query, viewSession, evaluationContext);
    }
    throw new Error(`Table ${target.catalog}.${target.schema}.${target.table} does not exist`);
  }

  private async prepareShowStatsForQuery(
    query: QueryStatement,
    session: SessionContext,
    evaluationContext: QueryEvaluationContext,
  ): Promise<PreparedQuery> {
    const querySession = applyQuerySessionProperties(query, session, evaluationContext);
    const queryEvaluationContext = createQueryEvaluationContext(querySession, evaluationContext.queryStartTime);
    const plan = await planQuery(
      withoutQuerySessionProperties(query),
      this.catalogs,
      querySession,
      new Map(),
      undefined,
      [],
      queryEvaluationContext,
    );
    return valuesPreparedQuery(showStatsColumns, showStatsPlanRows(plan));
  }

  private async prepareShowCreate(statement: ShowCreateStatement, session: SessionContext): Promise<PreparedQuery> {
    if (statement.kind === 'showCreateSchema') {
      const target = resolveSchemaTarget(statement.name, this.catalogs, session);
      const schemas = await target.connector.listSchemas();
      const schema = schemas.find((candidate) => normalizeName(candidate) === normalizeName(target.schema));
      if (schema === undefined) throw new Error(`Schema ${target.catalog}.${target.schema} does not exist`);
      const definition = await target.connector.getSchemaDefinition?.(schema);
      const owner = definition?.owner === undefined
        ? ''
        : ` AUTHORIZATION ${definition.owner.kind === 'ROLE' ? 'ROLE ' : ''}${formatSqlIdentifier(definition.owner.name)}`;
      const properties = Object.entries(definition?.properties ?? {})
        .map(([name, value]) => `${formatSqlIdentifier(name)} = ${formatExplainLiteral(value as SqlLiteral)}`);
      const withClause = properties.length === 0 ? '' : ` WITH (${properties.join(', ')})`;
      const ddl = `CREATE SCHEMA ${formatQualifiedIdentifier([target.catalog, schema])}${owner}${withClause}`;
      return valuesPreparedQuery([{ name: 'Create Schema', type: 'varchar' }], [[ddl]]);
    }

    const target = resolveStatementTarget(statement.name, this.catalogs, session);
    if (statement.kind === 'showCreateFunction') {
      const functions = await target.connector.listFunctions?.(target.schema) ?? [];
      const overloads = functions.filter((stored) => normalizeName(stored.definition.name) === normalizeName(target.table));
      if (overloads.length === 0) throw new Error(`Function ${target.catalog}.${target.schema}.${target.table} does not exist`);
      if (overloads.length > 1) throw new Error(`Function ${target.catalog}.${target.schema}.${target.table} is overloaded`);
      return valuesPreparedQuery([{ name: 'Create Function', type: 'varchar' }], [[overloads[0]!.createSql]]);
    }
    if (statement.kind === 'showCreateView') {
      const view = await target.connector.getView?.(target.schema, target.table);
      if (view === undefined) throw new Error(`View ${target.catalog}.${target.schema}.${target.table} does not exist`);
      const viewName = (await target.connector.listViews?.(target.schema) ?? [])
        .find((candidate) => normalizeName(candidate) === normalizeName(target.table)) ?? target.table;
      const ddl = `CREATE VIEW ${formatQualifiedIdentifier([target.catalog, target.schema, viewName])} AS\n${view.queryText.trim()}`;
      return valuesPreparedQuery([{ name: 'Create View', type: 'varchar' }], [[ddl]]);
    }
    if (statement.kind === 'showCreateMaterializedView') {
      const materializedView = await target.connector.getMaterializedView?.(target.schema, target.table);
      if (materializedView === undefined) {
        throw new Error(`Materialized view ${target.catalog}.${target.schema}.${target.table} does not exist`);
      }
      const viewName = (await target.connector.listMaterializedViews?.(target.schema) ?? [])
        .find((candidate) => normalizeName(candidate) === normalizeName(target.table)) ?? target.table;
      const comment = materializedView.comment == null
        ? ''
        : ` COMMENT ${formatExplainLiteral(materializedView.comment as SqlLiteral)}`;
      const properties = Object.entries(materializedView.properties ?? {})
        .map(([name, value]) => `${formatSqlIdentifier(name)} = ${formatExplainLiteral(value as SqlLiteral)}`);
      const withClause = properties.length === 0 ? '' : `\nWITH (${properties.join(', ')})`;
      const gracePeriod = materializedView.gracePeriod === undefined
        ? ''
        : `\nGRACE PERIOD INTERVAL '${intervalToString(materializedView.gracePeriod)}' ${materializedView.gracePeriod.type
          .replace(/^interval\s+/i, '').toUpperCase()}`;
      const staleBehavior = materializedView.staleBehavior === undefined
        ? ''
        : `\nWHEN STALE ${materializedView.staleBehavior}`;
      const ddl = `CREATE MATERIALIZED VIEW ${formatQualifiedIdentifier([target.catalog, target.schema, viewName])}${gracePeriod}${staleBehavior}${comment}${withClause} AS\n${materializedView.queryText.trim()}`;
      return valuesPreparedQuery([{ name: 'Create Materialized View', type: 'varchar' }], [[ddl]]);
    }

    if (await target.connector.getMaterializedView?.(target.schema, target.table) !== undefined) {
      throw new Error(`Table ${target.catalog}.${target.schema}.${target.table} does not exist`);
    }
    const table = await target.connector.getTable(target.schema, target.table);
    if (table === undefined) throw new Error(`Table ${target.catalog}.${target.schema}.${target.table} does not exist`);
    const columns = table.columns
      .filter((column) => !column.hidden)
      .map((column) => `   ${formatSqlIdentifier(column.name)} ${column.type}${column.nullable ? '' : ' NOT NULL'}`);
    const ddl = `CREATE TABLE ${formatQualifiedIdentifier([target.catalog, table.schema, table.name])} (\n${columns.join(',\n')}\n)`;
    return valuesPreparedQuery([{ name: 'Create Table', type: 'varchar' }], [[ddl]]);
  }

  private async prepareMutation(
    statement: UpdateStatement | DeleteStatement,
    session: SessionContext,
    signal: AbortSignal,
    queryId: string,
    evaluationContext: QueryEvaluationContext,
  ): Promise<PreparedQuery> {
    const target = resolveStatementTarget(statement.name, this.catalogs, session);
    const currentTable = await target.connector.getTable(target.schema, target.table);
    if (currentTable === undefined) throw new Error(`Table ${target.catalog}.${target.schema}.${target.table} does not exist`);
    const writeBranch = statement.branch ?? 'main';
    const writeTarget = await selectTableWriteTarget(
      target.connector,
      currentTable,
      writeBranch,
      toConnectorSessionForStatement(session, target.catalog, target.schema),
    );
    const table = writeTarget.table;
    await target.connector.checkCanAccess?.(
      { kind: 'TABLE', schema: target.schema, table: target.table },
      statement.kind === 'update' ? 'UPDATE' : 'DELETE',
      toConnectorSessionForStatement(session, target.catalog, target.schema),
    );
    await target.connector.checkCanAccess?.(
      { kind: 'TABLE', schema: target.schema, table: target.table },
      'SELECT',
      toConnectorSessionForStatement(session, target.catalog, target.schema),
    );
    if (statement.branch === undefined && target.connector.replaceRows === undefined) {
      throw new Error(`Connector ${target.catalog} does not support ${statement.kind.toUpperCase()}`);
    }
    if (statement.branch !== undefined && target.connector.replaceRowsOnBranch === undefined) {
      throw new Error(`Connector ${target.catalog} does not support ${statement.kind.toUpperCase()}`);
    }

    const assignments = statement.kind === 'update'
      ? resolveUpdateAssignments(table.columns, statement.assignments)
      : new Map<string, Expression>();
    const match = statement.where ?? { kind: 'literal', value: true } as const;
    const items = [
      { expression: match, alias: '__trino_match' },
      ...table.columns.map((column) => {
        const original: Expression = { kind: 'column', parts: [column.name] };
        const assignment = assignments.get(normalizeName(column.name));
        const expression: Expression = statement.kind === 'update' && assignment !== undefined
          ? { kind: 'case', branches: [{ condition: match, result: assignment }], elseExpression: original }
          : original;
        return { expression, alias: column.name };
      }),
    ];
    const source = await this.prepareQuery({
      kind: 'query',
      query: {
        kind: 'select',
        distinct: false,
        items,
        from: {
          kind: 'table',
          parts: [target.catalog, target.schema, target.table],
          ...(writeTarget.snapshotId === undefined || writeTarget.snapshotId === null
            ? {} : { version: { kind: 'literal', value: writeTarget.snapshotId } as const, useCurrentSchema: true }),
        },
      },
    }, {
      ...session,
      bypassObjectPrivileges: [{ catalog: target.catalog, schema: target.schema, table: target.table }],
    }, signal, `${queryId}.${statement.kind}`, evaluationContext);
    const affectedRows = { value: 0 };
    const rows = mutationRows(source.rows, table.columns, statement.kind === 'delete', affectedRows, signal);
    if (statement.branch === undefined) {
      await target.connector.replaceRows!.call(target.connector, table, rows, signal);
    } else {
      await target.connector.replaceRowsOnBranch!.call(target.connector, table, statement.branch, rows, signal);
    }
    return emptyPreparedQuery(statement.kind.toUpperCase(), source.progress, affectedRows.value);
  }

  private async prepareMerge(
    statement: MergeStatement,
    session: SessionContext,
    signal: AbortSignal,
    queryId: string,
    evaluationContext: QueryEvaluationContext,
  ): Promise<PreparedQuery> {
    const target = resolveStatementTarget(statement.name, this.catalogs, session);
    const currentTable = await target.connector.getTable(target.schema, target.table);
    if (currentTable === undefined) throw new Error(`Table ${target.catalog}.${target.schema}.${target.table} does not exist`);
    const writeBranch = statement.branch ?? 'main';
    const writeTarget = await selectTableWriteTarget(
      target.connector,
      currentTable,
      writeBranch,
      toConnectorSessionForStatement(session, target.catalog, target.schema),
    );
    const table = writeTarget.table;
    const requiredPrivileges = [...new Set(statement.clauses.map((clause) => {
      if (clause.action.kind === 'insert') return 'INSERT' as const;
      if (clause.action.kind === 'update') return 'UPDATE' as const;
      return 'DELETE' as const;
    }))];
    for (const privilege of requiredPrivileges) {
      await target.connector.checkCanAccess?.(
        { kind: 'TABLE', schema: target.schema, table: target.table },
        privilege,
        toConnectorSessionForStatement(session, target.catalog, target.schema),
      );
    }
    if (statement.branch === undefined && target.connector.replaceRows === undefined) {
      throw new Error(`Connector ${target.catalog} does not support MERGE`);
    }
    if (statement.branch !== undefined && target.connector.replaceRowsOnBranch === undefined) {
      throw new Error(`Connector ${target.catalog} does not support MERGE`);
    }

    const mergeExpressions = [
      statement.condition,
      ...statement.clauses.flatMap((clause) => [
        ...(clause.condition === undefined ? [] : [clause.condition]),
        ...(clause.action.kind === 'update'
          ? clause.action.assignments.map((assignment) => assignment.expression)
          : clause.action.kind === 'insert' ? clause.action.values : []),
      ]),
    ];
    if (mergeExpressions.some((expression) => containsAggregate(expression) || containsWindowCall(expression))) {
      throw new Error('MERGE conditions and action values cannot contain aggregate or window functions');
    }

    const sourcePlan = await planQuery(
      statement.source,
      this.catalogs,
      session,
      new Map(),
      undefined,
      [],
      evaluationContext,
    );
    const targetRowIdName = uniqueMergeName('__trino_merge_target_row_id', table.columns.map((column) => column.name));
    const sourceRowIdName = uniqueMergeName('__trino_merge_source_row_id', sourcePlan.outputColumns.map((column) => column.name));
    const targetAlias = statement.targetAlias ?? target.table;
    const sourceAlias = statement.sourceAlias ?? '__trino_merge_source';
    if (normalizeName(targetAlias) === normalizeName(sourceAlias)) {
      throw new Error('MERGE target and source aliases must be different');
    }

    const rowNumber: Expression = {
      kind: 'call',
      name: 'row_number',
      arguments: [],
      over: { kind: 'specification', specification: { partitionBy: [], orderBy: [] } },
    };
    const targetInputAlias = '__trino_merge_target_input';
    const sourceInputAlias = '__trino_merge_source_input';
    const targetInput: QueryStatement = {
      kind: 'query',
      query: {
        kind: 'select',
        distinct: false,
        items: [
          { expression: rowNumber, alias: targetRowIdName },
          ...table.columns.map((column) => ({
            expression: { kind: 'column', parts: [targetInputAlias, column.name] } as Expression,
            alias: column.name,
          })),
        ],
        from: {
          kind: 'table',
          parts: [target.catalog, target.schema, target.table],
          ...(writeTarget.snapshotId === undefined || writeTarget.snapshotId === null
            ? {} : { version: { kind: 'literal', value: writeTarget.snapshotId } as const, useCurrentSchema: true }),
          alias: targetInputAlias,
        },
      },
    };
    const sourceInput: QueryStatement = {
      kind: 'query',
      query: {
        kind: 'select',
        distinct: false,
        items: [
          { expression: rowNumber, alias: sourceRowIdName },
          { expression: { kind: 'star' } },
        ],
        from: { kind: 'subquery', query: statement.source, alias: sourceInputAlias },
      },
    };

    const targetIdExpression: Expression = { kind: 'column', parts: [targetAlias, targetRowIdName] };
    const sourceIdExpression: Expression = { kind: 'column', parts: [sourceAlias, sourceRowIdName] };
    const targetPresent: Expression = { kind: 'isNull', expression: targetIdExpression, negated: true };
    const sourcePresent: Expression = { kind: 'isNull', expression: sourceIdExpression, negated: true };
    const targetAbsent: Expression = { kind: 'isNull', expression: targetIdExpression, negated: false };
    const clauseConditions = statement.clauses.map((clause) => andMergeConditions([
      ...(clause.match === 'MATCHED' ? [targetPresent] : [targetAbsent]),
      sourcePresent,
      clause.condition ?? { kind: 'literal', value: true },
    ]));

    const assignmentsByClause = statement.clauses.map((clause) =>
      clause.action.kind === 'update' ? resolveUpdateAssignments(table.columns, clause.action.assignments) : new Map<string, Expression>());
    const insertColumnsByClause = statement.clauses.map((clause) => {
      if (clause.match === 'MATCHED' && clause.action.kind === 'insert') {
        throw new Error('WHEN MATCHED supports DELETE or UPDATE actions');
      }
      if (clause.match === 'NOT MATCHED' && clause.action.kind !== 'insert') {
        throw new Error('WHEN NOT MATCHED supports INSERT actions');
      }
      if (clause.action.kind !== 'insert') return [] as readonly Column[];
      const columns = resolveInsertColumns(table.columns, clause.action.columns);
      if (clause.action.values.length !== columns.length) {
        throw new Error(`MERGE INSERT has ${clause.action.values.length} values for ${columns.length} target columns`);
      }
      return columns;
    });

    const targetColumnExpressions = table.columns.map((column): Expression => ({
      kind: 'column',
      parts: [targetAlias, column.name],
    }));
    const actionCodeExpression: Expression = {
      kind: 'case',
      branches: statement.clauses.map((_clause, index) => ({
        condition: clauseConditions[index]!,
        result: { kind: 'literal', value: BigInt(index + 1) },
      })),
      elseExpression: { kind: 'literal', value: 0n },
    };
    const targetResultExpressions = table.columns.map((column, columnIndex): Expression => {
      const original = targetColumnExpressions[columnIndex]!;
      return {
        kind: 'case',
        branches: statement.clauses.flatMap((clause, index) => clause.match === 'MATCHED'
          ? [{
            condition: clauseConditions[index]!,
            result: assignmentsByClause[index]!.get(normalizeName(column.name)) ?? original,
          }]
          : []),
        elseExpression: original,
      };
    });
    const insertResultExpressions = table.columns.map((column): Expression => ({
      kind: 'case',
      branches: statement.clauses.flatMap((clause, index) => {
        if (clause.match !== 'NOT MATCHED' || clause.action.kind !== 'insert') return [];
        const valueIndex = insertColumnsByClause[index]!.findIndex((candidate) =>
          normalizeName(candidate.name) === normalizeName(column.name));
        return [{
          condition: clauseConditions[index]!,
          result: valueIndex < 0
            ? { kind: 'literal', value: null }
            : clause.action.values[valueIndex]!,
        }];
      }),
      elseExpression: { kind: 'literal', value: null },
    }));

    const projectionItems: { readonly expression: Expression; readonly alias: string }[] = [];
    const appendProjection = (expression: Expression, alias: string): number => {
      const index = projectionItems.length;
      projectionItems.push({ expression, alias });
      return index;
    };
    const targetIdIndex = appendProjection(targetIdExpression, '__merge_target_id');
    const sourceIdIndex = appendProjection(sourceIdExpression, '__merge_source_id');
    const actionCodeIndex = appendProjection(actionCodeExpression, '__merge_action_code');
    const targetValueIndexes = targetResultExpressions.map((expression, index) =>
      appendProjection(expression, `__merge_target_value_${index}`));
    const insertValueIndexes = insertResultExpressions.map((expression, index) =>
      appendProjection(expression, `__merge_insert_value_${index}`));

    const joined = await this.prepareQuery({
      kind: 'query',
      query: {
        kind: 'select',
        distinct: false,
        items: projectionItems,
        from: {
          kind: 'join',
          type: 'FULL',
          left: { kind: 'subquery', query: targetInput, alias: targetAlias },
          right: { kind: 'subquery', query: sourceInput, alias: sourceAlias },
          condition: statement.condition,
        },
      },
    }, {
      ...session,
      bypassObjectPrivileges: [{ catalog: target.catalog, schema: target.schema, table: target.table }],
    }, signal, `${queryId}.merge`, evaluationContext);

    const affectedRows = { value: 0 };
    const rows = mergeRows(joined.rows, table.columns, statement.clauses, {
        targetIdIndex,
        sourceIdIndex,
        actionCodeIndex,
        targetValueIndexes,
        insertValueIndexes,
      }, affectedRows, signal);
    if (statement.branch === undefined) {
      await target.connector.replaceRows!.call(target.connector, table, rows, signal);
    } else {
      await target.connector.replaceRowsOnBranch!.call(target.connector, table, statement.branch, rows, signal);
    }
    return emptyPreparedQuery('MERGE', joined.progress, affectedRows.value);
  }

  private async resolveExpressionSubqueries(
    plan: QueryPlan,
    queryId: string,
    signal: AbortSignal,
    progress: ExecutionProgress,
  ): Promise<QueryPlan> {
    if (signal.aborted) return plan;
    if (plan.kind === 'recursiveInput') return plan;
    if (plan.kind === 'recursive') {
      const [seed, step] = await Promise.all([
        this.resolveExpressionSubqueries(plan.seed, `${queryId}.seed`, signal, progress),
        this.resolveExpressionSubqueries(plan.step, `${queryId}.step`, signal, progress),
      ]);
      return { ...plan, seed, step };
    }
    if (plan.kind === 'setOperation') {
      const [left, right] = await Promise.all([
        this.resolveExpressionSubqueries(plan.left, `${queryId}.left`, signal, progress),
        this.resolveExpressionSubqueries(plan.right, `${queryId}.right`, signal, progress),
      ]);
      return { ...plan, left, right };
    }
    if (plan.kind === 'postProcess') {
      return {
        ...plan,
        input: await this.resolveExpressionSubqueries(plan.input, `${queryId}.input`, signal, progress),
      };
    }
    if (plan.kind === 'values') {
      const results = new Map<string, readonly (readonly TrinoValue[])[]>();
      const remaining: typeof plan.expressionSubqueries[number][] = [];
      for (const [index, subquery] of plan.expressionSubqueries.entries()) {
        if (signal.aborted) return plan;
        const subqueryPlan = await this.resolveExpressionSubqueries(
          subquery.plan,
          `${queryId}.expression${index}`,
          signal,
          progress,
        );
        if (subquery.correlated || containsRecursiveInput(subqueryPlan)) {
          remaining.push({ ...subquery, plan: subqueryPlan });
          continue;
        }
        const rows: (readonly TrinoValue[])[] = [];
        for await (const row of this.executePlan(subqueryPlan, `${queryId}.expression${index}`, signal, progress)) {
          rows.push(row);
          if (subquery.mode === 'exists' && rows.length > 0) break;
          if (subquery.mode === 'scalar' && rows.length > 1) break;
        }
        if (subquery.mode === 'scalar' && rows.length > 1) {
          throw new TrinoSqlError('SUBQUERY_MULTIPLE_ROWS', 'Scalar subquery returned more than one row');
        }
        results.set(subquery.queryKey, rows);
      }
      return {
        ...plan,
        rows: plan.rows.map((row) => row.map((expression) => rewriteExpressionSubqueries(expression, results))),
        expressionSubqueries: remaining,
      };
    }

    const source = await this.resolveRelationPlans(plan.source, queryId, signal, progress);
    const results = new Map<string, readonly (readonly TrinoValue[])[]>();
    const remaining: typeof plan.expressionSubqueries[number][] = [];
    for (const [index, subquery] of plan.expressionSubqueries.entries()) {
      if (signal.aborted) return plan;
      const subqueryPlan = await this.resolveExpressionSubqueries(
        subquery.plan,
        `${queryId}.expression${index}`,
        signal,
        progress,
      );
      if (subquery.correlated || containsRecursiveInput(subqueryPlan)) {
        remaining.push({ ...subquery, plan: subqueryPlan });
        continue;
      }
      const rows: (readonly TrinoValue[])[] = [];
      for await (const row of this.executePlan(subqueryPlan, `${queryId}.expression${index}`, signal, progress)) {
        rows.push(row);
        if (subquery.mode === 'exists' && rows.length > 0) break;
        if (subquery.mode === 'scalar' && rows.length > 1) break;
      }
      if (subquery.mode === 'scalar' && rows.length > 1) {
        throw new TrinoSqlError('SUBQUERY_MULTIPLE_ROWS', 'Scalar subquery returned more than one row');
      }
      results.set(subquery.queryKey, rows);
    }

    return {
      ...plan,
      source: source.kind === 'single' ? source : rewriteRelationExpressions(source, results),
      projections: plan.projections.map((projection) => ({
        ...projection,
        expression: rewriteExpressionSubqueries(projection.expression, results),
      })),
      workerProjections: plan.workerProjections.map((projection) => ({
        ...projection,
        expression: rewriteExpressionSubqueries(projection.expression, results),
      })),
      aggregateSpecs: plan.aggregateSpecs.map((spec) => {
        const expression = rewriteExpressionSubqueries(spec.expression, results);
        if (expression.kind !== 'call') throw new Error('Aggregate expression changed during subquery planning');
        return { ...spec, expression };
      }),
      groupBy: plan.groupBy.map((expression) => rewriteExpressionSubqueries(expression, results)),
      ...(plan.groupingSets === undefined ? {} : {
        groupingSets: plan.groupingSets.map((set) => set.map((expression) => rewriteExpressionSubqueries(expression, results))),
      }),
      windowExpressions: plan.windowExpressions.map((expression) =>
        rewriteExpressionSubqueries(expression, results) as typeof expression),
      sortItems: plan.sortItems.map((item) => ({
        ...item,
        expression: rewriteExpressionSubqueries(item.expression, results),
      })),
      ...(plan.filter === undefined ? {} : { filter: rewriteExpressionSubqueries(plan.filter, results) }),
      ...(plan.having === undefined ? {} : { having: rewriteExpressionSubqueries(plan.having, results) }),
      expressionSubqueries: remaining,
    };
  }

  private async resolveRelationPlans(source: RelationSource, queryId: string, signal: AbortSignal, progress: ExecutionProgress): Promise<RelationSource>;
  private async resolveRelationPlans(source: PlanSource, queryId: string, signal: AbortSignal, progress: ExecutionProgress): Promise<PlanSource>;
  private async resolveRelationPlans(
    source: PlanSource,
    queryId: string,
    signal: AbortSignal,
    progress: ExecutionProgress,
  ): Promise<PlanSource> {
    if (source.kind === 'single' || source.kind === 'scan' || source.kind === 'unnest' || source.kind === 'jsonTable') return source;
    if (source.kind === 'sample') {
      return { ...source, input: await this.resolveRelationPlans(source.input, queryId, signal, progress) };
    }
    if (source.kind === 'matchRecognize') {
      return {
        ...source,
        input: await this.resolveRelationPlans(source.input, `${queryId}.matchRecognize${source.relationIndex}`, signal, progress),
      };
    }
    if (source.kind === 'tableFunction') {
      return {
        ...source,
        arguments: await Promise.all(source.arguments.map(async (argument): Promise<PlannedTableFunctionArgument> =>
          argument.kind !== 'table'
            ? argument
            : {
              ...argument,
              source: await this.resolveRelationPlans(argument.source, `${queryId}.tableArgument`, signal, progress),
            })),
      };
    }
    if (source.kind === 'subquery') {
      return {
        ...source,
        plan: await this.resolveExpressionSubqueries(source.plan, `${queryId}.relation${source.relationIndex}`, signal, progress),
      };
    }
    const [left, right] = await Promise.all([
      this.resolveRelationPlans(source.left, queryId, signal, progress),
      this.resolveRelationPlans(source.right, queryId, signal, progress),
    ]);
    return { ...source, left, right };
  }

  private async *executePlan(
    plan: QueryPlan,
    queryId: string,
    signal: AbortSignal,
    progress: ExecutionProgress,
    correlationRows: readonly Row[] = [],
  ): AsyncIterable<readonly TrinoValue[]> {
    if (signal.aborted) return;
    if (plan.kind === 'recursiveInput') {
      const rows = this.recursiveInputs.get(progress)?.get(plan.recursionId);
      if (rows === undefined) throw new Error('Recursive reference is only available while evaluating its recursive step');
      yield* rows;
      return;
    }
    if (plan.kind === 'recursive') {
      const output: (readonly TrinoValue[])[] = [];
      const seen = plan.all ? undefined : new Set<string>();
      const appendUnique = (raw: readonly TrinoValue[]): readonly TrinoValue[] | undefined => {
        const row = coerceSetRow(raw, plan.outputColumns);
        if (seen !== undefined) {
          const key = setRowKey(row);
          if (seen.has(key)) return undefined;
          seen.add(key);
        }
        return row;
      };
      const frontier: (readonly TrinoValue[])[] = [];
      for await (const raw of this.executePlan(plan.seed, `${queryId}.seed`, signal, progress, correlationRows)) {
        if (signal.aborted) return;
        const row = appendUnique(raw);
        if (row === undefined) continue;
        output.push(row);
        frontier.push(row);
      }

      let current = frontier;
      for (let depth = 0; depth <= plan.maxRecursionDepth && current.length > 0; depth++) {
        if (signal.aborted) return;
        let recursiveInputs = this.recursiveInputs.get(progress);
        if (recursiveInputs === undefined) {
          recursiveInputs = new Map();
          this.recursiveInputs.set(progress, recursiveInputs);
        }
        const previous = recursiveInputs.get(plan.recursionId);
        recursiveInputs.set(plan.recursionId, current);
        const next: (readonly TrinoValue[])[] = [];
        try {
          for await (const raw of this.executePlan(plan.step, `${queryId}.step${depth + 1}`, signal, progress, correlationRows)) {
            if (signal.aborted) return;
            const row = appendUnique(raw);
            if (row === undefined) continue;
            if (depth === plan.maxRecursionDepth) {
              throw new Error(`Recursion depth limit exceeded (${plan.maxRecursionDepth}). Use 'max_recursion_depth' session property to modify the limit.`);
            }
            output.push(row);
            next.push(row);
          }
        } finally {
          if (previous === undefined) recursiveInputs.delete(plan.recursionId);
          else recursiveInputs.set(plan.recursionId, previous);
        }
        current = next;
      }
      yield* output;
      return;
    }
    if (plan.kind === 'setOperation') {
      yield* setOperationRows(
        plan,
        this.executePlan(plan.left, `${queryId}.left`, signal, progress, correlationRows),
        this.executePlan(plan.right, `${queryId}.right`, signal, progress, correlationRows),
        signal,
      );
      return;
    }
    if (plan.kind === 'postProcess') {
      yield* postProcessRows(
        plan,
        this.executePlan(plan.input, `${queryId}.input`, signal, progress, correlationRows),
        signal,
      );
      return;
    }
    if (plan.kind === 'values') {
      if (plan.outerReferences.length > 0) {
        if (correlationRows.length === 0) throw new Error('Correlated subquery requires an outer row');
        plan = instantiateCorrelatedValuesPlan(plan, correlationRows);
      }
      const expressionRow: Row = {};
      for (const [rowIndex, expressions] of plan.rows.entries()) {
        if (signal.aborted) return;
        const row = await this.resolveSubqueriesForRow(
          plan,
          expressionRow,
          `${queryId}.row${rowIndex}`,
          signal,
          progress,
          correlationRows,
          undefined,
          false,
        );
        yield expressions.map((expression, columnIndex) => coerceSetValue(
          evaluate(expression, row, progress.evaluationContext),
          plan.outputColumns[columnIndex]!.type,
          'VALUES',
        ));
      }
      return;
    }

    if (plan.outerReferences.length > 0) {
      if (correlationRows.length === 0) throw new Error('Correlated subquery requires an outer row');
      plan = instantiateCorrelatedPlan(plan, correlationRows);
    }

    if (plan.requiresCoordinator
      || plan.source.kind === 'join'
      || plan.source.kind === 'unnest'
      || plan.source.kind === 'sample'
      || plan.source.kind === 'subquery'
      || plan.source.kind === 'jsonTable'
      || plan.source.kind === 'tableFunction'
      || plan.source.kind === 'matchRecognize'
      || plan.groupingSets !== undefined
      || plan.windowExpressions.length > 0
      || plan.expressionSubqueries.length > 0
      || (plan.source.kind === 'scan' && plan.source.requiresBinding)) {
      const resultPlan = (plan.windowExpressions.length > 0
        || plan.expressionSubqueries.length > 0
        || plan.groupingSets !== undefined) && plan.aggregate
        ? { ...plan, aggregate: false }
        : plan;
      yield* this.finishRows(
        resultPlan,
        this.relationRows(plan, queryId, signal, progress, correlationRows),
        signal,
        progress.evaluationContext,
      );
      return;
    }
    yield* this.finishRows(plan, this.executeScheduledPlan(plan, queryId, signal, progress), signal, progress.evaluationContext);
  }

  private executeScheduledPlan(
    plan: SelectPlan,
    queryId: string,
    signal: AbortSignal,
    progress: ExecutionProgress,
  ): AsyncIterable<readonly TrinoValue[]> {
    const transaction = plan.transactionId === undefined ? undefined : this.#transactions.get(plan.transactionId);
    if (transaction !== undefined && !transaction.readOnly) {
      return this.scheduler.execute(plan, queryId, signal, progress, [this.transactionWorker]);
    }
    if (plan.source.kind === 'scan' && this.catalogs.get(plan.source.catalog).supportsRemoteExecution === false) {
      return this.scheduler.execute(plan, queryId, signal, progress, [this.transactionWorker]);
    }
    return this.scheduler.execute(plan, queryId, signal, progress);
  }

  private async *relationRows(
    plan: SelectPlan,
    queryId: string,
    signal: AbortSignal,
    progress: ExecutionProgress,
    correlationRows: readonly Row[],
  ): AsyncIterable<readonly TrinoValue[]> {
    if (!plan.aggregate && plan.groupingSets === undefined && plan.windowExpressions.length === 0) {
      const rows = this.readRelationStream(plan.source, plan, queryId, signal, progress, correlationRows);
      const preparedRows = plan.expressionSubqueries.length === 0
        ? rows
        : this.rowsWithSubqueryResults(plan, rows, queryId, signal, progress, correlationRows);
      for await (const row of preparedRows) {
        if (signal.aborted) return;
        if (plan.filter !== undefined && evaluate(plan.filter, row, progress.evaluationContext) !== true) continue;
        const output = plan.projections.map((projection) => evaluate(projection.expression, row, progress.evaluationContext));
        const sortValues = plan.sortItems.map((item) => evaluate(item.expression, row, progress.evaluationContext));
        yield [...output, ...sortValues];
      }
      return;
    }
    const rows = await this.readRelation(plan.source, plan, queryId, signal, progress, correlationRows);
    const preparedRows = this.rowsWithSubqueryResults(plan, recordsAsAsync(rows), queryId, signal, progress, correlationRows);
    if (plan.windowExpressions.length > 0) {
      let emptyRepresentative: Row | undefined;
      if (plan.aggregate && rows.length === 0
        && (plan.groupBy.length === 0 || plan.groupingSets?.some((set) => set.length === 0))) {
        emptyRepresentative = await this.resolveSubqueriesForRow(plan, {}, `${queryId}.empty`, signal, progress, correlationRows);
      }
      yield* evaluateWindowedRows(plan, preparedRows, signal, emptyRepresentative, progress.evaluationContext);
      return;
    }
    if (plan.aggregate && plan.expressionSubqueries.length > 0) {
      let emptyRepresentative: Row | undefined;
      if (rows.length === 0 && (plan.groupBy.length === 0 || plan.groupingSets?.some((set) => set.length === 0))) {
        emptyRepresentative = await this.resolveSubqueriesForRow(plan, {}, `${queryId}.empty`, signal, progress, correlationRows);
      }
      yield* aggregateResolvedRows(plan, preparedRows, signal, emptyRepresentative, progress.evaluationContext);
      return;
    }
    if (plan.aggregate && plan.groupingSets !== undefined) {
      let emptyRepresentative: Row | undefined;
      if (rows.length === 0 && plan.groupingSets.some((set) => set.length === 0)) {
        emptyRepresentative = await this.resolveSubqueriesForRow(plan, {}, `${queryId}.empty`, signal, progress, correlationRows);
      }
      yield* aggregateResolvedRows(plan, preparedRows, signal, emptyRepresentative, progress.evaluationContext);
      return;
    }
    if (plan.aggregate) {
      yield* aggregateJoinedRows(plan, rows, signal, progress.evaluationContext);
      return;
    }
    for await (const row of preparedRows) {
      if (signal.aborted) return;
      if (plan.filter !== undefined && evaluate(plan.filter, row, progress.evaluationContext) !== true) continue;
      const output = plan.projections.map((projection) => evaluate(projection.expression, row, progress.evaluationContext));
      const sortValues = plan.sortItems.map((item) => evaluate(item.expression, row, progress.evaluationContext));
      yield [...output, ...sortValues];
    }
  }

  private async *readRelationStream(
    source: PlanSource,
    plan: SelectPlan,
    queryId: string,
    signal: AbortSignal,
    progress: ExecutionProgress,
    correlationRows: readonly Row[],
  ): AsyncIterable<Row> {
    if (signal.aborted) return;
    if (source.kind === 'sample') {
      yield* this.readSample(source, plan, queryId, signal, progress, correlationRows);
      return;
    }
    if (source.kind === 'join') {
      const hashKeys = partitionedJoinKeys(source, plan.inputColumns);
      const workers = this.partitionedJoinWorkers(plan);
      const distribution = joinExchangeDistribution(source, hashKeys, plan);
      if (distribution !== undefined
        && this.canExchangeJoinScans(source, plan, workers)) {
        yield* this.executeExchangedPartitionedJoin(
          source,
          hashKeys,
          distribution,
          plan,
          queryId,
          signal,
          progress,
          workers,
        );
        return;
      }
    }
    const rows = await this.readRelation(source, plan, queryId, signal, progress, correlationRows);
    for (const row of rows) {
      if (signal.aborted) return;
      yield row;
    }
  }

  private async readRelation(
    source: PlanSource,
    plan: SelectPlan,
    queryId: string,
    signal: AbortSignal,
    progress: ExecutionProgress,
    correlationRows: readonly Row[],
  ): Promise<readonly Row[]> {
    if (signal.aborted) return [];
    if (source.kind === 'single') return [{}];
    if (source.kind === 'sample') {
      const rows: Row[] = [];
      for await (const row of this.readSample(source, plan, queryId, signal, progress, correlationRows)) rows.push(row);
      return rows;
    }
    if (source.kind === 'join') {
      if (source.right.kind === 'unnest') {
        const left = await this.readRelation(source.left, plan, queryId, signal, progress, correlationRows);
        const conditionSubqueries = source.condition === undefined ? new Set<string>() : expressionSubqueryKeys(source.condition);
        const unnestSubqueries = new Set(source.right.expressions.flatMap((expression) => [...expressionSubqueryKeys(expression)]));
        let candidateIndex = 0;
        const output: Row[] = [];
        for (const [leftIndex, leftRow] of left.entries()) {
          if (signal.aborted) break;
          const unnestRow = unnestSubqueries.size === 0
            ? leftRow
            : await this.resolveSubqueriesForRow(
              plan,
              leftRow,
              `${queryId}.unnest${source.right.relationIndex}.row${leftIndex}`,
              signal,
              progress,
              correlationRows,
              unnestSubqueries,
            );
          const right = unnestRows(source.right, unnestRow, progress.evaluationContext);
          await appendJoinRows(output, source, [leftRow], right, plan, signal, async (row) => {
            const resolved = conditionSubqueries.size === 0
              ? row
              : await this.resolveSubqueriesForRow(
                plan,
                row,
                `${queryId}.join${candidateIndex++}`,
                signal,
                progress,
                correlationRows,
                conditionSubqueries,
              );
            return { row: resolved, matches: source.condition === undefined || evaluate(source.condition, resolved, progress.evaluationContext) === true };
          }, progress.evaluationContext);
        }
        return output;
      }
      const rightSource = source.right;
      if (rightSource.kind === 'jsonTable'
        || rightSource.kind === 'tableFunction'
        || (rightSource.kind === 'subquery' && rightSource.lateral === true)
        || source.rightNeedsOuterContext === true) {
        const left = await this.readRelation(source.left, plan, queryId, signal, progress, correlationRows);
        const conditionSubqueries = source.condition === undefined ? new Set<string>() : expressionSubqueryKeys(source.condition);
        let candidateIndex = 0;
        const output: Row[] = [];
        for (const [leftIndex, leftRow] of left.entries()) {
          if (signal.aborted) break;
          const rightQueryId = rightSource.kind === 'subquery'
            ? `${queryId}.lateral${rightSource.relationIndex}.row${leftIndex}`
            : rightSource.kind === 'tableFunction'
              ? `${queryId}.tableFunction${rightSource.relationIndex}.row${leftIndex}`
              : `${queryId}.right.row${leftIndex}`;
          const right = rightSource.kind === 'subquery'
            ? await this.readSubqueryRelation(
              rightSource,
              rightQueryId,
              signal,
              progress,
              [leftRow, ...correlationRows],
            )
            : await this.readRelation(
              rightSource,
              plan,
              rightQueryId,
              signal,
              progress,
              [leftRow, ...correlationRows],
            );
          await appendJoinRows(output, source, [leftRow], right, plan, signal, async (row) => {
            const resolved = conditionSubqueries.size === 0
              ? row
              : await this.resolveSubqueriesForRow(
                plan,
                row,
                `${rightQueryId}.join${candidateIndex++}`,
                signal,
                progress,
                correlationRows,
                conditionSubqueries,
              );
            return { row: resolved, matches: source.condition === undefined || evaluate(source.condition, resolved, progress.evaluationContext) === true };
          }, progress.evaluationContext);
        }
        return output;
      }
      const hashKeys = partitionedJoinKeys(source, plan.inputColumns);
      const joinWorkers = this.partitionedJoinWorkers(plan);
      const distribution = joinExchangeDistribution(source, hashKeys, plan);
      if (distribution === 'broadcast' && source.joinType === 'CROSS'
        && this.canExchangeJoinScans(source, plan, joinWorkers)) {
        const output: Row[] = [];
        for await (const row of this.executeExchangedPartitionedJoin(
          source,
          hashKeys,
          distribution,
          plan,
          queryId,
          signal,
          progress,
          joinWorkers,
        )) {
          output.push(row);
        }
        return output;
      }
      if (hashKeys.length > 0 && joinWorkers.length > 0) {
        if (distribution !== undefined && this.canExchangeJoinScans(source, plan, joinWorkers)) {
          const output: Row[] = [];
          for await (const row of this.executeExchangedPartitionedJoin(
            source,
            hashKeys,
            distribution,
            plan,
            queryId,
            signal,
            progress,
            joinWorkers,
          )) {
            output.push(row);
          }
          return output;
        }
        const [left, right] = await Promise.all([
          this.readRelation(source.left, plan, queryId, signal, progress, correlationRows),
          this.readRelation(source.right, plan, queryId, signal, progress, correlationRows),
        ]);
        const worker = joinWorkers.length === 1 ? joinWorkers[0] : undefined;
        if (worker instanceof LocalWorker && worker.executePartitionedJoin === LocalWorker.prototype.executePartitionedJoin) {
          // Both inputs already live in this process. Keep rows in their bound
          // form instead of flattening and reconstructing every joined record.
          progress.workerIds.add(worker.id);
          const output: Row[] = [];
          await appendJoinRows(output, source, left, right, plan, signal, undefined, progress.evaluationContext, hashKeys);
          return output;
        }
        return this.executePartitionedJoin(source, hashKeys, left, right, queryId, signal, progress, joinWorkers);
      }
      const [left, right] = await Promise.all([
        this.readRelation(source.left, plan, queryId, signal, progress, correlationRows),
        this.readRelation(source.right, plan, queryId, signal, progress, correlationRows),
      ]);
      const conditionSubqueries = source.condition === undefined ? new Set<string>() : expressionSubqueryKeys(source.condition);
      let candidateIndex = 0;
      const output: Row[] = [];
      await appendJoinRows(output, source, left, right, plan, signal, async (row) => {
        const resolved = conditionSubqueries.size === 0
          ? row
          : await this.resolveSubqueriesForRow(
            plan,
            row,
            `${queryId}.join${candidateIndex++}`,
            signal,
            progress,
            correlationRows,
            conditionSubqueries,
          );
        return { row: resolved, matches: source.condition === undefined || evaluate(source.condition, resolved, progress.evaluationContext) === true };
      }, progress.evaluationContext);
      return output;
    }

    if (source.kind === 'subquery') {
      return this.readSubqueryRelation(source, `${queryId}.subquery${source.relationIndex}`, signal, progress, correlationRows);
    }

    if (source.kind === 'unnest') {
      const unnestSubqueries = new Set(source.expressions.flatMap((expression) => [...expressionSubqueryKeys(expression)]));
      const inputRow: Row = unnestSubqueries.size === 0
        ? {}
        : await this.resolveSubqueriesForRow(
          plan,
          {},
          `${queryId}.unnest${source.relationIndex}`,
          signal,
          progress,
          correlationRows,
          unnestSubqueries,
        );
      return unnestRows(source, inputRow, progress.evaluationContext);
    }

    if (source.kind === 'jsonTable') {
      const tableSubqueries = jsonTableSubqueryKeys(source);
      const inputRow: Row = tableSubqueries.size === 0
        ? correlationRows[0] ?? {}
        : await this.resolveSubqueriesForRow(
          plan,
          correlationRows[0] ?? {},
          `${queryId}.jsonTable${source.relationIndex}`,
          signal,
          progress,
          correlationRows.slice(1),
          tableSubqueries,
        );
      return evaluateJsonTableRows(source.specification, inputRow, progress.evaluationContext).map((values) => {
        const row: Record<string, TrinoValue> = {};
        source.keys.forEach((key, index) => { row[key] = values[index] ?? null; });
        return row;
      });
    }

    if (source.kind === 'tableFunction') {
      return this.readTableFunction(source, plan, queryId, signal, progress, correlationRows);
    }

    if (source.kind === 'matchRecognize') {
      const input = await this.readRelation(source.input, plan, queryId, signal, progress, correlationRows);
      return evaluateMatchRecognize(
        source,
        input,
        progress.evaluationContext ?? { queryStartTime: Date.now(), timeZone: 'UTC' },
      );
    }

    const scanPlan = relationScanPlan(source, plan);
    const result: Row[] = [];
    let rowsRead = 0;
    for await (const values of this.executeScheduledPlan(scanPlan, queryId, signal, progress)) {
      if (signal.aborted) break;
      if (shouldYieldForEvents(++rowsRead) && !(await yieldForEvents(signal))) break;
      const row: Record<string, TrinoValue> = {};
      source.keys.forEach((key, index) => { row[key] = values[index] ?? null; });
      result.push(row);
    }
    return result;
  }

  private async *readSample(
    source: SampleSource,
    plan: SelectPlan,
    queryId: string,
    signal: AbortSignal,
    progress: ExecutionProgress,
    correlationRows: readonly Row[],
  ): AsyncIterable<Row> {
    if (source.ratio === 0) return;
    let input = source.input;
    if (source.method === 'SYSTEM' && source.ratio < 1 && input.kind === 'scan') {
      input = { ...input, splits: input.splits.filter(() => Math.random() < source.ratio) };
    }
    let count = 0;
    for await (const row of this.readRelationStream(input, plan, queryId, signal, progress, correlationRows)) {
      if (signal.aborted) return;
      if (shouldYieldForEvents(++count) && !(await yieldForEvents(signal))) return;
      if (source.method === 'SYSTEM' || source.ratio === 1 || Math.random() < source.ratio) yield row;
    }
  }

  private partitionedJoinWorkers(plan: SelectPlan): readonly Worker[] {
    const transaction = plan.transactionId === undefined ? undefined : this.#transactions.get(plan.transactionId);
    const workers = transaction !== undefined && !transaction.readOnly
      ? [this.transactionWorker]
      : this.workers;
    return workers.filter((worker) => worker.executePartitionedJoin !== undefined);
  }

  private canExchangeJoinScans(
    source: JoinSource,
    plan: SelectPlan,
    workers: readonly Worker[],
  ): source is JoinSource & { readonly left: ScanSource; readonly right: ScanSource } {
    if (source.left.kind !== 'scan' || source.right.kind !== 'scan'
      || source.left.requiresBinding || source.right.requiresBinding
      || workers.length === 0
      || !workers.every((worker) => worker.exchangeEndpoint !== undefined
        && worker.openExchange !== undefined && worker.finishExchange !== undefined
        && worker.clearExchange !== undefined)) {
      return false;
    }
    const transaction = plan.transactionId === undefined ? undefined : this.#transactions.get(plan.transactionId);
    if (transaction !== undefined && !transaction.readOnly) return false;
    return this.catalogs.get(source.left.catalog).supportsRemoteExecution !== false
      && this.catalogs.get(source.right.catalog).supportsRemoteExecution !== false;
  }

  private executeExchangedPartitionedJoin(
    source: JoinSource & { readonly left: ScanSource; readonly right: ScanSource },
    hashKeys: readonly JoinKeyPair[],
    distribution: 'hash' | 'broadcast',
    plan: SelectPlan,
    queryId: string,
    signal: AbortSignal,
    progress: ExecutionProgress,
    workers: readonly Worker[],
  ): AsyncIterable<Row> {
    return this.streamExchangedPartitionedJoin(source, hashKeys, distribution, plan, queryId, signal, progress, workers);
  }

  private async *streamExchangedPartitionedJoin(
    source: JoinSource & { readonly left: ScanSource; readonly right: ScanSource },
    hashKeys: readonly JoinKeyPair[],
    distribution: 'hash' | 'broadcast',
    plan: SelectPlan,
    queryId: string,
    signal: AbortSignal,
    progress: ExecutionProgress,
    workers: readonly Worker[],
  ): AsyncIterable<Row> {
    const exchangeId = randomUUID();
    const controller = new AbortController();
    const abortFromParent = () => controller.abort();
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', abortFromParent, { once: true });
    const buildSide = chooseJoinBuildSide(source, plan.joinDistributionType ?? 'AUTOMATIC');
    const probeSide: 'left' | 'right' = buildSide === 'left' ? 'right' : 'left';
    const buildSource = buildSide === 'left' ? source.left : source.right;
    const probeSource = probeSide === 'left' ? source.left : source.right;
    const targets: ExchangeTarget[] = workers.map((worker) => ({
      workerId: worker.id,
      endpoint: worker.exchangeEndpoint!,
    }));
    const leftKeys = [...relationKeys(source.left)];
    const rightKeys = [...relationKeys(source.right)];
    const sinkForSide = (side: 'left' | 'right'): ExchangeSink => ({
      exchangeId,
      side,
      outputKeys: side === 'left' ? leftKeys : rightKeys,
      hashKeys: distribution === 'hash' ? hashKeys.map((pair) => {
        const expression = side === 'left' ? pair.left : pair.right;
        return expression.kind === 'column' ? expression.parts[0]! : '';
      }) : [],
      targets,
      distribution: distribution === 'hash'
        ? 'hash'
        : side === buildSide ? 'broadcast' : 'roundRobin',
    });
    const buildSink = sinkForSide(buildSide);
    const probeSink = sinkForSide(probeSide);
    const buildSourceQueryId = `${queryId}.${buildSide}`;
    const probeSourceQueryId = `${queryId}.${probeSide}`;
    const finishSide = async (side: 'left' | 'right'): Promise<void> => {
      await Promise.all(workers.map((worker) => worker.finishExchange!(exchangeId, side)));
    };
    const hashKeyNames = hashKeys.map((pair) => ({
      leftKey: pair.left.kind === 'column' ? pair.left.parts[0]! : '',
      rightKey: pair.right.kind === 'column' ? pair.right.parts[0]! : '',
    }));
    let probePromise: Promise<void> | undefined;
    let joinedIterator: AsyncIterator<Row> | undefined;
    try {
      await Promise.all(workers.map((worker) => worker.openExchange!(exchangeId, buildSide)));
      await this.sendScanToExchange(buildSource, plan, buildSourceQueryId, buildSink, controller.signal, progress, workers);
      await finishSide(buildSide);
      if (controller.signal.aborted) return;
      const joinType: PartitionedJoinTask['joinType'] = source.joinType;
      const tasks: PartitionedJoinTask[] = workers.map((_worker, partition) => ({
        taskId: `${queryId}.join.${partition}`,
        exchangeId,
        buildSide,
        joinType,
        leftRows: [],
        rightRows: [],
        leftKeys,
        rightKeys,
        hashKeys: hashKeyNames,
        ...(source.condition === undefined ? {} : { condition: source.condition }),
        ...(progress.evaluationContext === undefined ? {} : { evaluationContext: progress.evaluationContext }),
      }));
      joinedIterator = this.streamPartitionedJoin(source, tasks, controller.signal, progress, workers, leftKeys, rightKeys)[Symbol.asyncIterator]();
      let nextJoin = joinedIterator.next();
      probePromise = (async () => {
        await this.sendScanToExchange(probeSource, plan, probeSourceQueryId, probeSink, controller.signal, progress, workers);
        if (!controller.signal.aborted) await finishSide(probeSide);
      })();
      let probeComplete = false;
      while (true) {
        let result: IteratorResult<Row>;
        if (probeComplete) {
          result = await nextJoin;
        } else {
          const next = await Promise.race([
            nextJoin.then((row) => ({ kind: 'join' as const, row })),
            probePromise.then(() => ({ kind: 'probe' as const })),
          ]);
          if (next.kind === 'probe') {
            probeComplete = true;
            continue;
          }
          result = next.row;
        }
        if (result.done) break;
        yield result.value;
        nextJoin = joinedIterator.next();
      }
      await probePromise;
    } finally {
      controller.abort();
      signal.removeEventListener('abort', abortFromParent);
      await Promise.all([
        probePromise?.catch(() => undefined),
        joinedIterator?.return?.().then(() => undefined).catch(() => undefined),
      ]);
      await Promise.allSettled(workers.map((worker) => worker.clearExchange!(exchangeId)));
    }
  }

  private async sendScanToExchange(
    source: ScanSource,
    queryPlan: SelectPlan,
    queryId: string,
    exchangeSink: ExchangeSink,
    signal: AbortSignal,
    progress: ExecutionProgress,
    workers: readonly Worker[],
  ): Promise<void> {
    const scanPlan = relationScanPlan(source, queryPlan);
    for await (const _values of this.scheduler.execute(
      scanPlan,
      queryId,
      signal,
      progress,
      workers,
      exchangeSink,
    )) {
      continue;
    }
  }

  private async executePartitionedJoin(
    source: JoinSource,
    hashKeys: readonly JoinKeyPair[],
    leftRows: readonly Row[],
    rightRows: readonly Row[],
    queryId: string,
    signal: AbortSignal,
    progress: ExecutionProgress,
    workers: readonly Worker[],
  ): Promise<readonly Row[]> {
    if (source.joinType === 'CROSS') throw new Error('CROSS JOIN cannot use a hash partitioned join');
    const joinType: PartitionedJoinTask['joinType'] = source.joinType;
    const partitionCount = workers.length;
    if (partitionCount === 0) throw new Error('Partitioned joins require at least one capable worker');
    const leftKeys = [...relationKeys(source.left)];
    const rightKeys = [...relationKeys(source.right)];
    const partitionRows = (rows: readonly Row[], expressions: readonly Expression[]): (readonly Row[])[] => {
      // A single worker already owns every row and builds its own hash index.
      if (partitionCount === 1) { return [rows]; }
      const partitions: Row[][] = Array.from({ length: partitionCount }, () => []);
      rows.forEach((row, index) => {
        const key = hashJoinKey(expressions.map((expression) => evaluate(expression, row, progress.evaluationContext)));
        const partition = key === undefined ? index % partitionCount : joinPartitionForKey(key, partitionCount);
        partitions[partition]!.push(row);
      });
      return partitions;
    };
    const leftPartitions = partitionRows(leftRows, hashKeys.map((pair) => pair.left));
    const rightPartitions = partitionRows(rightRows, hashKeys.map((pair) => pair.right));

    const tasks: PartitionedJoinTask[] = Array.from({ length: partitionCount }, (_, partition) => ({
      taskId: `${queryId}.join.${partition}`,
      joinType,
      leftRows: leftPartitions[partition]!,
      rightRows: rightPartitions[partition]!,
      leftKeys,
      rightKeys,
      hashKeys: hashKeys.map((pair) => ({
        leftKey: pair.left.kind === 'column' ? pair.left.parts[0]! : '',
        rightKey: pair.right.kind === 'column' ? pair.right.parts[0]! : '',
      })),
      ...(source.condition === undefined ? {} : { condition: source.condition }),
      ...(progress.evaluationContext === undefined ? {} : { evaluationContext: progress.evaluationContext }),
    }));
    return this.collectPartitionedJoin(source, tasks, signal, progress, workers, leftKeys, rightKeys);
  }

  private async collectPartitionedJoin(
    source: JoinSource,
    tasks: readonly PartitionedJoinTask[],
    signal: AbortSignal,
    progress: ExecutionProgress,
    workers: readonly Worker[],
    leftKeys: readonly string[],
    rightKeys: readonly string[],
  ): Promise<readonly Row[]> {
    const output: Row[] = [];
    for await (const row of this.streamPartitionedJoin(source, tasks, signal, progress, workers, leftKeys, rightKeys)) {
      output.push(row);
    }
    return output;
  }

  private async *streamPartitionedJoin(
    source: JoinSource,
    tasks: readonly PartitionedJoinTask[],
    signal: AbortSignal,
    progress: ExecutionProgress,
    workers: readonly Worker[],
    leftKeys: readonly string[],
    rightKeys: readonly string[],
  ): AsyncIterable<Row> {
    const keys = [...leftKeys, ...rightKeys];
    const expectedWidth = keys.length;
    for await (const values of this.scheduler.executePartitionedJoin(tasks, signal, progress, workers)) {
      if (values.length !== expectedWidth) {
        throw new Error(`Partitioned join worker returned ${values.length} values; expected ${expectedWidth}`);
      }
      const row: Record<string, TrinoValue> = {};
      for (let index = 0; index < keys.length; index++) {
        row[keys[index]!] = values[index] ?? null;
      }
      yield withUsingColumns(row, source);
    }
  }

  private async readTableFunction(
    source: TableFunctionSource,
    plan: SelectPlan,
    queryId: string,
    signal: AbortSignal,
    progress: ExecutionProgress,
    correlationRows: readonly Row[],
  ): Promise<readonly Row[]> {
    const subqueryKeys = new Set(source.arguments.flatMap((argument) => argument.kind === 'scalar'
      ? [...expressionSubqueryKeys(argument.expression)]
      : []));
    let inputRow: Row = correlationRows[0] ?? {};
    if (subqueryKeys.size > 0) {
      inputRow = await this.resolveSubqueriesForRow(
        plan,
        inputRow,
        `${queryId}.tableFunction${source.relationIndex}`,
        signal,
        progress,
        correlationRows.slice(1),
        subqueryKeys,
      );
    }

    const arguments_: Record<string, TableFunctionArgumentValue> = {};
    for (const argument of source.arguments) {
      if (argument.kind === 'scalar') {
        arguments_[argument.name] = {
          kind: 'scalar',
          type: argument.type,
          value: evaluate(argument.expression, inputRow, progress.evaluationContext),
        };
      } else if (argument.kind === 'descriptor') {
        arguments_[argument.name] = { kind: 'descriptor', fields: argument.fields };
      } else {
        const rows = await this.readRelation(
          argument.source,
          plan,
          `${queryId}.tableArgument.${normalizeName(argument.name)}`,
          signal,
          progress,
          correlationRows,
        );
        const inputRows = rows.map((row) => Object.fromEntries(argument.columns.map((column, index) => [
          column.name,
          row[argument.keys[index]!] ?? null,
        ])));
        arguments_[argument.name] = {
          kind: 'table',
          columns: argument.columns,
          rows: inputRows,
          ...(argument.partitionBy === undefined ? {} : {
            partitionBy: argument.partitionBy.map(tableFunctionColumnName),
          }),
          ...(argument.orderBy === undefined ? {} : {
            orderBy: argument.orderBy.map((item) => ({
              column: tableFunctionColumnName(item.expression),
              direction: item.direction,
              nulls: item.nulls,
            })),
          }),
          ...(argument.emptyBehavior === undefined ? {} : { emptyBehavior: argument.emptyBehavior }),
        };
      }
    }

    const output: Row[] = [];
    for await (const result of source.function.execute(arguments_, source.analysis, source.connectorSession, signal)) {
      if (signal.aborted) break;
      const row: Record<string, TrinoValue> = {};
      source.analysis.columns.forEach((column, index) => {
        const valueName = Object.keys(result).find((name) => normalizeName(name) === normalizeName(column.name));
        row[source.keys[index]!] = valueName === undefined ? null : result[valueName] ?? null;
      });
      output.push(row);
    }
    return output;
  }

  private async readSubqueryRelation(
    source: SubquerySource,
    queryId: string,
    signal: AbortSignal,
    progress: ExecutionProgress,
    correlationRows: readonly Row[],
  ): Promise<readonly Row[]> {
    const rows: Row[] = [];
    for await (const values of this.executePlan(source.plan, queryId, signal, progress, correlationRows)) {
      const row: Record<string, TrinoValue> = {};
      source.keys.forEach((key, index) => { row[key] = values[index] ?? null; });
      rows.push(row);
    }
    return rows;
  }

  private async *rowsWithSubqueryResults(
    plan: SelectPlan,
    rows: AsyncIterable<Row>,
    queryId: string,
    signal: AbortSignal,
    progress: ExecutionProgress,
    correlationRows: readonly Row[],
  ): AsyncIterable<Row> {
    let rowIndex = 0;
    for await (const row of rows) {
      if (signal.aborted) return;
      yield await this.resolveSubqueriesForRow(
        plan,
        row,
        `${queryId}.row${rowIndex++}`,
        signal,
        progress,
        correlationRows,
      );
    }
  }

  private async resolveSubqueriesForRow(
    plan: Pick<SelectPlan, 'expressionSubqueries'> | Pick<Extract<QueryPlan, { readonly kind: 'values' }>, 'expressionSubqueries'>,
    row: Row,
    queryId: string,
    signal: AbortSignal,
    progress: ExecutionProgress,
    correlationRows: readonly Row[],
    onlyKeys?: ReadonlySet<string>,
    includeCurrentRowScope = true,
  ): Promise<Row> {
    if (signal.aborted) return row;
    const results = new Map(getSubqueryResults(row));
    for (const [index, subquery] of plan.expressionSubqueries.entries()) {
      if (onlyKeys !== undefined && !onlyKeys.has(subquery.queryKey)) continue;
      if (results.has(subquery.queryKey)) continue;
      const rows: (readonly TrinoValue[])[] = [];
      const rowContext = includeCurrentRowScope ? [row, ...correlationRows] : correlationRows;
      for await (const values of this.executePlan(
        subquery.plan,
        `${queryId}.expression${index}`,
        signal,
        progress,
        rowContext,
      )) {
        rows.push(values);
        if (subquery.mode === 'exists' && rows.length > 0) break;
        if (subquery.mode === 'scalar' && rows.length > 1) break;
      }
      if (subquery.mode === 'scalar' && rows.length > 1) {
        throw new TrinoSqlError('SUBQUERY_MULTIPLE_ROWS', 'Scalar subquery returned more than one row');
      }
      results.set(subquery.queryKey, rows);
    }
    attachSubqueryResults(row, results);
    return row;
  }

  private finishRows(
    plan: SelectPlan,
    workerRows: AsyncIterable<readonly TrinoValue[]>,
    signal: AbortSignal,
    evaluationContext?: QueryEvaluationContext,
  ): AsyncIterable<readonly TrinoValue[]> {
    const plain = plan.sortItems.length === 0 && !plan.distinct && plan.offset === undefined
      && plan.fetch === undefined && plan.limit === undefined;
    const projectedRows = normalizeProjectionRows(
      plan,
      plan.aggregate ? aggregateRows(plan, workerRows, signal, evaluationContext) : workerRows,
      signal,
      plain,
    );
    return plain ? projectedRows : postProcessRows(plan, projectedRows, signal);
  }
}

function instantiateCorrelatedPlan(plan: SelectPlan, correlationRows: readonly Row[]): SelectPlan {
  return {
    ...plan,
    source: rewriteRelationCorrelations(plan.source, correlationRows),
    projections: plan.projections.map((projection) => ({
      ...projection,
      expression: rewriteExpressionCorrelations(projection.expression, correlationRows),
    })),
    workerProjections: plan.workerProjections.map((projection) => ({
      ...projection,
      expression: rewriteExpressionCorrelations(projection.expression, correlationRows),
    })),
    aggregateSpecs: plan.aggregateSpecs.map((spec) => {
      const expression = rewriteExpressionCorrelations(spec.expression, correlationRows);
      if (expression.kind !== 'call') throw new Error('Aggregate expression changed during correlation binding');
      return { ...spec, expression };
    }),
    groupBy: plan.groupBy.map((expression) => rewriteExpressionCorrelations(expression, correlationRows)),
    ...(plan.groupingSets === undefined ? {} : {
      groupingSets: plan.groupingSets.map((set) => set.map((expression) => rewriteExpressionCorrelations(expression, correlationRows))),
    }),
    windowExpressions: plan.windowExpressions.map((expression) =>
      rewriteExpressionCorrelations(expression, correlationRows) as typeof expression),
    sortItems: plan.sortItems.map((item) => ({
      ...item,
      expression: rewriteExpressionCorrelations(item.expression, correlationRows),
    })),
    ...(plan.filter === undefined ? {} : { filter: rewriteExpressionCorrelations(plan.filter, correlationRows) }),
    ...(plan.having === undefined ? {} : { having: rewriteExpressionCorrelations(plan.having, correlationRows) }),
    outerReferences: [],
  };
}

function instantiateCorrelatedValuesPlan(
  plan: Extract<QueryPlan, { readonly kind: 'values' }>,
  correlationRows: readonly Row[],
): Extract<QueryPlan, { readonly kind: 'values' }> {
  return {
    ...plan,
    rows: plan.rows.map((row) => row.map((expression) => rewriteExpressionCorrelations(expression, correlationRows))),
    outerReferences: [],
  };
}

function rewriteRelationCorrelations(source: PlanSource, rows: readonly Row[]): PlanSource {
  if (source.kind === 'sample') return { ...source, input: rewriteRelationCorrelations(source.input, rows) as RelationSource };
  if (source.kind === 'unnest') {
    return {
      ...source,
      expressions: source.expressions.map((expression) => rewriteExpressionCorrelations(expression, rows)),
    };
  }
  if (source.kind === 'jsonTable') {
    return {
      ...source,
      specification: rewriteJsonTableExpressions(source.specification, (expression) =>
        rewriteExpressionCorrelations(expression, rows)),
    };
  }
  if (source.kind === 'matchRecognize') {
    return {
      ...source,
      input: rewriteRelationCorrelations(source.input, rows),
      partitionBy: source.partitionBy.map((expression) => rewriteExpressionCorrelations(expression, rows)),
      orderBy: source.orderBy.map((item) => ({ ...item, expression: rewriteExpressionCorrelations(item.expression, rows) })),
      measures: source.measures.map((measure) => ({ ...measure, expression: rewriteExpressionCorrelations(measure.expression, rows) })),
      definitions: source.definitions.map((definition) => ({ ...definition, condition: rewriteExpressionCorrelations(definition.condition, rows) })),
    };
  }
  if (source.kind === 'tableFunction') {
    return {
      ...source,
      arguments: source.arguments.map((argument): PlannedTableFunctionArgument => argument.kind === 'scalar'
        ? { ...argument, expression: rewriteExpressionCorrelations(argument.expression, rows) }
        : argument.kind !== 'table'
          ? argument
          : {
            ...argument,
            source: rewriteRelationCorrelations(argument.source, rows),
            ...(argument.partitionBy === undefined ? {} : {
              partitionBy: argument.partitionBy.map((expression) => rewriteExpressionCorrelations(expression, rows)),
            }),
            ...(argument.orderBy === undefined ? {} : {
              orderBy: argument.orderBy.map((item) => ({
                ...item,
                expression: rewriteExpressionCorrelations(item.expression, rows),
              })),
            }),
          }),
    };
  }
  if (source.kind !== 'join') return source;
  return {
    ...source,
    left: rewriteRelationCorrelations(source.left, rows) as RelationSource,
    right: rewriteRelationCorrelations(source.right, rows) as RelationSource,
    ...(source.condition === undefined ? {} : { condition: rewriteExpressionCorrelations(source.condition, rows) }),
  };
}

function rewriteJsonTableExpressions(
  specification: JsonTableReference,
  rewrite: (expression: Expression) => Expression,
): JsonTableReference {
  const rewriteColumns = (columns: readonly JsonTableColumn[]): readonly JsonTableColumn[] => columns.map((column) => {
    if (column.kind === 'nested') return { ...column, columns: rewriteColumns(column.columns) };
    if (column.kind === 'ordinality') return column;
    return {
      ...column,
      ...(column.onEmpty?.action === 'DEFAULT'
        ? { onEmpty: { ...column.onEmpty, expression: rewrite(column.onEmpty.expression) } }
        : {}),
      ...(column.onError?.action === 'DEFAULT'
        ? { onError: { ...column.onError, expression: rewrite(column.onError.expression) } }
        : {}),
    };
  });
  return {
    ...specification,
    input: rewrite(specification.input),
    passing: specification.passing.map((argument) => ({ ...argument, expression: rewrite(argument.expression) })),
    columns: rewriteColumns(specification.columns),
  };
}

function jsonTableSubqueryKeys(source: JsonTableSource): Set<string> {
  const keys = new Set<string>();
  const visit = (expression: Expression): void => {
    for (const key of expressionSubqueryKeys(expression)) keys.add(key);
  };
  const visitColumns = (columns: readonly JsonTableColumn[]): void => {
    for (const column of columns) {
      if (column.kind === 'nested') visitColumns(column.columns);
      else if (column.kind === 'value') {
        if (column.onEmpty?.action === 'DEFAULT') visit(column.onEmpty.expression);
        if (column.onError?.action === 'DEFAULT') visit(column.onError.expression);
      }
    }
  };
  visit(source.specification.input);
  source.specification.passing.forEach((argument) => visit(argument.expression));
  visitColumns(source.specification.columns);
  return keys;
}

function rewriteExpressionCorrelations(expression: Expression, rows: readonly Row[]): Expression {
  if (expression.kind === 'column' && expression.outerDepth !== undefined) {
    const row = rows[expression.outerDepth];
    const key = expression.parts.at(-1);
    if (row === undefined || key === undefined || !Object.hasOwn(row, key)) {
      throw new Error(`Correlated column ${expression.parts.join('.')} cannot be resolved`);
    }
    return { kind: 'literal', value: row[key] ?? null };
  }
  switch (expression.kind) {
    case 'binary':
    case 'isDistinctFrom':
      return {
        ...expression,
        left: rewriteExpressionCorrelations(expression.left, rows),
        right: rewriteExpressionCorrelations(expression.right, rows),
      };
    case 'between':
      return {
        ...expression,
        value: rewriteExpressionCorrelations(expression.value, rows),
        lower: rewriteExpressionCorrelations(expression.lower, rows),
        upper: rewriteExpressionCorrelations(expression.upper, rows),
      };
    case 'in':
      return {
        ...expression,
        value: rewriteExpressionCorrelations(expression.value, rows),
        values: expression.values.map((value) => rewriteExpressionCorrelations(value, rows)),
      };
    case 'inSubquery':
      return { ...expression, value: rewriteExpressionCorrelations(expression.value, rows) };
    case 'quantifiedComparison':
      return {
        ...expression,
        value: rewriteExpressionCorrelations(expression.value, rows),
        ...(expression.source.kind === 'values' ? {
          source: {
            kind: 'values' as const,
            values: expression.source.values.map((value) => rewriteExpressionCorrelations(value, rows)),
          },
        } : {}),
      };
    case 'like':
      return {
        ...expression,
        value: rewriteExpressionCorrelations(expression.value, rows),
        pattern: rewriteExpressionCorrelations(expression.pattern, rows),
        ...(expression.escape === undefined ? {} : { escape: rewriteExpressionCorrelations(expression.escape, rows) }),
      };
    case 'case':
      return {
        ...expression,
        ...(expression.operand === undefined ? {} : { operand: rewriteExpressionCorrelations(expression.operand, rows) }),
        branches: expression.branches.map((branch) => ({
          condition: rewriteExpressionCorrelations(branch.condition, rows),
          result: rewriteExpressionCorrelations(branch.result, rows),
        })),
        ...(expression.elseExpression === undefined ? {} : { elseExpression: rewriteExpressionCorrelations(expression.elseExpression, rows) }),
      };
    case 'unary':
    case 'isNull':
      return { ...expression, expression: rewriteExpressionCorrelations(expression.expression, rows) };
    case 'call':
      return {
        ...mapAggregateCallChildren(expression, (argument) => rewriteExpressionCorrelations(argument, rows)),
        ...(expression.over?.kind !== 'specification' ? {} : {
          over: {
            kind: 'specification',
            specification: rewriteWindowSpecificationExpressions(
              expression.over.specification,
              (child) => rewriteExpressionCorrelations(child, rows),
            ),
          },
        }),
      };
    default:
      return expression;
  }
}

function expressionSubqueryKeys(expression: Expression): Set<string> {
  const keys = new Set<string>();
  const visit = (current: Expression): void => {
    switch (current.kind) {
      case 'inSubquery':
        keys.add(queryKey(current.query));
        visit(current.value);
        return;
      case 'quantifiedComparison':
        if (current.source.kind === 'query') keys.add(queryKey(current.source.query));
        visit(current.value);
        if (current.source.kind === 'values') current.source.values.forEach(visit);
        return;
      case 'existsSubquery':
      case 'scalarSubquery':
        keys.add(queryKey(current.query));
        return;
      case 'binary':
      case 'isDistinctFrom':
        visit(current.left);
        visit(current.right);
        return;
      case 'between':
        visit(current.value);
        visit(current.lower);
        visit(current.upper);
        return;
      case 'in':
        visit(current.value);
        for (const value of current.values) visit(value);
        return;
      case 'like':
        visit(current.value);
        visit(current.pattern);
        if (current.escape !== undefined) visit(current.escape);
        return;
      case 'case':
        if (current.operand !== undefined) visit(current.operand);
        for (const branch of current.branches) {
          visit(branch.condition);
          visit(branch.result);
        }
        if (current.elseExpression !== undefined) visit(current.elseExpression);
        return;
      case 'unary':
      case 'isNull':
        visit(current.expression);
        return;
      case 'call':
        for (const argument of aggregateCallChildren(current)) visit(argument);
        return;
      default:
        return;
    }
  };
  visit(expression);
  return keys;
}

function rewriteRelationExpressions(
  source: RelationSource,
  results: ReadonlyMap<string, readonly (readonly TrinoValue[])[]>,
): RelationSource {
  if (source.kind === 'sample') return { ...source, input: rewriteRelationExpressions(source.input, results) };
  if (source.kind === 'unnest') {
    return {
      ...source,
      expressions: source.expressions.map((expression) => rewriteExpressionSubqueries(expression, results)),
    };
  }
  if (source.kind === 'jsonTable') {
    return {
      ...source,
      specification: rewriteJsonTableExpressions(source.specification, (expression) =>
        rewriteExpressionSubqueries(expression, results)),
    };
  }
  if (source.kind === 'matchRecognize') {
    return {
      ...source,
      input: rewriteRelationExpressions(source.input as RelationSource, results) as PlanSource,
      partitionBy: source.partitionBy.map((expression) => rewriteExpressionSubqueries(expression, results)),
      orderBy: source.orderBy.map((item) => ({ ...item, expression: rewriteExpressionSubqueries(item.expression, results) })),
      measures: source.measures.map((measure) => ({ ...measure, expression: rewriteExpressionSubqueries(measure.expression, results) })),
      definitions: source.definitions.map((definition) => ({ ...definition, condition: rewriteExpressionSubqueries(definition.condition, results) })),
    };
  }
  if (source.kind === 'tableFunction') {
    return {
      ...source,
      arguments: source.arguments.map((argument): PlannedTableFunctionArgument => argument.kind === 'scalar'
        ? { ...argument, expression: rewriteExpressionSubqueries(argument.expression, results) }
        : argument.kind !== 'table'
          ? argument
          : {
            ...argument,
            source: rewriteRelationExpressions(argument.source as RelationSource, results) as PlanSource,
            ...(argument.partitionBy === undefined ? {} : {
              partitionBy: argument.partitionBy.map((expression) => rewriteExpressionSubqueries(expression, results)),
            }),
            ...(argument.orderBy === undefined ? {} : {
              orderBy: argument.orderBy.map((item) => ({
                ...item,
                expression: rewriteExpressionSubqueries(item.expression, results),
              })),
            }),
          }),
    };
  }
  if (source.kind !== 'join') return source;
  return {
    ...source,
    left: rewriteRelationExpressions(source.left, results),
    right: rewriteRelationExpressions(source.right, results),
    ...(source.condition === undefined ? {} : {
      condition: rewriteExpressionSubqueries(source.condition, results),
    }),
  };
}

function rewriteExpressionSubqueries(
  expression: Expression,
  results: ReadonlyMap<string, readonly (readonly TrinoValue[])[]>,
): Expression {
  if (expression.kind === 'quantifiedComparison') {
    const value = rewriteExpressionSubqueries(expression.value, results);
    if (expression.source.kind === 'values') {
      return {
        ...expression,
        value,
        source: { kind: 'values', values: expression.source.values.map((candidate) => rewriteExpressionSubqueries(candidate, results)) },
      };
    }
    const rows = results.get(queryKey(expression.source.query));
    return rows === undefined
      ? { ...expression, value }
      : {
          ...expression,
          value,
          source: { kind: 'values', values: rows.map((row) => ({ kind: 'literal', value: row[0] ?? null })) },
        };
  }
  if (expression.kind === 'inSubquery') {
    const rows = results.get(queryKey(expression.query));
    if (rows === undefined) return { ...expression, value: rewriteExpressionSubqueries(expression.value, results) };
    if (rows.length === 0) return { kind: 'literal', value: expression.negated };
    return {
      kind: 'in',
      value: rewriteExpressionSubqueries(expression.value, results),
      values: rows.map((row) => ({ kind: 'literal', value: row[0] ?? null })),
      negated: expression.negated,
      ...(expression.resolvedComparisonType === undefined ? {} : { resolvedComparisonType: expression.resolvedComparisonType }),
    };
  }
  if (expression.kind === 'existsSubquery') {
    const rows = results.get(queryKey(expression.query));
    if (rows === undefined) return expression;
    return { kind: 'literal', value: rows.length > 0 };
  }
  if (expression.kind === 'scalarSubquery') {
    const rows = results.get(queryKey(expression.query));
    if (rows === undefined) return expression;
    return { kind: 'literal', value: rows[0]?.[0] ?? null };
  }
  switch (expression.kind) {
    case 'binary':
    case 'isDistinctFrom':
      return {
        ...expression,
        left: rewriteExpressionSubqueries(expression.left, results),
        right: rewriteExpressionSubqueries(expression.right, results),
      };
    case 'between':
      return {
        ...expression,
        value: rewriteExpressionSubqueries(expression.value, results),
        lower: rewriteExpressionSubqueries(expression.lower, results),
        upper: rewriteExpressionSubqueries(expression.upper, results),
      };
    case 'in':
      return {
        ...expression,
        value: rewriteExpressionSubqueries(expression.value, results),
        values: expression.values.map((value) => rewriteExpressionSubqueries(value, results)),
      };
    case 'like':
      return {
        ...expression,
        value: rewriteExpressionSubqueries(expression.value, results),
        pattern: rewriteExpressionSubqueries(expression.pattern, results),
        ...(expression.escape === undefined ? {} : {
          escape: rewriteExpressionSubqueries(expression.escape, results),
        }),
      };
    case 'case':
      return {
        ...expression,
        ...(expression.operand === undefined ? {} : {
          operand: rewriteExpressionSubqueries(expression.operand, results),
        }),
        branches: expression.branches.map((branch) => ({
          condition: rewriteExpressionSubqueries(branch.condition, results),
          result: rewriteExpressionSubqueries(branch.result, results),
        })),
        ...(expression.elseExpression === undefined ? {} : {
          elseExpression: rewriteExpressionSubqueries(expression.elseExpression, results),
        }),
      };
    case 'unary':
    case 'isNull':
      return { ...expression, expression: rewriteExpressionSubqueries(expression.expression, results) };
    case 'call':
      return {
        ...mapAggregateCallChildren(expression, (argument) => rewriteExpressionSubqueries(argument, results)),
        ...(expression.over?.kind !== 'specification' ? {} : {
          over: {
            kind: 'specification',
            specification: rewriteWindowSpecificationExpressions(
              expression.over.specification,
              (child) => rewriteExpressionSubqueries(child, results),
            ),
          },
        }),
      };
    default:
      return expression;
  }
}

function rewriteWindowSpecificationExpressions(
  specification: WindowSpecification,
  rewrite: (expression: Expression) => Expression,
): WindowSpecification {
  return {
    ...specification,
    partitionBy: specification.partitionBy.map(rewrite),
    orderBy: specification.orderBy.map((item) => ({ ...item, expression: rewrite(item.expression) })),
    ...(specification.frame === undefined ? {} : {
      frame: {
        ...specification.frame,
        start: rewriteWindowFrameBound(specification.frame.start, rewrite),
        end: rewriteWindowFrameBound(specification.frame.end, rewrite),
      },
    }),
  };
}

function rewriteWindowFrameBound(
  bound: WindowFrameBound,
  rewrite: (expression: Expression) => Expression,
): WindowFrameBound {
  return bound.kind === 'PRECEDING' || bound.kind === 'FOLLOWING'
    ? { ...bound, offset: rewrite(bound.offset) }
    : bound;
}

async function* setOperationRows(
  plan: Extract<QueryPlan, { readonly kind: 'setOperation' }>,
  leftRows: AsyncIterable<readonly TrinoValue[]>,
  rightRows: AsyncIterable<readonly TrinoValue[]>,
  signal: AbortSignal,
): AsyncIterable<readonly TrinoValue[]> {
  if (plan.operator === 'UNION') {
    const seen = plan.all ? undefined : new Set<string>();
    for (const [side, indexes] of [[leftRows, plan.leftIndexes], [rightRows, plan.rightIndexes]] as const) {
      for await (const rawRow of side) {
        if (signal.aborted) return;
        const row = coerceSetRow(rawRow, plan.outputColumns, indexes);
        if (seen !== undefined) {
          const key = setRowKey(row);
          if (seen.has(key)) continue;
          seen.add(key);
        }
        yield row;
      }
    }
    return;
  }

  const rightCounts = new Map<string, number>();
  for await (const rawRow of rightRows) {
    if (signal.aborted) return;
    const key = setRowKey(coerceSetRow(rawRow, plan.outputColumns, plan.rightIndexes));
    rightCounts.set(key, (rightCounts.get(key) ?? 0) + 1);
  }

  const emitted = plan.all ? undefined : new Set<string>();
  for await (const rawRow of leftRows) {
    if (signal.aborted) return;
    const row = coerceSetRow(rawRow, plan.outputColumns, plan.leftIndexes);
    const key = setRowKey(row);
    const rightCount = rightCounts.get(key) ?? 0;
    if (plan.operator === 'INTERSECT') {
      if (rightCount === 0 || (emitted !== undefined && emitted.has(key))) continue;
      if (plan.all) rightCounts.set(key, rightCount - 1);
      else emitted!.add(key);
      yield row;
      continue;
    }
    if (plan.all) {
      if (rightCount > 0) {
        rightCounts.set(key, rightCount - 1);
        continue;
      }
    } else {
      if (rightCount > 0 || emitted!.has(key)) continue;
      emitted!.add(key);
    }
    yield row;
  }
}

function coerceSetRow(
  row: readonly TrinoValue[],
  columns: readonly QueryColumn[],
  indexes?: readonly number[],
): readonly TrinoValue[] {
  return columns.map((column, index) => coerceSetValue(row[indexes?.[index] ?? index] ?? null, column.type));
}

function coerceSetValue(value: TrinoValue, type: QueryColumn['type'], context = 'Set operation'): TrinoValue {
  if (value === null || type === 'unknown') return value;
  if (typeof value === 'bigint' && isIntegerType(type)) { return checkedInteger(value, type); }
  if (typeof value === 'string' && type === 'varchar') { return value; }
  if (isCharacterType(type) || parseComplexType(type) !== undefined) {
    try {
      return coerceNestedValue(value, type);
    } catch (error) {
      throw new Error(context + ' cannot coerce value to ' + type + ': ' + (error instanceof Error ? error.message : String(error)));
    }
  }
  if (isIntervalType(type)) {
    if (typeof value === 'string' || isIntervalValue(value)) return castInterval(value, type);
    throw new Error(`${context} cannot coerce ${String(value)} to ${type}`);
  }
  if (isTemporalType(type)) {
    if (typeof value === 'string' || isTemporalValue(value)) return temporalValue(value, type);
    throw new Error(`${context} cannot coerce ${String(value)} to ${type}`);
  }
  if (type === 'number') {
    if (isNumberValue(value)) return value;
    if (isDecimalValue(value)) return numberFromString(decimalToString(value));
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
      return numberFromString(String(value));
    }
    throw new Error(`${context} cannot coerce ${String(value)} to ${type}`);
  }
  const decimal = decimalTypeParameters(type);
  if (decimal !== undefined) {
    if (isDecimalValue(value)) return decimalRescale(value, decimal.precision, decimal.scale, 'exact');
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
      return decimalFromString(String(value), decimal.precision, decimal.scale, true);
    }
    throw new Error(`${context} cannot coerce ${String(value)} to ${type}`);
  }
  if (isIntegerType(type)) {
    if (isDecimalValue(value)) {
      const result = value.unscaled / (10n ** BigInt(value.scale));
      return checkedInteger(result, type);
    }
    if (typeof value === 'number' && Number.isSafeInteger(value)) return checkedInteger(BigInt(value), type);
    throw new Error(`${context} cannot coerce ${String(value)} to ${type}`);
  }
  if (type === 'real' || type === 'double') {
    let numeric: number;
    if (isDecimalValue(value)) numeric = Number(decimalToString(value));
    else if (isNumberValue(value)) numeric = numberToDouble(value);
    else if (typeof value === 'number' || typeof value === 'bigint') numeric = Number(value);
    else throw new Error(`${context} cannot coerce ${String(value)} to ${type}`);
    return type === 'real' ? Math.fround(numeric) : numeric;
  }
  if (type === 'boolean' && typeof value !== 'boolean') throw new Error(`${context} cannot coerce ${String(value)} to boolean`);
  if (type === 'uuid') {
    if (typeof value !== 'string') throw new Error(`${context} cannot coerce ${String(value)} to uuid`);
    return normalizeUuid(value);
  }
  if (type === 'varbinary') {
    if (!(value instanceof Uint8Array)) throw new Error(`${context} cannot coerce ${String(value)} to varbinary`);
    return new Uint8Array(value);
  }
  return value;
}

function setRowKey(row: readonly TrinoValue[]): string {
  return JSON.stringify(row.map(trinoValueKey));
}

function resolveStatementTarget(
  parts: readonly string[],
  catalogs: CatalogManager,
  session: SessionContext,
): { readonly catalog: string; readonly schema: string; readonly table: string; readonly connector: Connector } {
  let catalog: string;
  let schema: string;
  let table: string;
  if (parts.length === 1) {
    catalog = session.catalog ?? catalogs.listCatalogs()[0] ?? 'memory';
    schema = session.schema ?? 'default';
    table = parts[0] ?? '';
  } else if (parts.length === 2) {
    catalog = session.catalog ?? catalogs.listCatalogs()[0] ?? 'memory';
    schema = parts[0] ?? '';
    table = parts[1] ?? '';
  } else if (parts.length === 3) {
    [catalog, schema, table] = [parts[0] ?? '', parts[1] ?? '', parts[2] ?? ''];
  } else {
    throw new Error('A table name must have one, two, or three parts');
  }
  return { catalog, schema, table, connector: catalogs.getForSchema(catalog, schema, session.transactionId) };
}

async function selectTableWriteTarget(
  connector: Connector,
  table: TableHandle,
  branch: string,
  session: ConnectorSession,
): Promise<{ readonly table: TableHandle; readonly snapshotId?: bigint | null }> {
  if (connector.getTableForVersion === undefined || connector.getTableVersionId === undefined) {
    if (branch !== 'main') throw new Error('Connector does not support branch writes for this statement');
    return { table };
  }
  const selectedTable = await connector.getTableForVersion.call(connector, table, branch, session, { useCurrentSchema: true });
  const snapshotId = connector.getTableVersionId.call(connector, selectedTable);
  if (snapshotId === undefined) {
    if (branch !== 'main') throw new Error(`Connector cannot resolve branch ${branch} to a snapshot`);
    return { table: selectedTable };
  }
  return { table: selectedTable, snapshotId };
}

function resolvePrivilegeObject(
  specification: PrivilegeObjectSpecification,
  catalogs: CatalogManager,
  session: SessionContext,
): { readonly catalog: string; readonly connector: Connector; readonly object: PrivilegeObject } {
  if (specification.kind === 'schema') {
    const target = resolveSchemaTarget(specification.name, catalogs, session);
    return { ...target, object: { kind: 'SCHEMA', schema: target.schema } };
  }
  const target = resolveStatementTarget(specification.name, catalogs, session);
  return {
    ...target,
    object: { kind: 'TABLE', schema: target.schema, table: target.table },
  };
}

function privilegeGrantMatchesFilter(grant: StoredPrivilegeGrant, object: PrivilegeObject | undefined): boolean {
  if (object === undefined) return true;
  if (normalizeName(grant.object.schema) !== normalizeName(object.schema)) return false;
  if (object.kind === 'SCHEMA') return grant.object.kind === 'SCHEMA';
  return grant.object.kind === 'SCHEMA'
    || (grant.object.kind === 'TABLE' && normalizeName(grant.object.table) === normalizeName(object.table));
}

function resolveRenameTableTarget(
  parts: readonly string[],
  current: ReturnType<typeof resolveStatementTarget>,
): { readonly schema: string; readonly table: string } {
  let catalog: string;
  let schema: string;
  let table: string;
  if (parts.length === 1) {
    catalog = current.catalog;
    schema = current.schema;
    table = parts[0] ?? '';
  } else if (parts.length === 2) {
    catalog = current.catalog;
    schema = parts[0] ?? '';
    table = parts[1] ?? '';
  } else if (parts.length === 3) {
    [catalog, schema, table] = [parts[0] ?? '', parts[1] ?? '', parts[2] ?? ''];
  } else {
    throw new Error('A table name must have one, two, or three parts');
  }
  if (normalizeName(catalog) !== normalizeName(current.catalog)) {
    throw new Error('A table cannot be renamed to another catalog');
  }
  return { schema, table };
}

function resolveCatalogTarget(
  requested: string | undefined,
  catalogs: CatalogManager,
  session: SessionContext,
): { readonly catalog: string; readonly connector: Connector } {
  const catalog = requested ?? session.catalog ?? catalogs.listCatalogs()[0];
  if (catalog === undefined) throw new Error('No catalog is available in this session');
  return { catalog, connector: catalogs.get(catalog, session.transactionId) };
}

function resolveSchemaTarget(
  parts: readonly string[],
  catalogs: CatalogManager,
  session: SessionContext,
): { readonly catalog: string; readonly schema: string; readonly connector: Connector } {
  if (parts.length === 1) {
    const target = resolveCatalogTarget(undefined, catalogs, session);
    return { ...target, schema: parts[0] ?? '' };
  }
  if (parts.length === 2) {
    const target = resolveCatalogTarget(parts[0], catalogs, session);
    return { ...target, schema: parts[1] ?? '' };
  }
  throw new Error('A schema name must have one or two parts');
}

function resolveShowSchemaTarget(
  parts: readonly string[] | undefined,
  catalogs: CatalogManager,
  session: SessionContext,
): { readonly catalog: string; readonly schema: string; readonly connector: Connector } {
  const target = parts === undefined
    ? { ...resolveCatalogTarget(undefined, catalogs, session), schema: session.schema ?? 'default' }
    : resolveSchemaTarget(parts, catalogs, session);
  return { ...target, connector: catalogs.getForSchema(target.catalog, target.schema, session.transactionId) };
}

function ensureWritableSchema(catalog: string, schema: string): void {
  if (normalizeName(schema) === INFORMATION_SCHEMA_SCHEMA) {
    throw new Error(`Schema ${catalog}.${schema} is managed by the engine`);
  }
}

async function checkCanManageTableAccess(
  connector: Connector,
  action: 'ALTER' | 'DROP',
  object: Extract<PrivilegeObject, { readonly kind: 'TABLE' }>,
  session: ConnectorSession,
): Promise<void> {
  if (connector.checkCanManageTable !== undefined) {
    await connector.checkCanManageTable(action, object, session);
    return;
  }
  await connector.checkCanAccess?.(object, action === 'DROP' ? 'DELETE' : 'UPDATE', session);
}

async function checkCanManageFunctionAccess(
  connector: Connector,
  action: 'CREATE' | 'DROP',
  schema: string,
  functionName: string,
  session: ConnectorSession,
): Promise<void> {
  if (connector.checkCanManageFunction !== undefined) {
    await connector.checkCanManageFunction(action, schema, functionName, session);
    return;
  }
  await connector.checkCanAccess?.({ kind: 'SCHEMA', schema }, 'UPDATE', session);
}

function ensureSecurityOperationOutsideTransaction(session: SessionContext, operation: string): void {
  if (session.transactionId !== undefined) {
    throw new Error(`${operation} cannot be executed within a transaction`);
  }
}

function ensureSessionAuthorizationSupported(session: SessionContext, operation: string): void {
  if (!session.clientCapabilities?.some((capability) => normalizeName(capability) === 'session_authorization')) {
    throw new Error(`${operation} not supported by this client`);
  }
}

function resolveRolePrincipal(
  principal: RolePrincipalSpecification,
  session: SessionContext,
  catalog: string | undefined,
): SecurityPrincipal {
  if (principal.kind === 'currentUser') return { kind: 'USER', name: session.user };
  if (principal.kind === 'currentRole') {
    const role = currentRoleForScope(session, catalog);
    if (role === undefined || role === 'NONE' || role === 'ALL') {
      throw new Error('CURRENT_ROLE does not identify a single enabled role');
    }
    return { kind: 'ROLE', name: role };
  }
  return { kind: principal.kind === 'user' ? 'USER' : 'ROLE', name: principal.name };
}

function currentRoleForScope(session: SessionContext, catalog: string | undefined): string | undefined {
  const scope = normalizeName(catalog ?? 'system');
  const selected = session.selectedRoles?.[scope];
  if (selected === undefined) return undefined;
  const match = /^ROLE\{(.*)\}$/i.exec(selected);
  return normalizeName(match?.[1] ?? selected);
}

async function rolesGrantedToUser(operations: RoleOperations, user: string): Promise<ReadonlySet<string>> {
  const grants = await operations.listRoleGrants();
  const roles = new Set<string>();
  const pending: SecurityPrincipal[] = [{ kind: 'USER', name: user }];
  const visited = new Set<string>();
  while (pending.length > 0) {
    const principal = pending.pop()!;
    const key = `${principal.kind}:${normalizeName(principal.name)}`;
    if (visited.has(key)) continue;
    visited.add(key);
    for (const grant of grants) {
      if (grant.grantee.kind !== principal.kind
        || normalizeName(grant.grantee.name) !== normalizeName(principal.name)) continue;
      const role = normalizeName(grant.role);
      if (roles.has(role)) continue;
      roles.add(role);
      pending.push({ kind: 'ROLE', name: role });
    }
  }
  return roles;
}

function sameSecurityPrincipal(left: SecurityPrincipal, right: SecurityPrincipal): boolean {
  return left.kind === right.kind && normalizeName(left.name) === normalizeName(right.name);
}

async function enabledPrivilegePrincipals(
  catalogs: CatalogManager,
  catalog: string,
  session: SessionContext,
): Promise<readonly SecurityPrincipal[]> {
  const principals: SecurityPrincipal[] = [
    { kind: 'USER', name: session.user },
    { kind: 'ROLE', name: 'public' },
  ];
  const selected = session.selectedRoles?.[normalizeName(catalog)];
  if (selected === undefined) return principals;
  const selectedRole = /^ROLE\{(.*)\}$/i.exec(selected)?.[1] ?? selected;
  if (normalizeName(selectedRole) === 'none') return principals;
  const operations = catalogs.getRoleOperations(catalog);
  if (operations === undefined) return principals;
  const availableRoles = await rolesGrantedToUser(operations, session.user);
  const roots = normalizeName(selectedRole) === 'all'
    ? [...availableRoles]
    : availableRoles.has(normalizeName(selectedRole)) ? [normalizeName(selectedRole)] : [];
  const grants = await operations.listRoleGrants();
  const pending = [...roots];
  const enabled = new Set<string>();
  while (pending.length > 0) {
    const role = normalizeName(pending.pop()!);
    if (enabled.has(role)) continue;
    enabled.add(role);
    for (const grant of grants) {
      if (grant.grantee.kind === 'ROLE' && normalizeName(grant.grantee.name) === role) pending.push(grant.role);
    }
  }
  for (const role of enabled) principals.push({ kind: 'ROLE', name: role });
  return principals;
}


function formatQualifiedIdentifier(parts: readonly string[]): string {
  return parts.map(formatSqlIdentifier).join('.');
}


function matchesLikePattern(value: string, pattern: string | undefined, escape: string | undefined): boolean {
  if (pattern === undefined) return true;
  const expression: Expression = {
    kind: 'like',
    value: { kind: 'literal', value },
    pattern: { kind: 'literal', value: pattern },
    ...(escape === undefined ? {} : { escape: { kind: 'literal', value: escape } }),
    negated: false,
  };
  return evaluate(expression, {}) === true;
}

function catalogPropertiesForStatement(
  statement: CreateCatalogStatement,
  evaluationContext: QueryEvaluationContext,
): Readonly<Record<string, string>> {
  const properties = Object.create(null) as Record<string, string>;
  for (const property of statement.properties) {
    const key = normalizeName(property.name);
    if (Object.keys(properties).some((name) => normalizeName(name) === key)) {
      throw new SqlParseError(`Catalog property ${property.name} is specified more than once`, 0);
    }
    let value: TrinoValue;
    try {
      value = evaluate(property.value, {}, evaluationContext);
    } catch (error) {
      throw new SqlParseError(error instanceof Error ? error.message : String(error), 0);
    }
    const text = isCharValue(value) ? trimCharPadding(value.value) : value;
    if (typeof text !== 'string') {
      throw new SqlParseError(`Catalog property ${property.name} must be a VARCHAR value`, 0);
    }
    properties[property.name] = text;
  }
  return properties;
}

function createQueryEvaluationContext(session: SessionContext, queryStartTime: number): QueryEvaluationContext {
  const configuredTimeZone = Object.entries(session.properties)
    .find(([name]) => normalizeName(name) === normalizeName('time_zone'))?.[1];
  return {
    queryStartTime,
    spatialPartitionCount: spatialPartitionCount(session.properties),
    timeZone: configuredTimeZone ?? session.timeZone ?? 'UTC',
    ...(session.language === undefined ? {} : { language: session.language }),
    user: session.user,
    ...(session.groups === undefined ? {} : { groups: [...new Set(session.groups)] }),
    currentRole: currentRoleForScope(session, session.catalog) ?? 'NONE',
    ...(session.catalog === undefined ? {} : { catalog: session.catalog }),
    ...(session.schema === undefined ? {} : { schema: session.schema }),
    ...(session.path === undefined ? {} : { path: session.path }),
  };
}

function withoutQuerySessionProperties(statement: QueryStatement): QueryStatement {
  if (statement.sessionProperties === undefined) return statement;
  const { sessionProperties: _sessionProperties, ...query } = statement;
  return query;
}

interface SessionPropertyDisplay {
  readonly name: string;
  readonly value: string;
  readonly defaultValue: string | null;
  readonly type: string;
  readonly description: string | null;
}

function showSessionProperties(session: SessionContext): SessionPropertyDisplay[] {
  const configured = Object.entries(session.properties);
  const currentValue = (name: string): string | undefined => configured
    .find(([property]) => normalizeName(property) === normalizeName(name))?.[1];
  const properties: SessionPropertyDisplay[] = [
    {
      name: 'join_distribution_type',
      value: currentValue('join_distribution_type') ?? 'AUTOMATIC',
      defaultValue: 'AUTOMATIC',
      type: 'varchar',
      description: 'Join distribution strategy for direct table scan joins.',
    },
    {
      name: 'join_reordering_strategy',
      value: currentValue('join_reordering_strategy') ?? 'AUTOMATIC',
      defaultValue: 'AUTOMATIC',
      type: 'varchar',
      description: 'Strategy for reordering eligible inner join inputs.',
    },
    {
      name: 'join_max_broadcast_table_size',
      value: currentValue('join_max_broadcast_table_size') ?? '100MB',
      defaultValue: '100MB',
      type: 'varchar',
      description: 'Maximum estimated build-side size for automatic broadcast joins.',
    },
    {
      name: 'max_hash_partition_count',
      value: currentValue('max_hash_partition_count') ?? '100',
      defaultValue: '100',
      type: 'integer',
      description: 'Maximum number of partitions for distributed joins and aggregations',
    },
    {
      name: 'max_reordered_joins',
      value: currentValue('max_reordered_joins') ?? '8',
      defaultValue: '8',
      type: 'bigint',
      description: 'Maximum number of joins considered for join reordering.',
    },
    {
      name: 'max_grouping_sets',
      value: currentValue('max_grouping_sets') ?? '2048',
      defaultValue: '2048',
      type: 'bigint',
      description: 'Maximum number of grouping sets allowed in a query.',
    },
    {
      name: 'max_recursion_depth',
      value: currentValue('max_recursion_depth') ?? '10',
      defaultValue: '10',
      type: 'bigint',
      description: 'Maximum recursion depth of a recursive WITH query.',
    },
    {
      name: 'time_zone',
      value: currentValue('time_zone') ?? session.timeZone ?? 'UTC',
      defaultValue: session.timeZone ?? 'UTC',
      type: 'varchar',
      description: 'Default time zone for the session.',
    },
  ];
  const known = new Set(properties.map(({ name }) => normalizeName(name)));
  for (const [name, value] of configured) {
    if (known.has(normalizeName(name))) continue;
    properties.push({ name, value, defaultValue: null, type: 'varchar', description: null });
  }
  return properties;
}

function timeZoneFromValue(value: TrinoValue): string {
  if (isIntervalValue(value)) {
    let milliseconds: bigint;
    try {
      milliseconds = intervalToMilliseconds(value);
    } catch {
      throw new SqlParseError('SET TIME ZONE requires a VARCHAR or day-time INTERVAL', 0);
    }
    if (value.value % 1_000_000_000n !== 0n || milliseconds % 60_000n !== 0n) {
      throw new SqlParseError('Time zone interval offsets must use whole minutes', 0);
    }
    const minutes = milliseconds / 60_000n;
    if (minutes < -840n || minutes > 840n) {
      throw new SqlParseError('Time zone interval offsets must be between -14:00 and +14:00', 0);
    }
    const absoluteMinutes = Math.abs(Number(minutes));
    const sign = minutes < 0n ? '-' : '+';
    return `${sign}${String(Math.floor(absoluteMinutes / 60)).padStart(2, '0')}:${String(absoluteMinutes % 60).padStart(2, '0')}`;
  }
  const timeZone = isCharValue(value) ? trimCharPadding(value.value) : value;
  if (typeof timeZone !== 'string') {
    throw new SqlParseError('SET TIME ZONE requires a VARCHAR or day-time INTERVAL', 0);
  }
  const offset = /^([+-])(\d{2}):(\d{2})$/.exec(timeZone);
  if (offset !== null) {
    const hours = Number(offset[2]);
    const minutes = Number(offset[3]);
    if (hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) {
      throw new SqlParseError(`Invalid time zone offset '${timeZone}'`, 0);
    }
    return timeZone;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
  } catch {
    throw new SqlParseError(`Invalid time zone '${timeZone}'`, 0);
  }
  return timeZone;
}

function resolveInsertColumns(tableColumns: readonly Column[], requested: readonly string[] | undefined): readonly Column[] {
  if (requested === undefined) return tableColumns;
  const seen = new Set<string>();
  return requested.map((name) => {
    const key = normalizeName(name);
    if (seen.has(key)) throw new Error(`Column ${name} is specified more than once`);
    seen.add(key);
    const column = tableColumns.find((candidate) => normalizeName(candidate.name) === key);
    if (column === undefined) throw new Error(`Column ${name} does not exist in the target table`);
    return column;
  });
}

function resolveUpdateAssignments(
  tableColumns: readonly Column[],
  requested: UpdateStatement['assignments'],
): ReadonlyMap<string, Expression> {
  const assignments = new Map<string, Expression>();
  for (const assignment of requested) {
    const key = normalizeName(assignment.column);
    if (assignments.has(key)) throw new Error(`Column ${assignment.column} is specified more than once`);
    if (!tableColumns.some((column) => normalizeName(column.name) === key)) {
      throw new Error(`Column ${assignment.column} does not exist in the target table`);
    }
    assignments.set(key, assignment.expression);
  }
  return assignments;
}

async function* mutationRows(
  rows: AsyncIterable<readonly TrinoValue[]>,
  columns: readonly Column[],
  deleteMatchedRows: boolean,
  affectedRows: { value: number },
  signal: AbortSignal,
): AsyncIterable<Row> {
  for await (const values of rows) {
    if (signal.aborted) throw new Error('Query was canceled');
    if (values.length !== columns.length + 1) {
      throw new Error(`Mutation query returned ${values.length} values for ${columns.length} table columns`);
    }
    const matches = values[0] === true;
    if (matches) {
      affectedRows.value++;
      if (deleteMatchedRows) continue;
    }
    const row: Record<string, TrinoValue> = Object.create(null);
    columns.forEach((column, index) => {
      row[column.name] = values[index + 1] ?? null;
    });
    yield row;
  }
}

async function* mergeRows(
  rows: AsyncIterable<readonly TrinoValue[]>,
  columns: readonly Column[],
  clauses: readonly MergeWhenClause[],
  layout: MergeProjectionLayout,
  affectedRows: { value: number },
  signal: AbortSignal,
): AsyncIterable<Row> {
  const targets = new Map<string, { row: Row; deleted: boolean; matchedSourcesByClause: Map<number, string> }>();
  const inserts: Row[] = [];
  const expectedWidth = Math.max(
    layout.targetIdIndex,
    layout.sourceIdIndex,
    layout.actionCodeIndex,
    ...layout.targetValueIndexes,
    ...layout.insertValueIndexes,
  ) + 1;

  for await (const values of rows) {
    if (signal.aborted) throw new Error('Query was canceled');
    if (values.length !== expectedWidth) {
      throw new Error(`MERGE query returned ${values.length} values; expected ${expectedWidth}`);
    }
    const targetId = values[layout.targetIdIndex] ?? null;
    const sourceId = values[layout.sourceIdIndex] ?? null;
    if (targetId === null && sourceId === null) throw new Error('MERGE join returned a row with no target or source');
    const actionCode = mergeActionCode(values[layout.actionCodeIndex] ?? null);

    if (targetId !== null) {
      const targetKey = trinoValueKey(targetId);
      let target = targets.get(targetKey);
      if (target === undefined) {
        target = {
          row: mergeProjectedRow(values, columns, layout.targetValueIndexes),
          deleted: false,
          matchedSourcesByClause: new Map(),
        };
        targets.set(targetKey, target);
      }
      if (sourceId !== null && actionCode !== 0) {
        const clauseIndex = actionCode - 1;
        const clause = clauses[clauseIndex];
        if (clause === undefined || clause.match !== 'MATCHED') {
          throw new Error('MERGE returned an invalid action for a matched row');
        }
        const sourceKey = trinoValueKey(sourceId);
        const matchedSource = target.matchedSourcesByClause.get(clauseIndex);
        if (matchedSource !== undefined && matchedSource !== sourceKey) {
          throw new Error('A target row in MERGE matched more than one source row for the same WHEN clause');
        }
        if (matchedSource === sourceKey) throw new Error('MERGE join returned a duplicate target/source match');
        target.matchedSourcesByClause.set(clauseIndex, sourceKey);
      }

      if (actionCode === 0) continue;
      const clause = clauses[actionCode - 1];
      if (clause === undefined || clause.match !== 'MATCHED') {
        throw new Error('MERGE returned an invalid action for a matched row');
      }
      if (clause.action.kind === 'delete') {
        target.deleted = true;
        affectedRows.value++;
      } else if (clause.action.kind === 'update') {
        target.row = mergeProjectedRow(values, columns, layout.targetValueIndexes);
        affectedRows.value++;
      } else {
        throw new Error('MERGE returned an INSERT action for a matched row');
      }
      continue;
    }

    if (actionCode === 0) continue;
    const clause = clauses[actionCode - 1];
    if (clause === undefined || clause.match !== 'NOT MATCHED' || clause.action.kind !== 'insert') {
      throw new Error('MERGE returned an invalid action for an unmatched row');
    }
    inserts.push(mergeProjectedRow(values, columns, layout.insertValueIndexes));
    affectedRows.value++;
  }

  if (signal.aborted) throw new Error('Query was canceled');
  for (const target of targets.values()) {
    if (!target.deleted) yield target.row;
  }
  yield* inserts;
}

function mergeProjectedRow(
  values: readonly TrinoValue[],
  columns: readonly Column[],
  indexes: readonly number[],
): Row {
  if (indexes.length !== columns.length) throw new Error('MERGE row projection does not match target columns');
  const row: Record<string, TrinoValue> = Object.create(null);
  columns.forEach((column, index) => {
    row[column.name] = values[indexes[index]!] ?? null;
  });
  return row;
}

function mergeActionCode(value: TrinoValue): number {
  if (typeof value === 'bigint' && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value);
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  throw new Error('MERGE produced an invalid action code');
}

function andMergeConditions(expressions: readonly Expression[]): Expression {
  return expressions.reduce<Expression>((left, right) => ({
    kind: 'binary',
    operator: 'AND',
    left,
    right,
  }), { kind: 'literal', value: true });
}

function uniqueMergeName(base: string, existingNames: readonly string[]): string {
  const existing = new Set(existingNames.map(normalizeName));
  let candidate = base;
  let suffix = 0;
  while (existing.has(normalizeName(candidate))) candidate = `${base}_${++suffix}`;
  return candidate;
}

function containsWindowCall(expression: Expression): boolean {
  switch (expression.kind) {
    case 'call':
      return expression.over !== undefined || aggregateCallChildren(expression).some(containsWindowCall);
    case 'binary':
    case 'isDistinctFrom':
      return containsWindowCall(expression.left) || containsWindowCall(expression.right);
    case 'between':
      return containsWindowCall(expression.value)
        || containsWindowCall(expression.lower)
        || containsWindowCall(expression.upper);
    case 'in':
      return containsWindowCall(expression.value) || expression.values.some(containsWindowCall);
    case 'inSubquery':
    case 'unary':
    case 'isNull':
      return containsWindowCall(expression.kind === 'inSubquery' ? expression.value : expression.expression);
    case 'quantifiedComparison':
      return containsWindowCall(expression.value)
        || (expression.source.kind === 'values' && expression.source.values.some(containsWindowCall));
    case 'like':
      return containsWindowCall(expression.value)
        || containsWindowCall(expression.pattern)
        || (expression.escape !== undefined && containsWindowCall(expression.escape));
    case 'case':
      return (expression.operand !== undefined && containsWindowCall(expression.operand))
        || expression.branches.some((branch) => containsWindowCall(branch.condition) || containsWindowCall(branch.result))
        || (expression.elseExpression !== undefined && containsWindowCall(expression.elseExpression));
    default:
      return false;
  }
}

async function* queryRowsAsRecords(
  rows: AsyncIterable<readonly TrinoValue[]>,
  columns: readonly Column[],
): AsyncIterable<Row> {
  for await (const values of rows) {
    if (values.length !== columns.length) {
      throw new Error(`Query source has ${values.length} values but target has ${columns.length} columns`);
    }
    const record: Record<string, TrinoValue> = Object.create(null);
    columns.forEach((column, index) => {
      record[column.name] = values[index] ?? null;
    });
    yield record;
  }
}

async function* emptyRowRecords(): AsyncIterable<Row> {}

function buildExplainNode(plan: QueryPlan): ExplainNode {
  if (plan.kind === 'recursiveInput') {
    return explainNode(`RecursiveReference[${plan.recursionId}]`, formatExplainColumns(plan.outputColumns));
  }
  if (plan.kind === 'recursive') {
    return explainNode(`RecursiveUnion[${plan.all ? 'ALL' : 'DISTINCT'}]`, [
      `max recursion depth: ${plan.maxRecursionDepth}`,
    ], [buildExplainNode(plan.seed), buildExplainNode(plan.step)]);
  }
  if (plan.kind === 'setOperation') {
    return explainNode(`${plan.operator}${plan.all ? ' ALL' : ''}`, formatExplainColumns(plan.outputColumns), [
      buildExplainNode(plan.left),
      buildExplainNode(plan.right),
    ]);
  }
  if (plan.kind === 'postProcess') {
    let input = buildExplainNode(plan.input);
    if (plan.sortItems.length > 0) input = explainNode(sortNodeName(plan), plan.sortItems.map((item) => `column ${item.rowIndex + 1} ${item.direction} NULLS ${item.nulls}`), [input]);
    if (plan.offset !== undefined) input = explainNode(`Offset[${plan.offset}]`, [], [input]);
    if (plan.limit !== undefined) input = explainNode(`Limit[${plan.limit}]`, [], [input]);
    if (plan.fetch !== undefined) input = explainNode(`Fetch[${plan.fetch.count}${plan.fetch.withTies ? ' WITH TIES' : ''}]`, [], [input]);
    return explainNode('Output', formatExplainColumns(plan.outputColumns), [input]);
  }
  if (plan.kind === 'values') {
    const children = plan.expressionSubqueries.map((subquery) => explainNode(
      `ExpressionSubquery[${subquery.mode}]`,
      [subquery.correlated ? 'correlated' : 'uncorrelated'],
      [buildExplainNode(subquery.plan)],
    ));
    return explainNode(`Values[${plan.rows.length} rows]`, formatExplainColumns(plan.outputColumns), children);
  }

  let input = explainRelationNode(plan.source, plan.inputColumns, plan);
  if (plan.filter !== undefined) input = explainNode('Filter', [formatExplainExpression(plan.filter)], [input]);
  if (plan.aggregate) {
    const details = [
      ...(plan.groupBy.length === 0 ? [] : [`group by: ${plan.groupBy.map(formatExplainExpression).join(', ')}`]),
      ...(plan.groupingSets === undefined ? [] : [`grouping sets: ${plan.groupingSets.length}`]),
      `aggregates: ${plan.aggregateSpecs.length}`,
    ];
    input = explainNode('Aggregate', details, [input]);
  }
  if (plan.having !== undefined) input = explainNode('Having', [formatExplainExpression(plan.having)], [input]);
  if (plan.windowExpressions.length > 0) {
    input = explainNode('Window', plan.windowExpressions.map(formatExplainExpression), [input]);
  }
  if (plan.expressionSubqueries.length > 0) {
    input = explainNode('ExpressionSubqueries', [], [
      input,
      ...plan.expressionSubqueries.map((subquery) => explainNode(
        `${subquery.mode} subquery`,
        [subquery.correlated ? 'correlated' : 'uncorrelated'],
        [buildExplainNode(subquery.plan)],
      )),
    ]);
  }
  input = explainNode('Project', plan.projections.map((projection) =>
    `${projection.name} := ${formatExplainExpression(projection.expression)}`), [input]);
  if (plan.distinct) input = explainNode('Distinct', [], [input]);
  if (plan.sortItems.length > 0) {
    input = explainNode(sortNodeName(plan), plan.sortItems.map((item) =>
      `${formatExplainExpression(item.expression)} ${item.direction} NULLS ${item.nulls}`), [input]);
  }
  if (plan.offset !== undefined) input = explainNode(`Offset[${plan.offset}]`, [], [input]);
  if (plan.limit !== undefined) input = explainNode(`Limit[${plan.limit}]`, [], [input]);
  if (plan.fetch !== undefined) input = explainNode(`Fetch[${plan.fetch.count}${plan.fetch.withTies ? ' WITH TIES' : ''}]`, [], [input]);
  return explainNode('Output', formatExplainColumns(plan.outputColumns), [input]);
}

function explainRelationNode(
  source: PlanSource,
  inputColumns?: readonly Column[],
  joinSettings?: Pick<SelectPlan, 'joinDistributionType' | 'joinMaxBroadcastTableSizeBytes'>,
): ExplainNode {
  if (source.kind === 'single') return explainNode('SingleRow');
  if (source.kind === 'sample') {
    return explainNode(`Sample[${source.method}, ${source.ratio * 100}%]`, [], [
      explainRelationNode(source.input, inputColumns, joinSettings),
    ]);
  }
  if (source.kind === 'scan') {
    const columns = source.columns.filter((column) => !column.hidden).map((column) => `${column.name}:${column.type}`);
    return explainNode(`TableScan[${source.catalog}.${source.schema}.${source.table}]`, [
      `alias: ${source.alias}`,
      `columns: [${columns.join(', ')}]`,
      `${source.splits.length} splits`,
    ]);
  }
  if (source.kind === 'join') {
    const hashKeys = inputColumns === undefined ? [] : partitionedJoinKeys(source, inputColumns);
    const details = source.condition === undefined
      ? source.usingColumns?.map((column) => `USING ${column.key}`) ?? []
      : [`ON ${formatExplainExpression(source.condition)}`];
    const distribution = joinSettings === undefined
      ? undefined
      : joinExchangeDistribution(source, hashKeys, joinSettings);
    if (distribution === 'broadcast') {
      details.push('distribution: BROADCAST');
    } else if (hashKeys.length > 0) {
      details.push('distribution: PARTITIONED HASH');
    } else if (source.joinType === 'CROSS' && joinSettings?.joinDistributionType === 'PARTITIONED') {
      details.push('distribution: COORDINATOR NESTED LOOP');
    }
    if (hashKeys.length > 0) {
      details.push(`hash keys: ${hashKeys.map((pair) =>
        `${formatExplainExpression(pair.left)} = ${formatExplainExpression(pair.right)}`).join(', ')}`);
    }
    const joinNodeName = distribution === 'broadcast'
      ? `${source.joinType} Broadcast Join`
      : `${source.joinType}${hashKeys.length > 0 ? ' Partitioned Hash' : ''} Join`;
    return explainNode(joinNodeName, details, [
      explainRelationNode(source.left, inputColumns, joinSettings),
      explainRelationNode(source.right, inputColumns, joinSettings),
    ]);
  }
  if (source.kind === 'subquery') {
    return explainNode('Subquery', [`relation ${source.relationIndex}`, ...(source.lateral ? ['LATERAL'] : [])], [
      buildExplainNode(source.plan),
    ]);
  }
  if (source.kind === 'unnest') {
    return explainNode('Unnest', [
      `inputs: ${source.expressions.map(formatExplainExpression).join(', ')}`,
      `columns: [${source.keys.join(', ')}]`,
      ...(source.withOrdinality ? ['WITH ORDINALITY'] : []),
    ]);
  }
  if (source.kind === 'tableFunction') {
    return explainNode(`TableFunction[${source.catalog}.${source.schema}.${source.name}]`, [
      `columns: [${source.columns.map((column) => `${column.name}:${column.type}`).join(', ')}]`,
    ], source.arguments.flatMap((argument) => argument.kind === 'table'
      ? [explainRelationNode(argument.source, inputColumns, joinSettings)]
      : []));
  }
  if (source.kind === 'matchRecognize') {
    return explainNode('MatchRecognize', [
      `pattern: ${formatRowPattern(source.pattern)}`,
      `${source.rowsPerMatch} ROW${source.rowsPerMatch === 'ONE' ? '' : 'S'} PER MATCH`,
      `partition by: ${source.partitionBy.map(formatExplainExpression).join(', ')}`,
      `order by: ${source.orderBy.map((item) => formatExplainExpression(item.expression)).join(', ')}`,
    ], [explainRelationNode(source.input, inputColumns, joinSettings)]);
  }
  return explainNode('JSON_TABLE', [
    `path: ${source.specification.path}`,
    `columns: [${source.outputNames.join(', ')}]`,
  ]);
}

function buildExplainIoNode(plan: QueryPlan): ExplainNode {
  const io = collectExplainIo(plan);
  return explainNode('Table IO', [], [
    ...io.inputTables.map((table) => explainNode(
      `Input[${table.catalog}.${table.schema}.${table.table}]`,
      table.columns.map((column) => `${column.name}:${column.type}`),
    )),
    explainNode('Output', io.outputColumns.map((column) => `${column.name}:${column.type}`)),
  ]);
}

function collectExplainIo(plan: QueryPlan): {
  readonly inputTables: readonly {
    readonly catalog: string;
    readonly schema: string;
    readonly table: string;
    readonly columns: readonly { readonly name: string; readonly type: string }[];
  }[];
  readonly outputColumns: readonly { readonly name: string; readonly type: string }[];
} {
  const scans: Extract<RelationSource, { readonly kind: 'scan' }>[] = [];
  const visitPlan = (current: QueryPlan): void => {
    if (current.kind === 'recursiveInput') return;
    if (current.kind === 'recursive') {
      visitPlan(current.seed);
      visitPlan(current.step);
      return;
    }
    if (current.kind === 'setOperation') {
      visitPlan(current.left);
      visitPlan(current.right);
      return;
    }
    if (current.kind === 'postProcess') {
      visitPlan(current.input);
      return;
    }
    if (current.kind === 'values') {
      current.expressionSubqueries.forEach((subquery) => visitPlan(subquery.plan));
      return;
    }
    const visitSource = (source: PlanSource): void => {
      if (source.kind === 'scan') scans.push(source);
      else if (source.kind === 'matchRecognize' || source.kind === 'sample') visitSource(source.input);
      else if (source.kind === 'tableFunction') {
        source.arguments.forEach((argument) => {
          if (argument.kind === 'table') visitSource(argument.source);
        });
      }
      else if (source.kind === 'join') {
        visitSource(source.left);
        visitSource(source.right);
      } else if (source.kind === 'subquery') visitPlan(source.plan);
    };
    visitSource(current.source);
    current.expressionSubqueries.forEach((subquery) => visitPlan(subquery.plan));
  };
  visitPlan(plan);
  return {
    inputTables: scans.map((scan) => ({
      catalog: scan.catalog,
      schema: scan.schema,
      table: scan.table,
      columns: scan.columns.filter((column) => !column.hidden).map(({ name, type }) => ({ name, type })),
    })),
    outputColumns: plan.outputColumns.map(({ name, type }) => ({ name, type })),
  };
}

function explainNode(name: string, details: readonly string[] = [], children: readonly ExplainNode[] = []): ExplainNode {
  return { name, details, children };
}

function formatRowPattern(pattern: import('../sql/ast.js').RowPattern): string {
  switch (pattern.kind) {
    case 'empty': return '()';
    case 'variable': return pattern.name;
    case 'anchor': return pattern.anchor === 'START' ? '^' : '$';
    case 'concat': return pattern.patterns.map(formatRowPattern).join(' ');
    case 'alternation': return pattern.alternatives.map(formatRowPattern).join(' | ');
    case 'permute': return `PERMUTE(${pattern.patterns.map(formatRowPattern).join(', ')})`;
    case 'exclude': return `{- ${formatRowPattern(pattern.pattern)} -}`;
    case 'repeat': {
      const suffix = pattern.min === 0 && pattern.max === undefined ? '*'
        : pattern.min === 1 && pattern.max === undefined ? '+'
          : pattern.min === 0 && pattern.max === 1 ? '?'
            : pattern.max === pattern.min ? `{${pattern.min}}`
              : `{${pattern.min},${pattern.max ?? ''}}`;
      return `${formatRowPattern(pattern.pattern)}${suffix}${pattern.greedy ? '' : '?'}`;
    }
  }
}

function formatExplainColumns(columns: readonly QueryColumn[]): string[] {
  return [`layout: [${columns.map(({ name, type }) => `${name}:${type}`).join(', ')}]`];
}

function formatExplainExpression(expression: Expression): string {
  switch (expression.kind) {
    case 'literal':
      return formatExplainLiteral(expression.value);
    case 'column':
      return expression.parts.join('.');
    case 'star':
      return expression.qualifier === undefined ? '*' : `${expression.qualifier}.*`;
    case 'unary':
      return `${expression.operator} ${formatExplainExpression(expression.expression)}`;
    case 'isNull':
      return `${formatExplainExpression(expression.expression)} IS ${expression.negated ? 'NOT ' : ''}NULL`;
    case 'isDistinctFrom':
      return `${formatExplainExpression(expression.left)} IS ${expression.negated ? 'NOT ' : ''}DISTINCT FROM ${formatExplainExpression(expression.right)}`;
    case 'between':
      return `${formatExplainExpression(expression.value)} ${expression.negated ? 'NOT ' : ''}BETWEEN ${expression.symmetric ? 'SYMMETRIC ' : ''}${formatExplainExpression(expression.lower)} AND ${formatExplainExpression(expression.upper)}`;
    case 'in':
      return `${formatExplainExpression(expression.value)} ${expression.negated ? 'NOT ' : ''}IN (${expression.values.map(formatExplainExpression).join(', ')})`;
    case 'inSubquery':
      return `${formatExplainExpression(expression.value)} ${expression.negated ? 'NOT ' : ''}IN (subquery)`;
    case 'quantifiedComparison':
      return `${formatExplainExpression(expression.value)} ${expression.operator} ${expression.quantifier} (${expression.source.kind === 'query' ? 'subquery' : expression.source.values.map(formatExplainExpression).join(', ')})`;
    case 'like':
      return `${formatExplainExpression(expression.value)} ${expression.negated ? 'NOT ' : ''}LIKE ${formatExplainExpression(expression.pattern)}`;
    case 'existsSubquery':
      return 'EXISTS (subquery)';
    case 'scalarSubquery':
      return '(scalar subquery)';
    case 'case': {
      const operand = expression.operand === undefined ? '' : ` ${formatExplainExpression(expression.operand)}`;
      const branches = expression.branches.map((branch) =>
        ` WHEN ${formatExplainExpression(branch.condition)} THEN ${formatExplainExpression(branch.result)}`).join('');
      const otherwise = expression.elseExpression === undefined ? '' : ` ELSE ${formatExplainExpression(expression.elseExpression)}`;
      return `CASE${operand}${branches}${otherwise} END`;
    }
    case 'binary':
      return `(${formatExplainExpression(expression.left)} ${expression.operator} ${formatExplainExpression(expression.right)})`;
    case 'call': {
      if (expression.castType !== undefined) {
        const argument = expression.arguments[0];
        return `${expression.tryCast ? 'TRY_CAST' : 'CAST'}(${argument === undefined ? '' : formatExplainExpression(argument)} AS ${expression.castType})`;
      }
      if (expression.name.toLowerCase() === '__at_time_zone__') {
        return `${formatExplainExpression(expression.arguments[0]!)} AT TIME ZONE ${formatExplainExpression(expression.arguments[1]!)}`;
      }
      if (expression.name.toLowerCase() === '__at_local__') {
        return `${formatExplainExpression(expression.arguments[0]!)} AT LOCAL`;
      }
      if (expression.name.toLowerCase() === '__overlaps__') {
        return `${formatExplainExpression(expression.arguments[0]!)} OVERLAPS ${formatExplainExpression(expression.arguments[1]!)}`;
      }
      const args = expression.arguments.map(formatExplainExpression);
      if (expression.distinct) args.unshift('DISTINCT');
      const ordered = expression.aggregateOrderBy?.map((item) =>
        `${formatExplainExpression(item.expression)} ${item.direction}`).join(', ');
      const call = `${expression.name}(${[...args, ...(ordered === undefined ? [] : [`ORDER BY ${ordered}`])].join(', ')})`;
      const filtered = expression.aggregateFilter === undefined
        ? call
        : `${call} FILTER (WHERE ${formatExplainExpression(expression.aggregateFilter)})`;
      return expression.over === undefined ? filtered : `${filtered} OVER (...)`;
    }
  }
}

function formatExplainLiteral(value: SqlLiteral): string {
  if (value === null) return 'NULL';
  if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`;
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (value instanceof Uint8Array) return `X'${[...value].map((byte) => byte.toString(16).padStart(2, '0')).join('')}'`;
  if (isDecimalValue(value)) return decimalToString(value);
  if (isNumberValue(value)) return numberCanonicalString(value);
  if (isTemporalValue(value)) return `${value.type} '${formatTemporalValue(value)}'`;
  if (isIntervalValue(value)) return `${value.type} '${value.value}'`;
  return JSON.stringify(value, (_key, child: unknown) => typeof child === 'bigint' ? child.toString() : child) ?? String(value);
}

function renderExplainText(type: ExplainStatement['type'], node: ExplainNode): string {
  const title = type === 'IO' ? 'Table IO' : `${type[0]}${type.slice(1).toLowerCase()} plan`;
  const lines: string[] = [title];
  const append = (current: ExplainNode, depth: number): void => {
    const details = current.details.length === 0 ? '' : ` [${current.details.join('; ')}]`;
    lines.push(`${'  '.repeat(depth)}${current.name}${details}`);
    current.children.forEach((child) => append(child, depth + 1));
  };
  append(node, 0);
  return lines.join('\n');
}

function renderExplainGraphviz(node: ExplainNode): string {
  const lines = ['digraph QueryPlan {'];
  let nextId = 0;
  const visit = (current: ExplainNode, parentId?: number): void => {
    const id = nextId++;
    const label = [current.name, ...current.details].join('\n')
      .replaceAll('\\', '\\\\')
      .replaceAll('"', '\\"')
      .replaceAll('\n', '\\n');
    lines.push(`  node${id} [label="${label}"];`);
    if (parentId !== undefined) lines.push(`  node${parentId} -> node${id};`);
    current.children.forEach((child) => visit(child, id));
  };
  visit(node);
  lines.push('}');
  return lines.join('\n');
}

function emptyPreparedQuery(
  updateType: string,
  progress: ExecutionProgress = emptyProgress(),
  updateCount?: number,
): PreparedQuery {
  return {
    columns: [],
    rows: emptyRows(),
    progress,
    updateType,
    ...(updateCount === undefined ? {} : { updateCount }),
  };
}

const describeInputColumns: readonly QueryColumn[] = [
  { name: 'Position', type: 'bigint' },
  { name: 'Type', type: 'varchar' },
];

const describeOutputMetadataColumns: readonly QueryColumn[] = [
  { name: 'Column Name', type: 'varchar' },
  { name: 'Catalog', type: 'varchar' },
  { name: 'Schema', type: 'varchar' },
  { name: 'Table', type: 'varchar' },
  { name: 'Type', type: 'varchar' },
  { name: 'Type Size', type: 'bigint' },
  { name: 'Aliased', type: 'boolean' },
];

function parameterMarkerCount(sql: string): number {
  return tokenize(sql).filter((token) => token.kind === 'symbol' && token.value === '?').length;
}

function inferParameterTypes(plan: QueryPlan, count: number): readonly TrinoType[] {
  const candidates = Array.from({ length: count }, () => new Set<TrinoType>());
  const visitedPlans = new Set<QueryPlan>();

  const add = (index: number, type: TrinoType | undefined): void => {
    if (index >= 0 && index < candidates.length && type !== undefined && type !== 'unknown') {
      candidates[index]!.add(type);
    }
  };
  const typeOf = (expression: Expression, columns: readonly Column[]): TrinoType => {
    try {
      return expressionType(expression, columns);
    } catch {
      return 'unknown';
    }
  };
  const visitExpression = (
    expression: Expression,
    columns: readonly Column[],
    expected?: TrinoType,
  ): void => {
    if (expression.kind === 'literal') {
      if (expression.parameterIndex !== undefined) add(expression.parameterIndex, expected);
      return;
    }
    switch (expression.kind) {
      case 'column':
      case 'star':
      case 'existsSubquery':
      case 'scalarSubquery':
        return;
      case 'unary':
        visitExpression(expression.expression, columns, expression.operator === 'NOT' ? 'boolean' : expected);
        return;
      case 'isNull':
        visitExpression(expression.expression, columns);
        return;
      case 'isDistinctFrom':
      case 'binary': {
        const leftType = typeOf(expression.left, columns);
        const rightType = typeOf(expression.right, columns);
        if (expression.kind === 'isDistinctFrom'
          || ['=', '<>', '!=', '<', '>', '<=', '>=', 'AND', 'OR'].includes(expression.operator)) {
          visitExpression(expression.left, columns, rightType);
          visitExpression(expression.right, columns, leftType);
        } else if (expression.operator === '||') {
          visitExpression(expression.left, columns, 'varchar');
          visitExpression(expression.right, columns, 'varchar');
        } else {
          const common = leftType === 'unknown' ? rightType : rightType === 'unknown' ? leftType : undefined;
          visitExpression(expression.left, columns, expected ?? common);
          visitExpression(expression.right, columns, expected ?? common);
        }
        if (expression.kind === 'binary') {
          visitExpression(expression.left, columns);
          visitExpression(expression.right, columns);
        }
        return;
      }
      case 'between': {
        const valueType = typeOf(expression.value, columns);
        visitExpression(expression.value, columns);
        visitExpression(expression.lower, columns, valueType);
        visitExpression(expression.upper, columns, valueType);
        return;
      }
      case 'in': {
        const valueType = typeOf(expression.value, columns);
        visitExpression(expression.value, columns);
        expression.values.forEach((value) => visitExpression(value, columns, valueType));
        return;
      }
      case 'inSubquery':
        visitExpression(expression.value, columns);
        return;
      case 'quantifiedComparison':
        visitExpression(expression.value, columns);
        if (expression.source.kind === 'values') expression.source.values.forEach((value) => visitExpression(value, columns));
        return;
      case 'like':
        visitExpression(expression.value, columns, 'varchar');
        visitExpression(expression.pattern, columns, 'varchar');
        if (expression.escape !== undefined) visitExpression(expression.escape, columns, 'varchar');
        return;
      case 'case':
        if (expression.operand !== undefined) visitExpression(expression.operand, columns);
        for (const branch of expression.branches) {
          visitExpression(branch.condition, columns, expression.operand === undefined ? 'boolean' : typeOf(expression.operand, columns));
          visitExpression(branch.result, columns, expected);
        }
        if (expression.elseExpression !== undefined) visitExpression(expression.elseExpression, columns, expected);
        return;
      case 'call': {
        if (expression.castType !== undefined) {
          const argument = expression.arguments[0];
          if (argument !== undefined) visitExpression(argument, columns, expression.castType);
          return;
        }
        if (expression.name.toLowerCase() === '__at_time_zone__') {
          if (expression.arguments[0] !== undefined) visitExpression(expression.arguments[0], columns, 'timestamp(3) with time zone');
          if (expression.arguments[1] !== undefined) visitExpression(expression.arguments[1], columns, 'varchar');
          return;
        }
        expression.arguments.forEach((argument) => visitExpression(argument, columns));
        if (expression.aggregateFilter !== undefined) visitExpression(expression.aggregateFilter, columns, 'boolean');
        expression.aggregateOrderBy?.forEach((item) => visitExpression(item.expression, columns));
        return;
      }
    }
  };

  const sourceColumns = (source: PlanSource): Column[] => {
    if (source.kind === 'single') return [];
    if (source.kind === 'sample') return sourceColumns(source.input);
    if (source.kind === 'scan' || source.kind === 'tableFunction' || source.kind === 'matchRecognize') {
      const keyedColumns = source.keys.flatMap((key, index) => {
        const column = source.columns[index];
        return column === undefined ? [] : [{ ...column, name: key }];
      });
      return [
        ...keyedColumns,
        ...(source.kind === 'matchRecognize' ? sourceColumns(source.input) : []),
        ...(source.kind === 'tableFunction' ? source.arguments.flatMap((argument) => argument.kind === 'table'
          ? sourceColumns(argument.source)
          : []) : []),
      ];
    }
    if (source.kind === 'unnest' || source.kind === 'jsonTable') return [];
    if (source.kind === 'subquery') {
      return [
        ...source.keys.flatMap((key, index) => {
          const column = source.columns[index];
          return column === undefined ? [] : [{ ...column, name: key }];
        }),
        ...sourceColumnsFromPlan(source.plan),
      ];
    }
    return [...sourceColumns(source.left), ...sourceColumns(source.right)];
  };

  const sourceColumnsFromPlan = (sourcePlan: QueryPlan): Column[] => {
    if (sourcePlan.kind === 'select') return [...sourcePlan.inputColumns, ...sourceColumns(sourcePlan.source)];
    if (sourcePlan.kind === 'postProcess') return sourceColumnsFromPlan(sourcePlan.input);
    if (sourcePlan.kind === 'setOperation') return [...sourceColumnsFromPlan(sourcePlan.left), ...sourceColumnsFromPlan(sourcePlan.right)];
    if (sourcePlan.kind === 'recursive') return [...sourceColumnsFromPlan(sourcePlan.seed), ...sourceColumnsFromPlan(sourcePlan.step)];
    return [];
  };

  const visitSource = (source: PlanSource, columns: readonly Column[]): void => {
    if (source.kind === 'single' || source.kind === 'scan' || source.kind === 'jsonTable') return;
    if (source.kind === 'sample') {
      visitSource(source.input, columns);
      return;
    }
    if (source.kind === 'join') {
      if (source.condition !== undefined) visitExpression(source.condition, columns);
      visitSource(source.left, columns);
      visitSource(source.right, columns);
    } else if (source.kind === 'subquery') {
      visitPlan(source.plan);
    } else if (source.kind === 'unnest') {
      source.expressions.forEach((expression) => visitExpression(expression, columns));
    } else if (source.kind === 'tableFunction') {
      for (const argument of source.arguments) {
        if (argument.kind === 'scalar') visitExpression(argument.expression, columns);
        else if (argument.kind === 'table') {
          visitSource(argument.source, columns);
          argument.partitionBy?.forEach((expression) => visitExpression(expression, columns));
          argument.orderBy?.forEach((item) => visitExpression(item.expression, columns));
        }
      }
    } else {
      visitSource(source.input, columns);
      source.partitionBy.forEach((expression) => visitExpression(expression, columns));
      source.orderBy.forEach((item) => visitExpression(item.expression, columns));
      source.definitions.forEach((definition) => visitExpression(definition.condition, columns));
      source.output.forEach((output) => {
        if (output.kind === 'expression') visitExpression(output.expression, columns);
      });
    }
  };

  const visitPlan = (current: QueryPlan): void => {
    if (visitedPlans.has(current)) return;
    visitedPlans.add(current);
    if (current.kind === 'select') {
      const columns = [...current.inputColumns, ...sourceColumns(current.source)];
      current.projections.forEach((projection) => visitExpression(projection.expression, columns));
      current.groupBy.forEach((expression) => visitExpression(expression, columns));
      if (current.filter !== undefined) visitExpression(current.filter, columns);
      if (current.having !== undefined) visitExpression(current.having, columns);
      current.sortItems.forEach((item) => visitExpression(item.expression, columns));
      current.windowExpressions.forEach((expression) => visitExpression(expression, columns));
      visitSource(current.source, columns);
      current.expressionSubqueries.forEach((entry) => visitPlan(entry.plan));
    } else if (current.kind === 'values') {
      current.rows.flat().forEach((expression) => visitExpression(expression, []));
      current.expressionSubqueries.forEach((entry) => visitPlan(entry.plan));
    } else if (current.kind === 'postProcess') {
      visitPlan(current.input);
    } else if (current.kind === 'setOperation') {
      visitPlan(current.left);
      visitPlan(current.right);
    } else if (current.kind === 'recursive') {
      visitPlan(current.seed);
      visitPlan(current.step);
    }
  };

  visitPlan(plan);
  return candidates.map((types) => types.size === 1 ? [...types][0]! : 'unknown');
}

function describeOutputColumns(plan: QueryPlan, query: QueryStatement): readonly (readonly TrinoValue[])[] {
  const selected = selectPlanForOutput(plan);
  const select = firstSelectStatement(query);
  return plan.outputColumns.map((column, index) => {
    const projection = selected?.projections[index];
    const origin = selected === undefined || projection === undefined
      ? undefined
      : outputColumnOrigin(selected, projection.expression);
    const aliased = select !== undefined && select.items.length === plan.outputColumns.length
      ? select.items[index]?.alias !== undefined
      : false;
    return [
      column.name,
      origin?.catalog ?? '',
      origin?.schema ?? '',
      origin?.table ?? '',
      column.type,
      describeTypeSize(column.type),
      aliased,
    ];
  });
}

function selectPlanForOutput(plan: QueryPlan): SelectPlan | undefined {
  if (plan.kind === 'select') return plan;
  if (plan.kind === 'postProcess') return selectPlanForOutput(plan.input);
  if (plan.kind === 'setOperation') return selectPlanForOutput(plan.left);
  if (plan.kind === 'recursive') return selectPlanForOutput(plan.seed);
  return undefined;
}

function firstSelectStatement(query: QueryStatement): SelectStatement | undefined {
  let expression = query.query;
  while (expression.kind === 'nestedQuery') expression = expression.query.query;
  if (expression.kind === 'select') return expression;
  if (expression.kind === 'setOperation') {
    let left = expression.left;
    while (left.kind === 'nestedQuery') left = left.query.query;
    return left.kind === 'select' ? left : undefined;
  }
  return undefined;
}

function outputColumnOrigin(
  plan: SelectPlan,
  expression: Expression,
): { readonly catalog: string; readonly schema: string; readonly table: string } | undefined {
  if (expression.kind !== 'column') return undefined;
  const name = normalizeName(expression.parts.at(-1) ?? '');
  const scans: Extract<PlanSource, { readonly kind: 'scan' }>[] = [];
  const visit = (source: PlanSource): void => {
    if (source.kind === 'scan') scans.push(source);
    else if (source.kind === 'sample') visit(source.input);
    else if (source.kind === 'join') {
      visit(source.left);
      visit(source.right);
    } else if (source.kind === 'subquery') {
      const nested = selectPlanForOutput(source.plan);
      if (nested !== undefined && nested.source.kind === 'scan') scans.push(nested.source);
    }
  };
  visit(plan.source);
  for (const scan of scans) {
    const index = scan.keys.findIndex((key, columnIndex) => normalizeName(key) === name
      || normalizeName(scan.columns[columnIndex]?.name ?? '') === name);
    if (index >= 0) return { catalog: scan.catalog, schema: scan.schema, table: scan.table };
  }
  return undefined;
}

function describeTypeSize(type: TrinoType): number {
  if (type === 'tinyint' || type === 'boolean') return 1;
  if (type === 'smallint') return 2;
  if (type === 'integer' || type === 'real' || type === 'date') return 4;
  if (type === 'bigint' || type === 'double') return 8;
  if (type === 'uuid') return 16;
  const decimal = decimalTypeParameters(type);
  if (decimal !== undefined) return decimal.precision <= 18 ? 8 : 16;
  if (type.startsWith('timestamp(') || type.startsWith('time(')) return type.includes('with time zone') ? 16 : 8;
  if (type.startsWith('interval year')) return 4;
  if (type.startsWith('interval day')) return 8;
  return 0;
}

function valuesPreparedQuery(
  columns: readonly QueryColumn[],
  values: readonly (readonly TrinoValue[])[],
): PreparedQuery {
  return { columns, rows: valuesAsRows(values), progress: emptyProgress() };
}

function evaluateBranchRetention(
  properties: CreateBranchStatement['properties'],
  evaluationContext: QueryEvaluationContext,
): ConnectorBranchRetention {
  const seen = new Set<string>();
  const retention: {
    maxReferenceAgeInMs?: bigint;
    minSnapshotsToKeep?: number;
    maxSnapshotAgeInMs?: bigint;
  } = {};
  for (const property of properties) {
    const name = normalizeName(property.name);
    if (seen.has(name)) throw new SqlParseError(`Branch property ${property.name} is specified more than once`, 0);
    seen.add(name);
    let value: TrinoValue;
    try {
      value = evaluate(property.value, {}, evaluationContext);
    } catch (error) {
      throw new SqlParseError(error instanceof Error ? error.message : String(error), 0);
    }
    if (name === 'max_reference_age_in_ms') {
      retention.maxReferenceAgeInMs = positiveBranchAge(value, property.name);
    } else if (name === 'max_snapshot_age_in_ms') {
      retention.maxSnapshotAgeInMs = positiveBranchAge(value, property.name);
    } else if (name === 'min_snapshots_to_keep') {
      retention.minSnapshotsToKeep = positiveBranchCount(value, property.name);
    } else {
      throw new SqlParseError(`Unknown Iceberg branch property ${property.name}`, 0);
    }
  }
  return retention;
}

function positiveBranchAge(value: TrinoValue, property: string): bigint {
  const integer = branchIntegerValue(value, 'bigint', property);
  if (integer <= 0n) throw new SqlParseError(`Branch property ${property} must be positive`, 0);
  return integer;
}

function positiveBranchCount(value: TrinoValue, property: string): number {
  const integer = branchIntegerValue(value, 'integer', property);
  if (integer <= 0n) throw new SqlParseError(`Branch property ${property} must be positive`, 0);
  return Number(integer);
}

function branchIntegerValue(
  value: TrinoValue,
  type: 'bigint' | 'integer',
  property: string,
): bigint {
  try {
    if (typeof value === 'bigint') return checkedInteger(value, type);
    if (typeof value === 'number' && Number.isSafeInteger(value)) return checkedInteger(BigInt(value), type);
  } catch (error) {
    throw new SqlParseError(error instanceof Error ? error.message : String(error), 0);
  }
  throw new SqlParseError(`Branch property ${property} must be an integer`, 0);
}

async function* explainAnalyzeQueryRows(
  rows: AsyncIterable<readonly TrinoValue[]>,
  planText: string,
  progress: ExecutionProgress,
  startedAt: number,
  verbose: boolean,
): AsyncIterable<readonly TrinoValue[]> {
  let outputRows = 0;
  for await (const _row of rows) outputRows++;
  yield [formatExplainAnalyzeSummary(planText, outputRows, progress, startedAt, verbose)];
}

async function* explainAnalyzeStatementRows(
  rows: AsyncIterable<readonly TrinoValue[]>,
  statementSql: string,
  progress: ExecutionProgress,
  startedAt: number,
  verbose: boolean,
  updateType: string | undefined,
  updateCount: number | undefined,
): AsyncIterable<readonly TrinoValue[]> {
  let outputRows = 0;
  for await (const _row of rows) outputRows++;
  const statement = `Statement: ${statementSql.trim()}`;
  const update = updateType === undefined ? '' : `\nUpdate: ${updateType}${updateCount === undefined ? '' : ` (${updateCount} rows)`}`;
  yield [formatExplainAnalyzeSummary(`${statement}${update}`, outputRows, progress, startedAt, verbose)];
}

function formatExplainAnalyzeSummary(
  planText: string,
  outputRows: number,
  progress: ExecutionProgress,
  startedAt: number,
  verbose: boolean,
): string {
  const lines = [
    planText,
    '',
    `Elapsed: ${Date.now() - startedAt} ms`,
    `Output: ${outputRows} rows`,
  ];
  if (verbose) {
    lines.push(
      `Splits: ${progress.completedSplits}/${progress.totalSplits} completed`,
      `Workers: ${[...progress.workerIds].sort().join(', ') || 'none'}`,
      `Spilled data: ${progress.spilledBytes} bytes`,
    );
  }
  return lines.join('\n');
}

const showStatsColumns: readonly QueryColumn[] = [
  { name: 'column_name', type: 'varchar' },
  { name: 'data_size', type: 'double' },
  { name: 'distinct_values_count', type: 'double' },
  { name: 'nulls_fraction', type: 'double' },
  { name: 'row_count', type: 'double' },
  { name: 'low_value', type: 'varchar' },
  { name: 'high_value', type: 'varchar' },
];

function showStatsTableRows(
  columns: readonly Column[],
  statistics: TableStatistics | undefined,
): readonly (readonly TrinoValue[])[] {
  const rows = columns.filter((column) => !column.hidden).map((column) => {
    const columnStatistics = showStatsColumnStatistics(statistics, column.name);
    return [
      column.name,
      showStatsNonNegativeNumber(columnStatistics?.dataSizeBytes),
      showStatsNonNegativeNumber(columnStatistics?.distinctValuesCount),
      showStatsFraction(columnStatistics?.nullsFraction),
      null,
      columnStatistics?.lowValue ?? null,
      columnStatistics?.highValue ?? null,
    ];
  });
  rows.push([null, null, null, null, showStatsNonNegativeNumber(statistics?.rowCount), null, null]);
  return rows;
}

function showStatsPlanRows(plan: QueryPlan): readonly (readonly TrinoValue[])[] {
  const columnStatistics = showStatsPassthroughColumnStatistics(plan);
  const rows = plan.outputColumns.map((column, index) => {
    const statistics = columnStatistics?.[index];
    return [
      column.name,
      showStatsNonNegativeNumber(statistics?.dataSizeBytes),
      showStatsNonNegativeNumber(statistics?.distinctValuesCount),
      showStatsFraction(statistics?.nullsFraction),
      null,
      statistics?.lowValue ?? null,
      statistics?.highValue ?? null,
    ];
  });
  rows.push([null, null, null, null, showStatsPlanRowCount(plan) ?? null, null, null]);
  return rows;
}

function showStatsPassthroughColumnStatistics(plan: QueryPlan): readonly (ColumnStatistics | undefined)[] | undefined {
  if (plan.kind !== 'select' || plan.source.kind !== 'scan' || plan.filter !== undefined || plan.having !== undefined
    || plan.aggregate || plan.groupBy.length > 0 || plan.distinct || plan.windowExpressions.length > 0
    || plan.offset !== undefined || plan.limit !== undefined || plan.fetch !== undefined) return undefined;

  const scan = plan.source;
  return plan.projections.map((projection) => {
    if (projection.expression.kind !== 'column' || projection.expression.parts.length !== 1) return undefined;
    const key = projection.expression.parts[0];
    if (key === undefined) return undefined;
    const columnIndex = scan.keys.indexOf(key);
    const sourceColumn = columnIndex < 0 ? undefined : scan.columns[columnIndex];
    return sourceColumn === undefined
      ? undefined
      : showStatsColumnStatistics(scan.statistics, sourceColumn.name);
  });
}

function showStatsColumnStatistics(
  statistics: TableStatistics | undefined,
  columnName: string,
): ColumnStatistics | undefined {
  const entry = Object.entries(statistics?.columnStatistics ?? {})
    .find(([name]) => normalizeName(name) === normalizeName(columnName));
  return entry?.[1];
}

function showStatsPlanRowCount(plan: QueryPlan): number | undefined {
  if (plan.kind === 'values') return plan.rows.length;
  if (plan.kind === 'postProcess') {
    const inputCount = showStatsPlanRowCount(plan.input);
    return inputCount === undefined ? undefined : applyShowStatsRowBounds(inputCount, plan.offset, plan.limit, plan.fetch?.count);
  }
  if (plan.kind !== 'select' || plan.filter !== undefined || plan.having !== undefined || plan.distinct) return undefined;

  let rowCount: number | undefined;
  if (plan.aggregate && plan.groupBy.length === 0) rowCount = 1;
  else if (!plan.aggregate && plan.groupBy.length === 0) {
    if (plan.source.kind === 'single') rowCount = 1;
    else if (plan.source.kind === 'scan') rowCount = plan.source.statistics?.rowCount;
  }
  if (rowCount === undefined || showStatsNonNegativeNumber(rowCount) === null) return undefined;
  return applyShowStatsRowBounds(rowCount, plan.offset, plan.limit, plan.fetch?.count);
}

function applyShowStatsRowBounds(
  rowCount: number,
  offset: number | undefined,
  limit: number | undefined,
  fetchCount: number | undefined,
): number {
  const remaining = Math.max(0, rowCount - (offset ?? 0));
  const maximum = limit ?? fetchCount;
  return maximum === undefined ? remaining : Math.min(remaining, maximum);
}

function showStatsNonNegativeNumber(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : null;
}

function showStatsFraction(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

function toConnectorSessionForStatement(session: SessionContext, catalog: string, schema: string): ConnectorSession {
  return {
    user: session.user,
    catalog,
    schema,
    properties: session.properties,
    ...(session.selectedRoles === undefined ? {} : { selectedRoles: session.selectedRoles }),
    ...(session.source === undefined ? {} : { source: session.source }),
    ...(session.timeZone === undefined ? {} : { timeZone: session.timeZone }),
    ...(session.language === undefined ? {} : { language: session.language }),
    ...(session.transactionId === undefined ? {} : { transactionId: session.transactionId }),
  };
}

function findPreparedStatement(
  preparedStatements: Readonly<Record<string, string>> | undefined,
  name: string,
): { readonly name: string; readonly statement: string } | undefined {
  const normalizedName = normalizeName(name);
  const entry = Object.entries(preparedStatements ?? {}).find(([preparedName]) => normalizeName(preparedName) === normalizedName);
  return entry === undefined ? undefined : { name: entry[0], statement: entry[1] };
}

function collectFunctionCallNames(sql: string): readonly string[] {
  const tokens = tokenize(sql);
  const names = new Set<string>();
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token?.kind !== 'identifier' && token?.kind !== 'quotedIdentifier') continue;
    const previous = tokens[index - 1];
    if (previous?.kind === 'symbol' && previous.value === '.') continue;
    const parts = [token.value];
    let nextIndex = index + 1;
    while (tokens[nextIndex]?.kind === 'symbol' && tokens[nextIndex]?.value === '.') {
      const part = tokens[nextIndex + 1];
      if (part?.kind !== 'identifier' && part?.kind !== 'quotedIdentifier') break;
      parts.push(part.value);
      nextIndex += 2;
    }
    if (tokens[nextIndex]?.kind === 'symbol' && tokens[nextIndex]?.value === '(') names.add(parts.join('.'));
  }
  return [...names];
}

function functionParameterSignature(definition: InlineFunctionDefinition): string {
  return definition.parameters.map((parameter) => normalizeName(parameter.type)).join(',');
}

function matchingSessionPropertyName(session: SessionContext, name: string): string {
  return Object.keys(session.properties).find((property) => normalizeName(property) === normalizeName(name)) ?? name;
}

async function* valuesAsRows(values: readonly (readonly TrinoValue[])[]): AsyncIterable<readonly TrinoValue[]> {
  yield* values;
}

function emptyProgress(): ExecutionProgress {
  return { totalSplits: 0, workerIds: new Set(), completedSplits: 0, runningSplits: 0, spilledBytes: 0 };
}

async function* emptyRows(): AsyncIterable<readonly TrinoValue[]> {}

function countSplits(plan: QueryPlan): number {
  if (plan.kind === 'recursiveInput') return 0;
  if (plan.kind === 'recursive') {
    return countSplits(plan.seed) + (countSplits(plan.step) * plan.maxRecursionDepth);
  }
  if (plan.kind === 'setOperation') return countSplits(plan.left) + countSplits(plan.right);
  if (plan.kind === 'postProcess') return countSplits(plan.input);
  if (plan.kind === 'values') {
    return plan.expressionSubqueries.reduce((total, subquery) => total + countSplits(subquery.plan), 0);
  }
  return countSourceSplits(plan.source)
    + plan.expressionSubqueries.reduce((total, subquery) => total + countSplits(subquery.plan), 0);
}

function containsRecursiveInput(plan: QueryPlan): boolean {
  if (plan.kind === 'recursiveInput') return true;
  if (plan.kind === 'recursive') return containsRecursiveInput(plan.seed) || containsRecursiveInput(plan.step);
  if (plan.kind === 'setOperation') return containsRecursiveInput(plan.left) || containsRecursiveInput(plan.right);
  if (plan.kind === 'postProcess') return containsRecursiveInput(plan.input);
  if (plan.kind === 'values') {
    return plan.expressionSubqueries.some((subquery) => containsRecursiveInput(subquery.plan));
  }
  return sourceContainsRecursiveInput(plan.source)
    || plan.expressionSubqueries.some((subquery) => containsRecursiveInput(subquery.plan));
}

function sourceContainsRecursiveInput(source: PlanSource): boolean {
  if (source.kind === 'single' || source.kind === 'scan' || source.kind === 'unnest' || source.kind === 'jsonTable') return false;
  if (source.kind === 'matchRecognize') return sourceContainsRecursiveInput(source.input);
  if (source.kind === 'sample') return sourceContainsRecursiveInput(source.input);
  if (source.kind === 'tableFunction') {
    return source.arguments.some((argument) => argument.kind === 'table' && sourceContainsRecursiveInput(argument.source));
  }
  if (source.kind === 'subquery') return containsRecursiveInput(source.plan);
  return sourceContainsRecursiveInput(source.left) || sourceContainsRecursiveInput(source.right);
}

function countSourceSplits(source: PlanSource): number {
  if (source.kind === 'single') return 1;
  if (source.kind === 'scan') return source.splits.length;
  if (source.kind === 'unnest') return 0;
  if (source.kind === 'jsonTable') return 0;
  if (source.kind === 'matchRecognize') return countSourceSplits(source.input);
  if (source.kind === 'sample') return countSourceSplits(source.input);
  if (source.kind === 'tableFunction') {
    return source.arguments.reduce((total, argument) => total
      + (argument.kind === 'table' ? countSourceSplits(argument.source) : 0), 0);
  }
  if (source.kind === 'subquery') return countSplits(source.plan);
  return countSourceSplits(source.left) + countSourceSplits(source.right);
}

function unnestRows(
  source: UnnestSource,
  row: Row,
  evaluationContext?: QueryEvaluationContext,
): readonly Row[] {
  const argumentsRows = source.expressions.map((expression, argumentIndex) => {
    const value = evaluate(expression, row, evaluationContext);
    if (value === null) return [];
    const type = source.argumentTypes[argumentIndex]!;
    const descriptor = parseComplexType(type);
    if (descriptor?.kind === 'array') {
      if (!isArrayValue(value)) throw new Error(`UNNEST expected ARRAY value of type ${type}`);
      const element = parseComplexType(descriptor.elementType);
      if (element?.kind !== 'row') return value.values.map((item) => [item]);
      const width = source.argumentWidths[argumentIndex]!;
      return value.values.map((item) => {
        if (item === null) return Array.from({ length: width }, () => null);
        if (!isRowValue(item)) throw new Error(`UNNEST expected ROW elements in ARRAY(${descriptor.elementType})`);
        return Array.from({ length: width }, (_unused, index) => item.values[index] ?? null);
      });
    }
    if (descriptor?.kind === 'map') {
      if (!isMapValue(value)) throw new Error(`UNNEST expected MAP value of type ${type}`);
      return value.entries.map(([key, item]) => [key, item]);
    }
    throw new Error(`UNNEST requires an ARRAY or MAP argument, got ${type}`);
  });
  const rowCount = argumentsRows.reduce((maximum, values) => Math.max(maximum, values.length), 0);
  return Array.from({ length: rowCount }, (_unused, rowIndex) => {
    const values: TrinoValue[] = [];
    argumentsRows.forEach((argumentRows, argumentIndex) => {
      const tuple = argumentRows[rowIndex] ?? [];
      const width = source.argumentWidths[argumentIndex]!;
      for (let fieldIndex = 0; fieldIndex < width; fieldIndex++) values.push(tuple[fieldIndex] ?? null);
    });
    if (source.withOrdinality) values.push(BigInt(rowIndex + 1));
    const output: Record<string, TrinoValue> = {};
    source.keys.forEach((key, index) => { output[key] = values[index] ?? null; });
    return output;
  });
}

async function appendJoinRows(
  output: Row[],
  source: JoinSource,
  leftRows: readonly Row[],
  rightRows: readonly Row[],
  plan: SelectPlan,
  signal: AbortSignal,
  testCondition: ((row: Row) => Promise<{ readonly row: Row; readonly matches: boolean }>) | undefined,
  evaluationContext?: QueryEvaluationContext,
  boundKeys?: readonly JoinKeyPair[],
): Promise<void> {
  const leftKeys = relationKeys(source.left);
  const rightKeys = relationKeys(source.right);
  const hashKeys = boundKeys ?? (source.condition === undefined
    ? []
    : extractJoinKeys(source.condition, leftKeys, rightKeys)
      .filter((pair) => hashKeyTypesCompatible(expressionType(pair.left, plan.inputColumns), expressionType(pair.right, plan.inputColumns))));
  const rightIndex = new Map<string, number[]>();
  if (hashKeys.length > 0) {
    for (let index = 0; index < rightRows.length; index++) {
      if (signal.aborted) break;
      if (shouldYieldForEvents(index) && !(await yieldForEvents(signal))) break;
      const row = rightRows[index]!;
      const key = hashJoinKey(hashKeys.map((pair) => evaluate(pair.right, row, evaluationContext)));
      if (key === undefined) continue;
      const bucket = rightIndex.get(key) ?? [];
      bucket.push(index);
      rightIndex.set(key, bucket);
    }
  }

  const matchedRight = source.joinType === 'RIGHT' || source.joinType === 'FULL' ? new Set<number>() : undefined;
  const emptyRight = source.joinType === 'LEFT' || source.joinType === 'FULL' ? nullRow(rightKeys) : undefined;
  let work = 0;
  for (const left of leftRows) {
    if (signal.aborted) break;
    if (shouldYieldForEvents(++work) && !(await yieldForEvents(signal))) break;
    const candidateIndexes = hashKeys.length > 0
      ? rightIndex.get(hashJoinKey(hashKeys.map((pair) => evaluate(pair.left, left, evaluationContext))) ?? '') ?? []
      : undefined;
    const candidateCount = candidateIndexes?.length ?? rightRows.length;
    let matched = false;
    for (let candidatePosition = 0; candidatePosition < candidateCount; candidatePosition++) {
      if (signal.aborted) break;
      if (shouldYieldForEvents(++work) && !(await yieldForEvents(signal))) break;
      const index = candidateIndexes?.[candidatePosition] ?? candidatePosition;
      const right = rightRows[index];
      if (right === undefined) continue;
      let combined: Row = { ...left, ...right };
      if (source.condition !== undefined) {
        if (testCondition === undefined) {
          if (evaluate(source.condition, combined, evaluationContext) !== true) { continue; }
        } else {
          const result = await testCondition(combined);
          if (!result.matches) { continue; }
          combined = result.row;
        }
      }
      matched = true;
      matchedRight?.add(index);
      output.push(withUsingColumns(combined, source));
    }
    if (!matched && emptyRight !== undefined) {
      output.push(withUsingColumns({ ...left, ...emptyRight }, source));
    }
  }
  if (matchedRight !== undefined) {
    const emptyLeft = nullRow(leftKeys);
    for (let index = 0; index < rightRows.length; index++) {
      if (signal.aborted) break;
      if (shouldYieldForEvents(++work) && !(await yieldForEvents(signal))) break;
      if (!matchedRight.has(index)) {
        const right = rightRows[index]!;
        output.push(withUsingColumns({ ...emptyLeft, ...right }, source));
      }
    }
  }
}

function withUsingColumns(row: Row, source: JoinSource): Row {
  if (source.usingColumns === undefined || source.usingColumns.length === 0) return row;
  const result: Record<string, TrinoValue> = { ...row };
  for (const column of source.usingColumns) {
    // Even when SQL names coincide, bound relation keys are unique across the join.
    const leftValue = row[column.leftKey] ?? null;
    const rightValue = row[column.rightKey] ?? null;
    const value = source.joinType === 'RIGHT'
      ? rightValue
      : source.joinType === 'FULL'
        ? leftValue ?? rightValue
        : leftValue;
    result[column.key] = coerceSetValue(value, column.type, 'JOIN USING');
  }
  return result;
}

function hashKeyTypesCompatible(left: TrinoType, right: TrinoType): boolean {
  if (left === 'unknown' || right === 'unknown') return false;
  if (left === right) return true;
  if (left === 'date' || right === 'date') return commonTemporalType([left, right]) !== undefined;
  const exactIntegers = ['tinyint', 'smallint', 'integer', 'bigint'];
  return exactIntegers.includes(left) && exactIntegers.includes(right);
}

function relationScanPlan(source: ScanSource, plan: SelectPlan): SelectPlan {
  const projections: Projection[] = source.columns.map((column) => ({
    name: column.name,
    type: column.type,
    expression: { kind: 'column', parts: [column.name] },
  }));
  const { filter: _filter, having: _having, ...basePlan } = plan;
  return {
    ...basePlan,
    source,
    projections,
    workerProjections: projections,
    inputColumns: source.columns,
    outputColumns: source.columns.map(({ name, type }) => ({ name, type })),
    aggregate: false,
    aggregateSpecs: [],
    groupBy: [],
    sortItems: [],
    windowExpressions: [],
    distinct: false,
  };
}

function partitionedJoinKeys(source: JoinSource, inputColumns: readonly Column[]): readonly JoinKeyPair[] {
  if (source.condition === undefined || source.joinType === 'CROSS'
    || source.rightNeedsOuterContext === true
    || source.right.kind === 'unnest'
    || source.right.kind === 'jsonTable'
    || source.right.kind === 'tableFunction'
    || source.right.kind === 'subquery' && source.right.lateral === true
    || expressionSubqueryKeys(source.condition).size > 0) {
    return [];
  }
  return extractJoinKeys(source.condition, relationKeys(source.left), relationKeys(source.right))
    .filter((pair) => pair.left.kind === 'column' && pair.left.parts.length === 1
      && pair.right.kind === 'column' && pair.right.parts.length === 1
      && hashKeyTypesCompatible(
        expressionType(pair.left, inputColumns),
        expressionType(pair.right, inputColumns),
      ));
}

function joinExchangeDistribution(
  source: JoinSource,
  hashKeys: readonly JoinKeyPair[],
  plan: Pick<SelectPlan, 'joinDistributionType' | 'joinMaxBroadcastTableSizeBytes'>,
): 'hash' | 'broadcast' | undefined {
  if (source.left.kind !== 'scan' || source.right.kind !== 'scan') return undefined;
  const scanSource = source as JoinSource & { readonly left: ScanSource; readonly right: ScanSource };
  const distributionType = plan.joinDistributionType ?? 'AUTOMATIC';
  if (source.joinType === 'RIGHT' || source.joinType === 'FULL') {
    return hashKeys.length === 0 ? undefined : 'hash';
  }
  if (distributionType === 'PARTITIONED') {
    return hashKeys.length === 0 ? undefined : 'hash';
  }
  if (distributionType === 'BROADCAST') {
    return hashKeys.length > 0 || source.joinType === 'CROSS' ? 'broadcast' : undefined;
  }

  const buildSide = chooseJoinBuildSide(scanSource, distributionType);
  const buildSize = (buildSide === 'left' ? scanSource.left : scanSource.right).statistics?.dataSizeBytes;
  const broadcastLimit = plan.joinMaxBroadcastTableSizeBytes ?? 100 * 1024 * 1024;
  if (buildSize !== undefined && buildSize <= broadcastLimit) return 'broadcast';
  return hashKeys.length === 0 ? undefined : 'hash';
}

function chooseJoinBuildSide(
  source: JoinSource & { readonly left: ScanSource; readonly right: ScanSource },
  distributionType: NonNullable<SelectPlan['joinDistributionType']> = 'AUTOMATIC',
): 'left' | 'right' {
  if (source.joinType === 'RIGHT') return 'left';
  if (source.joinType === 'LEFT') return 'right';
  if (distributionType === 'BROADCAST') return 'right';
  const leftSize = source.left.statistics?.dataSizeBytes;
  const rightSize = source.right.statistics?.dataSizeBytes;
  if (leftSize !== undefined && rightSize !== undefined) return leftSize <= rightSize ? 'left' : 'right';
  const leftRows = source.left.statistics?.rowCount;
  const rightRows = source.right.statistics?.rowCount;
  if (leftRows !== undefined && rightRows !== undefined) return leftRows <= rightRows ? 'left' : 'right';
  if (source.joinType === 'CROSS' && source.left.splits.length < source.right.splits.length) return 'left';
  return 'right';
}

interface JoinKeyPair {
  readonly left: Expression;
  readonly right: Expression;
}

function extractJoinKeys(
  condition: Expression,
  leftKeys: ReadonlySet<string>,
  rightKeys: ReadonlySet<string>,
): readonly JoinKeyPair[] {
  const conjuncts: Expression[] = [];
  flattenAnd(condition, conjuncts);
  const result: JoinKeyPair[] = [];
  for (const expression of conjuncts) {
    if (expression.kind !== 'binary' || expression.operator !== '=') continue;
    const firstSide = expressionSide(expression.left, leftKeys, rightKeys);
    const secondSide = expressionSide(expression.right, leftKeys, rightKeys);
    if (firstSide === 'left' && secondSide === 'right') result.push({ left: expression.left, right: expression.right });
    else if (firstSide === 'right' && secondSide === 'left') result.push({ left: expression.right, right: expression.left });
  }
  return result;
}

function flattenAnd(expression: Expression, output: Expression[]): void {
  if (expression.kind === 'binary' && expression.operator === 'AND') {
    flattenAnd(expression.left, output);
    flattenAnd(expression.right, output);
  } else output.push(expression);
}

function expressionSide(
  expression: Expression,
  leftKeys: ReadonlySet<string>,
  rightKeys: ReadonlySet<string>,
): 'left' | 'right' | undefined {
  const columns = new Set<string>();
  collectColumnKeys(expression, columns);
  if (columns.size === 0) return undefined;
  let foundLeft = false;
  let foundRight = false;
  for (const key of columns) {
    if (leftKeys.has(key)) foundLeft = true;
    else if (rightKeys.has(key)) foundRight = true;
    else return undefined;
  }
  if (foundLeft === foundRight) return undefined;
  return foundLeft ? 'left' : 'right';
}

function collectColumnKeys(expression: Expression, output: Set<string>): void {
  switch (expression.kind) {
    case 'column': {
      const key = expression.parts.at(-1);
      if (key !== undefined) output.add(key);
      return;
    }
    case 'binary':
    case 'isDistinctFrom':
      collectColumnKeys(expression.left, output);
      collectColumnKeys(expression.right, output);
      return;
    case 'between':
      collectColumnKeys(expression.value, output);
      collectColumnKeys(expression.lower, output);
      collectColumnKeys(expression.upper, output);
      return;
    case 'in':
      collectColumnKeys(expression.value, output);
      for (const value of expression.values) collectColumnKeys(value, output);
      return;
    case 'inSubquery':
      collectColumnKeys(expression.value, output);
      return;
    case 'quantifiedComparison':
      collectColumnKeys(expression.value, output);
      if (expression.source.kind === 'values') {
        for (const value of expression.source.values) collectColumnKeys(value, output);
      }
      return;
    case 'like':
      collectColumnKeys(expression.value, output);
      collectColumnKeys(expression.pattern, output);
      if (expression.escape !== undefined) collectColumnKeys(expression.escape, output);
      return;
    case 'case':
      if (expression.operand !== undefined) collectColumnKeys(expression.operand, output);
      for (const branch of expression.branches) {
        collectColumnKeys(branch.condition, output);
        collectColumnKeys(branch.result, output);
      }
      if (expression.elseExpression !== undefined) collectColumnKeys(expression.elseExpression, output);
      return;
    case 'unary':
    case 'isNull':
      collectColumnKeys(expression.expression, output);
      return;
    case 'call':
      for (const argument of aggregateCallChildren(expression)) collectColumnKeys(argument, output);
      return;
    default:
      return;
  }
}

function relationKeys(source: RelationSource): Set<string> {
  if (source.kind === 'sample') return relationKeys(source.input);
  if (source.kind === 'scan') return new Set(source.keys);
  if (source.kind === 'subquery') return new Set(source.keys);
  if (source.kind === 'unnest') return new Set(source.keys);
  if (source.kind === 'jsonTable') return new Set(source.keys);
  if (source.kind === 'tableFunction') return new Set(source.keys);
  if (source.kind === 'matchRecognize') return new Set(source.keys);
  return new Set([
    ...relationKeys(source.left),
    ...relationKeys(source.right),
    ...(source.usingColumns ?? []).map((column) => column.key),
  ]);
}

function tableFunctionColumnName(expression: Expression): string {
  if (expression.kind !== 'column') {
    throw new Error('Table function table arguments require column references for partitioning and ordering');
  }
  const name = expression.parts.at(-1);
  if (name === undefined) throw new Error('Table function table argument column reference is empty');
  return name;
}

function nullRow(keys: ReadonlySet<string>): Row {
  return Object.fromEntries([...keys].map((key) => [key, null]));
}

async function* aggregateJoinedRows(
  plan: SelectPlan,
  rows: readonly Row[],
  signal: AbortSignal,
  evaluationContext?: QueryEvaluationContext,
): AsyncIterable<readonly TrinoValue[]> {
  const groups = new Map<string, { readonly keys: readonly TrinoValue[]; readonly accumulators: ReturnType<typeof createAccumulator>[] }>();
  let work = 0;
  for (const row of rows) {
    if (signal.aborted) return;
    if (shouldYieldForEvents(++work) && !(await yieldForEvents(signal))) return;
    if (plan.filter !== undefined && evaluate(plan.filter, row, evaluationContext) !== true) continue;
    const keys = plan.groupBy.map((expression) => evaluate(expression, row, evaluationContext));
    const key = trinoGroupingKey(keys, work);
    let group = groups.get(key);
    if (group === undefined) {
      group = { keys, accumulators: plan.aggregateSpecs.map(createAccumulator) };
      groups.set(key, group);
    }
    plan.aggregateSpecs.forEach((spec, index) => addInput(group!.accumulators[index]!, spec, row, evaluationContext));
  }
  if (plan.groupBy.length === 0 && groups.size === 0) {
    groups.set('[]', { keys: [], accumulators: plan.aggregateSpecs.map(createAccumulator) });
  }
  for (const group of groups.values()) {
    if (signal.aborted) return;
    if (shouldYieldForEvents(++work) && !(await yieldForEvents(signal))) return;
    yield [...group.keys, ...group.accumulators.flatMap(encodeAccumulator)];
  }
}

async function* aggregateResolvedRows(
  plan: SelectPlan,
  rows: AsyncIterable<Row>,
  signal: AbortSignal,
  emptyRepresentative?: Row,
  evaluationContext?: QueryEvaluationContext,
): AsyncIterable<readonly TrinoValue[]> {
  const groups = new Map<string, {
    readonly keys: readonly TrinoValue[];
    readonly groupingSet: readonly Expression[];
    readonly accumulators: ReturnType<typeof createAccumulator>[];
    readonly representative: Row;
  }>();
  const groupingSets = plan.groupingSets ?? [plan.groupBy];
  let work = 0;
  for await (const row of rows) {
    if (signal.aborted) return;
    if (shouldYieldForEvents(++work) && !(await yieldForEvents(signal))) return;
    if (plan.filter !== undefined && evaluate(plan.filter, row, evaluationContext) !== true) continue;
    for (const [setIndex, groupingSet] of groupingSets.entries()) {
      if (signal.aborted) return;
      if (shouldYieldForEvents(++work) && !(await yieldForEvents(signal))) return;
      const included = new Set(groupingSet.map(expressionKey));
      const keys = plan.groupBy.map((expression) =>
        included.has(expressionKey(expression)) ? evaluate(expression, row, evaluationContext) : null);
      const setValues = groupingSet.map((expression) => evaluate(expression, row, evaluationContext));
      const key = JSON.stringify([setIndex, setValues.map((value) => trinoGroupingValueKey(value, work))]);
      let group = groups.get(key);
      if (group === undefined) {
        group = { keys, groupingSet, accumulators: plan.aggregateSpecs.map(createAccumulator), representative: row };
        groups.set(key, group);
      }
      plan.aggregateSpecs.forEach((spec, index) => addInput(group!.accumulators[index]!, spec, row, evaluationContext));
    }
  }
  if (groups.size === 0) {
    for (const [setIndex, groupingSet] of groupingSets.entries()) {
      if (groupingSet.length !== 0) continue;
      const key = JSON.stringify([setIndex, []]);
      groups.set(key, {
        keys: plan.groupBy.map(() => null),
        groupingSet,
        accumulators: plan.aggregateSpecs.map(createAccumulator),
        representative: emptyRepresentative ?? {},
      });
    }
  }
  for (const group of groups.values()) {
    if (signal.aborted) return;
    if (shouldYieldForEvents(++work) && !(await yieldForEvents(signal))) return;
    const groupedValues = new Map(group.keys.map((value, index) => [expressionKey(plan.groupBy[index]!), value]));
    const aggregateValues = new Map(plan.aggregateSpecs.map((spec, index) => [
      expressionKey(spec.expression),
      finalizeAccumulator(group.accumulators[index]!),
    ]));
    const representativeRows = [group.representative];
    const having = plan.having === undefined ? undefined : replaceGroupingCalls(plan.having, group.groupingSet);
    if (having !== undefined && evaluateGrouped(having, representativeRows, aggregateValues, groupedValues, evaluationContext) !== true) continue;
    const output = plan.projections.map((projection) => evaluateGrouped(
      replaceGroupingCalls(projection.expression, group.groupingSet),
      representativeRows,
      aggregateValues,
      groupedValues,
      evaluationContext,
    ));
    const sortValues = plan.sortItems.map((item) => evaluateGrouped(
      replaceGroupingCalls(item.expression, group.groupingSet),
      representativeRows,
      aggregateValues,
      groupedValues,
      evaluationContext,
    ));
    yield [...output, ...sortValues];
  }
}

function replaceGroupingCalls(expression: Expression, groupingSet: readonly Expression[]): Expression {
  if (expression.kind === 'call' && expression.name.toLowerCase() === 'grouping') {
    const included = new Set(groupingSet.map(expressionKey));
    const mask = expression.arguments.reduce((value, argument) =>
      (value << 1n) | (included.has(expressionKey(argument)) ? 0n : 1n), 0n);
    return { kind: 'literal', value: mask };
  }
  switch (expression.kind) {
    case 'binary':
    case 'isDistinctFrom':
      return {
        ...expression,
        left: replaceGroupingCalls(expression.left, groupingSet),
        right: replaceGroupingCalls(expression.right, groupingSet),
      };
    case 'between':
      return {
        ...expression,
        value: replaceGroupingCalls(expression.value, groupingSet),
        lower: replaceGroupingCalls(expression.lower, groupingSet),
        upper: replaceGroupingCalls(expression.upper, groupingSet),
      };
    case 'in':
      return {
        ...expression,
        value: replaceGroupingCalls(expression.value, groupingSet),
        values: expression.values.map((value) => replaceGroupingCalls(value, groupingSet)),
      };
    case 'inSubquery':
      return { ...expression, value: replaceGroupingCalls(expression.value, groupingSet) };
    case 'quantifiedComparison':
      return {
        ...expression,
        value: replaceGroupingCalls(expression.value, groupingSet),
        ...(expression.source.kind === 'values' ? {
          source: { kind: 'values', values: expression.source.values.map((value) => replaceGroupingCalls(value, groupingSet)) },
        } : {}),
      };
    case 'like':
      return {
        ...expression,
        value: replaceGroupingCalls(expression.value, groupingSet),
        pattern: replaceGroupingCalls(expression.pattern, groupingSet),
        ...(expression.escape === undefined ? {} : { escape: replaceGroupingCalls(expression.escape, groupingSet) }),
      };
    case 'case':
      return {
        ...expression,
        ...(expression.operand === undefined ? {} : { operand: replaceGroupingCalls(expression.operand, groupingSet) }),
        branches: expression.branches.map((branch) => ({
          condition: replaceGroupingCalls(branch.condition, groupingSet),
          result: replaceGroupingCalls(branch.result, groupingSet),
        })),
        ...(expression.elseExpression === undefined ? {} : { elseExpression: replaceGroupingCalls(expression.elseExpression, groupingSet) }),
      };
    case 'unary':
    case 'isNull':
      return { ...expression, expression: replaceGroupingCalls(expression.expression, groupingSet) };
    case 'call':
      return {
        ...mapAggregateCallChildren(expression, (argument) => replaceGroupingCalls(argument, groupingSet)),
        ...(expression.over?.kind !== 'specification' ? {} : {
          over: {
            kind: 'specification',
            specification: rewriteWindowSpecificationExpressions(
              expression.over.specification,
              (child) => replaceGroupingCalls(child, groupingSet),
            ),
          },
        }),
      };
    default:
      return expression;
  }
}

async function* aggregateRows(
  plan: SelectPlan,
  workerRows: AsyncIterable<readonly TrinoValue[]>,
  signal: AbortSignal,
  evaluationContext?: QueryEvaluationContext,
): AsyncIterable<readonly TrinoValue[]> {
  const groups = new Map<string, { readonly keys: readonly TrinoValue[]; readonly accumulators: ReturnType<typeof createAccumulator>[] }>();
  let work = 0;
  for await (const partial of workerRows) {
    if (signal.aborted) return;
    if (shouldYieldForEvents(++work) && !(await yieldForEvents(signal))) return;
    const keys = partial.slice(0, plan.groupBy.length);
    const key = trinoGroupingKey(keys, work);
    let group = groups.get(key);
    if (group === undefined) {
      group = { keys, accumulators: plan.aggregateSpecs.map(createAccumulator) };
      groups.set(key, group);
    }
    let offset = plan.groupBy.length;
    plan.aggregateSpecs.forEach((spec, index) => {
      const accumulator = group?.accumulators[index];
      if (accumulator === undefined) throw new Error('Aggregate accumulator was not initialized');
      offset += mergeAccumulator(accumulator, spec, partial, offset, evaluationContext);
    });
  }

  const groupKeys = plan.groupBy.map(expressionKey);
  const aggregateKeys = plan.aggregateSpecs.map((spec) => expressionKey(spec.expression));
  if (plan.groupBy.length === 0 && groups.size === 0) {
    groups.set('[]', { keys: [], accumulators: plan.aggregateSpecs.map(createAccumulator) });
  }
  for (const group of groups.values()) {
    if (signal.aborted) return;
    if (shouldYieldForEvents(++work) && !(await yieldForEvents(signal))) return;
    const groupedValues = new Map(group.keys.map((value, index) => [groupKeys[index]!, value]));
    const aggregateValues = new Map(aggregateKeys.map((key, index) => [
      key,
      finalizeAccumulator(group.accumulators[index]!),
    ]));
    const representative: Record<string, TrinoValue> = {};
    plan.groupBy.forEach((expression, index) => {
      if (expression.kind === 'column') {
        const name = expression.parts.at(-1);
        if (name !== undefined) representative[name] = group.keys[index] ?? null;
      }
    });
    const rows: readonly Row[] = [representative];
    if (plan.having !== undefined && evaluateGrouped(plan.having, rows, aggregateValues, groupedValues, evaluationContext) !== true) continue;
    const output = plan.projections.map((projection) => evaluateGrouped(projection.expression, rows, aggregateValues, groupedValues, evaluationContext));
    const sortValues = plan.sortItems.map((item) => evaluateGrouped(item.expression, rows, aggregateValues, groupedValues, evaluationContext));
    yield [...output, ...sortValues];
  }
}

type OrderedPlan = SelectPlan | QueryPostProcessPlan;

function topNCount(plan: OrderedPlan): number | undefined {
  // DISTINCT can discard rows after sorting, and WITH TIES can emit more than the limit.
  if ((plan.kind === 'select' && plan.distinct) || plan.fetch?.withTies) return undefined;
  const limit = plan.fetch?.count ?? plan.limit;
  if (limit === undefined) return undefined;
  const count = (plan.offset ?? 0) + limit;
  return Number.isSafeInteger(count) ? count : undefined;
}

function sortNodeName(plan: OrderedPlan): string {
  const count = topNCount(plan);
  return count === undefined ? 'Sort' : `TopN[${count}]`;
}

async function* postProcessRows(
  plan: OrderedPlan,
  input: AsyncIterable<readonly TrinoValue[]>,
  signal: AbortSignal,
): AsyncIterable<readonly TrinoValue[]> {
  const limit = plan.fetch?.count ?? plan.limit;
  if (limit === 0) return;
  const offset = plan.offset ?? 0;
  const withTies = plan.fetch?.withTies === true;
  let rows: AsyncIterable<readonly TrinoValue[]> | Iterable<readonly TrinoValue[]> = input;
  if (plan.sortItems.length > 0) {
    const count = topNCount(plan);
    const compare = (a: readonly TrinoValue[], b: readonly TrinoValue[]) => compareRows(plan, a, b);
    const top = count === undefined ? undefined : new TopN(count, compare);
    const all: (readonly TrinoValue[])[] = [];
    for await (const row of input) {
      if (signal.aborted) return;
      if (top) top.add(row);
      else all.push(row);
    }
    if (signal.aborted) return;
    rows = top ? top.sorted() : all.sort(compare);
  }

  const seen = plan.kind === 'select' && plan.distinct ? new Set<string>() : undefined;
  let emitted = 0;
  let skipped = 0;
  let tieBoundary: readonly TrinoValue[] | undefined;
  let work = 0;
  for await (const row of rows) {
    if (signal.aborted) return;
    if (shouldYieldForEvents(++work) && !(await yieldForEvents(signal))) return;
    const output = row.slice(0, plan.outputColumns.length);
    if (seen !== undefined) {
      const key = JSON.stringify(output.map((value) => trinoGroupingValueKey(value, work)));
      if (seen.has(key)) continue;
      seen.add(key);
    }
    if (skipped < offset) {
      skipped++;
      continue;
    }
    if (tieBoundary !== undefined && compareRows(plan, tieBoundary, row) !== 0) return;
    yield output;
    if (++emitted === limit) {
      if (!withTies) return;
      tieBoundary = row;
    }
  }
}

function compareRows(plan: OrderedPlan, left: readonly TrinoValue[], right: readonly TrinoValue[]): number {
  for (const item of plan.sortItems) {
    const a = left[item.rowIndex] ?? null;
    const b = right[item.rowIndex] ?? null;
    const order = compareSortValues(a, b, item);
    if (order !== 0) return order;
  }
  return 0;
}

async function* normalizeProjectionRows(
  plan: SelectPlan,
  input: AsyncIterable<readonly TrinoValue[]>,
  signal: AbortSignal,
  finalOutput: boolean,
): AsyncIterable<readonly TrinoValue[]> {
  const normalizedProjections = plan.projections
    .map((projection, index) => ({ index, type: projection.type }))
    .filter(({ type }) => type === 'number' || isIntegerType(type) || type === 'real' || type === 'double'
      || type === 'uuid' || type === 'varbinary' || isTemporalType(type) || decimalTypeParameters(type) !== undefined
      || isIntervalType(type) || isCharacterType(type) || parseComplexType(type) !== undefined);
  let work = 0;
  for await (const row of input) {
    if (signal.aborted) return;
    if (shouldYieldForEvents(++work) && !(await yieldForEvents(signal))) return;
    if (normalizedProjections.length === 0 && !finalOutput) {
      yield row;
      continue;
    }
    const normalized = row.slice(0, finalOutput ? plan.outputColumns.length : row.length);
    for (const projection of normalizedProjections) {
      normalized[projection.index] = coerceSetValue(
        normalized[projection.index] ?? null,
        projection.type,
        'Query output',
      );
    }
    yield normalized;
  }
}

async function* recordsAsAsync(rows: readonly Row[]): AsyncIterable<Row> {
  yield* rows;
}
