import type {
  AlterTableOperation,
  AlterTableStatement,
  AlterBranchStatement,
  AnalyzeStatement,
  AlterSchemaStatement,
  AlterMaterializedViewStatement,
  MaterializedViewPropertyAssignment,
  AlterViewStatement,
  CallStatement,
  CommentStatement,
  CreateTableStatement,
  CreateViewStatement,
  CreateMaterializedViewStatement,
  CreateSchemaStatement,
  CreateBranchStatement,
  DeleteStatement,
  DescribeInputStatement,
  DescribeOutputStatement,
  TruncateStatement,
  DeallocatePrepareStatement,
  ExecuteImmediateStatement,
  DropSchemaStatement,
  DropBranchStatement,
  DropTableStatement,
  DropViewStatement,
  DropMaterializedViewStatement,
  RefreshMaterializedViewStatement,
  Expression,
  ExplainStatement,
  ExplainAnalyzeStatement,
  ExecuteStatement,
  FromRelation,
  GroupingElement,
  InsertStatement,
  InlineFunctionDefinition,
  InlineFunctionStatement,
  InlineFunctionVariableDeclaration,
  MergeStatement,
  MergeWhenClause,
  JsonTableColumn,
  JsonTableNestedColumns,
  JsonTableOnEmpty,
  JsonTableOnError,
  JsonTablePassingArgument,
  JsonTablePlanNode,
  JsonTableReference,
  JsonTableValueColumn,
  JsonFunctionBehavior,
  JsonFunctionSpecification,
  JoinType,
  ListaggOptions,
  MatchRecognizeDefinition,
  MatchRecognizeReference,
  MatchRecognizeSubset,
  NearestReference,
  RowPattern,
  NamedWindowDefinition,
  PivotReference,
  QueryExpression,
  QueryStatement,
  QuantifiedComparisonExpression,
  CreateCatalogStatement,
  CreateFunctionStatement,
  DropCatalogStatement,
  DropFunctionStatement,
  CreateRoleStatement,
  DropRoleStatement,
  GrantRolesStatement,
  RevokeRolesStatement,
  GrantPrivilegesStatement,
  RevokePrivilegesStatement,
  DenyPrivilegesStatement,
  SqlObjectPrivilege,
  PrivilegeObjectSpecification,
  RolePrincipalSpecification,
  SetRoleStatement,
  ShowRolesStatement,
  ShowRoleGrantsStatement,
  ShowGrantsStatement,
  PrepareStatement,
  ResetSessionStatement,
  ResetSessionAuthorizationStatement,
  SetPathStatement,
  SqlPathElement,
  SetSessionStatement,
  SetSessionAuthorizationStatement,
  SetTimeZoneStatement,
  StartTransactionStatement,
  SelectItem,
  SelectStatement,
  SetOperationStatement,
  ShowCatalogsStatement,
  ShowColumnsStatement,
  ShowSchemasStatement,
  ShowTablesStatement,
  ShowBranchesStatement,
  ShowStatsStatement,
  ShowSessionStatement,
  ShowFunctionsStatement,
  ShowCreateStatement,
  SessionPropertyOverride,
  SortItem,
  SubqueryReference,
  TableFunctionArgument,
  TableFunctionReference,
  TableReference,
  WithQuery,
  WindowFrame,
  WindowFrameBound,
  WindowReference,
  WindowSpecification,
  SqlStatement,
  UpdateStatement,
  UseStatement,
  CommitStatement,
  RollbackStatement,
} from './ast.js';
import type { TrinoType } from '../types.js';
import { decimalFromNumericLiteral } from './decimal.js';
import { numberFromString } from './number.js';
import { charType, decimalType, varcharType } from '../types.js';
import { temporalLiteral, temporalType } from './temporal.js';
import { intervalTypeFromParts, parseIntervalLiteral, type IntervalUnit } from './interval.js';
import { arrayType, mapType, rowType, type RowTypeField } from './complex.js';
import { parseJsonText } from './json.js';
import { codePointLength, MAX_CHAR_LENGTH, MAX_VARCHAR_LENGTH } from './characters.js';
import { replaceSqlParameterMarkers, SqlParseError, tokenize, type Token } from './lexer.js';
import { formatPivotExpression } from './pivot-format.js';
import { TrinoSqlError } from './errors.js';

const aliasTerminators = new Set([
  'FROM', 'WHERE', 'LIMIT', 'OFFSET', 'GROUP', 'ORDER', 'HAVING', 'UNION', 'EXCEPT', 'INTERSECT', 'FETCH',
  'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'NATURAL', 'OUTER', 'ON', 'USING', 'WHEN', 'THEN', 'ELSE', 'END', 'ESCAPE', 'WINDOW', 'PIVOT', 'MATCH_RECOGNIZE', 'FOR', 'IN',
]);

const rowTypeWords = new Set([
  'ARRAY', 'MAP', 'ROW', 'DECIMAL', 'TIME', 'TIMESTAMP', 'DATE', 'INTERVAL', 'TINYINT', 'SMALLINT', 'INTEGER', 'INT', 'BIGINT',
  'REAL', 'DOUBLE', 'NUMBER', 'BOOLEAN', 'CHAR', 'VARCHAR', 'JSON', 'UUID', 'VARBINARY',
]);

export function parseQuery(
  sql: string,
  inlineFunctionScope: ReadonlyMap<string, readonly InlineFunctionDefinition[]> = new Map(),
  preserveParameterMarkers = false,
): QueryStatement {
  return new Parser(tokenize(sql), sql, inlineFunctionScope, preserveParameterMarkers).parse();
}

export function parseStatement(
  sql: string,
  inlineFunctionScope: ReadonlyMap<string, readonly InlineFunctionDefinition[]> = new Map(),
): SqlStatement {
  return new Parser(tokenize(sql), sql, inlineFunctionScope).parseStatement();
}

export function parseSqlPath(path: string): readonly SqlPathElement[] {
  const statement = parseStatement(`SET PATH ${path}`);
  if (statement.kind !== 'setPath') throw new SqlParseError('Expected a SQL path', 0);
  return statement.path;
}

export function parseSelect(sql: string): SelectStatement {
  const query = parseQuery(sql);
  if (query.query.kind !== 'select' || query.withQueries !== undefined) {
    throw new SqlParseError('Expected a single SELECT statement', 0);
  }
  return {
    ...query.query,
    ...(query.orderBy === undefined ? {} : { orderBy: query.orderBy }),
    ...(query.offset === undefined ? {} : { offset: query.offset }),
    ...(query.limit === undefined ? {} : { limit: query.limit }),
    ...(query.fetch === undefined ? {} : { fetch: query.fetch }),
  };
}

class Parser {
  #index = 0;
  #expressionDepth = 0;
  #nearestFromDepth = 0;
  private pivotExpressionSources: WeakMap<Expression, string> | undefined;
  private readonly inlineFunctionScope: Map<string, InlineFunctionDefinition[]>;
  private readonly parameterIndex: { value: number };

  constructor(
    private readonly tokens: readonly Token[],
    private readonly source: string,
    inlineFunctionScope: ReadonlyMap<string, readonly InlineFunctionDefinition[]> = new Map(),
    private readonly preserveParameterMarkers = false,
    parameterIndex: { value: number } = { value: 0 },
  ) {
    this.inlineFunctionScope = new Map(
      [...inlineFunctionScope].map(([name, functions]) => [name, [...functions]]),
    );
    this.parameterIndex = parameterIndex;
  }

  parseStatement(): SqlStatement {
    if (this.isKeyword('PREPARE')) return this.parsePrepare();
    if (this.isKeyword('EXECUTE')) {
      return this.peekNext().value.toUpperCase() === 'IMMEDIATE'
        ? this.parseExecuteImmediate()
        : this.parseExecute();
    }
    if (this.isKeyword('DEALLOCATE')) return this.parseDeallocatePrepare();
    if (this.isKeyword('USE')) return this.parseUse();
    if (this.isKeyword('SET') && this.peekNext().value.toUpperCase() === 'PATH') return this.parseSetPath();
    if (this.isKeyword('SET') && this.peekNext().value.toUpperCase() === 'ROLE') return this.parseSetRole();
    if (this.isKeyword('SET') && this.peekNext().value.toUpperCase() === 'SESSION'
      && this.peekNext(2).kind === 'identifier'
      && this.peekNext(2).value.toUpperCase() === 'AUTHORIZATION'
      && !(this.peekNext(3).kind === 'symbol' && ['=', '.'].includes(this.peekNext(3).value))) {
      return this.parseSetSessionAuthorization();
    }
    if (this.isKeyword('SET') && this.peekNext().value.toUpperCase() === 'SESSION') return this.parseSetSession();
    if (this.isKeyword('SET') && this.peekNext().value.toUpperCase() === 'TIME'
      && this.peekNext(2).value.toUpperCase() === 'ZONE') return this.parseSetTimeZone();
    if (this.isKeyword('RESET') && this.peekNext().value.toUpperCase() === 'SESSION'
      && this.peekNext(2).kind === 'identifier'
      && this.peekNext(2).value.toUpperCase() === 'AUTHORIZATION'
      && !(this.peekNext(3).kind === 'symbol' && this.peekNext(3).value === '.')) {
      return this.parseResetSessionAuthorization();
    }
    if (this.isKeyword('RESET') && this.peekNext().value.toUpperCase() === 'SESSION') return this.parseResetSession();
    if (this.isKeyword('START') && this.peekNext().value.toUpperCase() === 'TRANSACTION') return this.parseStartTransaction();
    if (this.isKeyword('COMMIT')) return this.parseCommit();
    if (this.isKeyword('ROLLBACK')) return this.parseRollback();
    if (this.isKeyword('EXPLAIN')) return this.parseExplain();
    if (this.isKeyword('ALTER')) {
      const object = this.peekNext().value.toUpperCase();
      if (object === 'BRANCH') return this.parseAlterBranch();
      if (object === 'SCHEMA') return this.parseAlterSchema();
      if (object === 'VIEW') return this.parseAlterView();
      if (object === 'MATERIALIZED') return this.parseAlterMaterializedView();
      return this.parseAlterTable();
    }
    if (this.isKeyword('CREATE')) {
      const next = this.peekNext().value.toUpperCase();
      if (next === 'CATALOG') return this.parseCreateCatalog();
      if (next === 'BRANCH' || (next === 'OR' && this.peekNext(2).value.toUpperCase() === 'REPLACE'
        && this.peekNext(3).value.toUpperCase() === 'BRANCH')) return this.parseCreateBranch();
      if (next === 'SCHEMA') return this.parseCreateSchema();
      if (next === 'ROLE') return this.parseCreateRole();
      if (next === 'MATERIALIZED' || (next === 'OR' && this.peekNext(3).value.toUpperCase() === 'MATERIALIZED')) {
        return this.parseCreateMaterializedView();
      }
      if (next === 'FUNCTION' || (next === 'OR' && this.peekNext(3).value.toUpperCase() === 'FUNCTION')) {
        return this.parseCreateFunction();
      }
      if (next === 'TABLE' || (next === 'OR' && this.peekNext(3).value.toUpperCase() === 'TABLE')) {
        return this.parseCreateTable();
      }
      if (next === 'VIEW' || next === 'OR') return this.parseCreateView();
      return this.parseCreateTable();
    }
    if (this.isKeyword('DROP')) {
      const object = this.peekNext().value.toUpperCase();
      if (object === 'CATALOG') return this.parseDropCatalog();
      if (object === 'BRANCH') return this.parseDropBranch();
      if (object === 'SCHEMA') return this.parseDropSchema();
      if (object === 'ROLE') return this.parseDropRole();
      if (object === 'MATERIALIZED') return this.parseDropMaterializedView();
      if (object === 'FUNCTION') return this.parseDropFunction();
      if (object === 'TABLE') return this.parseDropTable();
      if (object === 'VIEW') return this.parseDropView();
    }
    if (this.isKeyword('INSERT')) return this.parseInsert();
    if (this.isKeyword('UPDATE')) return this.parseUpdate();
    if (this.isKeyword('DELETE')) return this.parseDelete();
    if (this.isKeyword('TRUNCATE')) return this.parseTruncate();
    if (this.isKeyword('MERGE')) return this.parseMerge();
    if (this.isKeyword('ANALYZE')) return this.parseAnalyze();
    if (this.isKeyword('GRANT')) {
      return this.objectPrivilegeStatementFollows('ON', 'TO') ? this.parseGrantPrivileges() : this.parseGrantRoles();
    }
    if (this.isKeyword('REVOKE')) {
      return this.objectPrivilegeStatementFollows('ON', 'FROM') ? this.parseRevokePrivileges() : this.parseRevokeRoles();
    }
    if (this.isKeyword('DENY')) return this.parseDenyPrivileges();
    if (this.isKeyword('REFRESH')) return this.parseRefreshMaterializedView();
    if (this.isKeyword('CALL')) return this.parseCallStatement();
    if (this.isKeyword('COMMENT')) return this.parseCommentStatement();
    if (this.isKeyword('SHOW')) return this.parseShow();
    if (this.isKeyword('DESCRIBE')) return this.parseDescribe();
    return this.parse();
  }

  private parseCreateCatalog(): CreateCatalogStatement {
    this.expectKeyword('CREATE');
    this.expectKeyword('CATALOG');
    const name = this.expectIdentifier('Expected a catalog name').value;
    this.expectKeyword('USING');
    const connectorType = this.expectIdentifier('Expected a connector type after USING').value;
    const properties: { name: string; value: Expression }[] = [];
    if (this.consumeKeyword('WITH')) {
      this.expectSymbol('(');
      do {
        const propertyName = this.expectIdentifier('Expected a catalog property name').value;
        this.expectSymbol('=');
        properties.push({ name: propertyName, value: this.parseExpression() });
      } while (this.consumeSymbol(','));
      this.expectSymbol(')');
    }
    this.finishStandaloneStatement();
    return { kind: 'createCatalog', name, connectorType, properties };
  }

  private parseAnalyze(): AnalyzeStatement {
    this.expectKeyword('ANALYZE');
    const name = this.parseQualifiedName();
    const properties: { name: string; value: Expression }[] = [];
    if (this.consumeKeyword('WITH')) {
      this.expectSymbol('(');
      do {
        const propertyName = this.expectIdentifier('Expected an ANALYZE property name').value;
        this.expectSymbol('=');
        properties.push({ name: propertyName, value: this.parseExpression() });
      } while (this.consumeSymbol(','));
      this.expectSymbol(')');
    }
    this.finishStandaloneStatement();
    return { kind: 'analyze', name, properties };
  }

  private parseRefreshMaterializedView(): RefreshMaterializedViewStatement {
    this.expectKeyword('REFRESH');
    this.expectKeyword('MATERIALIZED');
    this.expectKeyword('VIEW');
    const name = this.parseQualifiedName();
    this.finishStandaloneStatement();
    return { kind: 'refreshMaterializedView', name };
  }

  private parseCallStatement(): CallStatement {
    this.expectKeyword('CALL');
    const name = this.parseQualifiedName();
    if (name.length > 3) throw this.error('A procedure name must have one, two, or three parts');
    this.expectSymbol('(');
    const arguments_: CallStatement['arguments'][number][] = [];
    let hasNamedArguments = false;
    let hasPositionalArguments = false;
    if (!this.consumeSymbol(')')) {
      do {
        let argumentName: string | undefined;
        if ((this.current().kind === 'identifier' || this.current().kind === 'quotedIdentifier')
          && this.peekNext().kind === 'symbol' && this.peekNext().value === '=>') {
          argumentName = this.advance().value;
          this.expectSymbol('=>');
          hasNamedArguments = true;
        } else {
          hasPositionalArguments = true;
        }
        arguments_.push({
          ...(argumentName === undefined ? {} : { name: argumentName }),
          expression: this.parseExpression(),
        });
      } while (this.consumeSymbol(','));
      this.expectSymbol(')');
    }
    if (hasNamedArguments && hasPositionalArguments) {
      throw this.error('Named and positional arguments cannot be mixed');
    }
    this.finishStandaloneStatement();
    return { kind: 'call', name, arguments: arguments_ };
  }

  private parseCommentStatement(): CommentStatement {
    this.expectKeyword('COMMENT');
    this.expectKeyword('ON');
    let kind: CommentStatement['target']['kind'];
    if (this.consumeKeyword('TABLE')) kind = 'table';
    else if (this.consumeKeyword('VIEW')) kind = 'view';
    else if (this.consumeKeyword('MATERIALIZED')) {
      this.expectKeyword('VIEW');
      kind = 'materializedView';
    } else if (this.consumeKeyword('COLUMN')) kind = 'column';
    else throw this.error('Expected TABLE, VIEW, MATERIALIZED VIEW, or COLUMN after COMMENT ON');

    const name = this.parseQualifiedName();
    if (kind === 'column') {
      if (name.length < 2 || name.length > 4) {
        throw this.error('A column name must include a table and have at most four parts');
      }
    } else if (name.length > 3) {
      throw this.error('An object name must have one, two, or three parts');
    }
    this.expectKeyword('IS');
    let comment: string | null;
    if (this.current().kind === 'string') comment = this.advance().value;
    else if (this.consumeKeyword('NULL')) comment = null;
    else throw this.error('Expected a comment string or NULL');
    this.finishStandaloneStatement();
    return { kind: 'comment', target: { kind, name }, comment };
  }

  private parseDropCatalog(): DropCatalogStatement {
    this.expectKeyword('DROP');
    this.expectKeyword('CATALOG');
    const name = this.expectIdentifier('Expected a catalog name').value;
    this.finishStandaloneStatement();
    return { kind: 'dropCatalog', name };
  }

  private parseCreateRole(): CreateRoleStatement {
    this.expectKeyword('CREATE');
    this.expectKeyword('ROLE');
    const role = this.expectIdentifier('Expected a role name').value;
    let admin: RolePrincipalSpecification | undefined;
    if (this.consumeKeyword('WITH')) {
      this.expectKeyword('ADMIN');
      this.expectSymbol('(');
      admin = this.parseRolePrincipal(true);
      this.expectSymbol(')');
    }
    const catalog = this.consumeKeyword('IN')
      ? this.expectIdentifier('Expected a catalog name after IN').value
      : undefined;
    this.finishStandaloneStatement();
    return {
      kind: 'createRole',
      role,
      ...(admin === undefined ? {} : { admin }),
      ...(catalog === undefined ? {} : { catalog }),
    };
  }

  private parseDropRole(): DropRoleStatement {
    this.expectKeyword('DROP');
    this.expectKeyword('ROLE');
    const ifExists = this.consumeKeyword('IF');
    if (ifExists) this.expectKeyword('EXISTS');
    const role = this.expectIdentifier('Expected a role name').value;
    const catalog = this.consumeKeyword('IN')
      ? this.expectIdentifier('Expected a catalog name after IN').value
      : undefined;
    this.finishStandaloneStatement();
    return { kind: 'dropRole', role, ifExists, ...(catalog === undefined ? {} : { catalog }) };
  }

  private parseGrantRoles(): GrantRolesStatement {
    this.expectKeyword('GRANT');
    const roles = this.parseSecurityIdentifierList('Expected a role name');
    this.expectKeyword('TO');
    const grantees = this.parseRoleGrantees();
    const grantor = this.consumeKeyword('GRANTED')
      ? (this.expectKeyword('BY'), this.parseRolePrincipal(true))
      : undefined;
    let adminOption = false;
    if (this.consumeKeyword('WITH')) {
      this.expectKeyword('ADMIN');
      this.expectKeyword('OPTION');
      adminOption = true;
    }
    const catalog = this.consumeKeyword('IN')
      ? this.expectIdentifier('Expected a catalog name after IN').value
      : undefined;
    this.finishStandaloneStatement();
    return {
      kind: 'grantRoles',
      roles,
      grantees,
      ...(grantor === undefined ? {} : { grantor }),
      adminOption,
      ...(catalog === undefined ? {} : { catalog }),
    };
  }

  private parseRevokeRoles(): RevokeRolesStatement {
    this.expectKeyword('REVOKE');
    let adminOptionOnly = false;
    if (this.consumeKeyword('ADMIN')) {
      this.expectKeyword('OPTION');
      this.expectKeyword('FOR');
      adminOptionOnly = true;
    }
    const roles = this.parseSecurityIdentifierList('Expected a role name');
    this.expectKeyword('FROM');
    const grantees = this.parseRoleGrantees();
    const grantor = this.consumeKeyword('GRANTED')
      ? (this.expectKeyword('BY'), this.parseRolePrincipal(true))
      : undefined;
    const catalog = this.consumeKeyword('IN')
      ? this.expectIdentifier('Expected a catalog name after IN').value
      : undefined;
    this.finishStandaloneStatement();
    return {
      kind: 'revokeRoles',
      roles,
      grantees,
      ...(grantor === undefined ? {} : { grantor }),
      adminOptionOnly,
      ...(catalog === undefined ? {} : { catalog }),
    };
  }

  private parseGrantPrivileges(): GrantPrivilegesStatement {
    this.expectKeyword('GRANT');
    const privileges = this.parseObjectPrivilegeList();
    this.expectKeyword('ON');
    const object = this.parsePrivilegeObject();
    this.expectKeyword('TO');
    const grantees = this.parseRoleGrantees();
    let grantOption = false;
    if (this.consumeKeyword('WITH')) {
      this.expectKeyword('GRANT');
      this.expectKeyword('OPTION');
      grantOption = true;
    }
    this.finishStandaloneStatement();
    return { kind: 'grantPrivileges', privileges, object, grantees, grantOption };
  }

  private parseRevokePrivileges(): RevokePrivilegesStatement {
    this.expectKeyword('REVOKE');
    let grantOptionOnly = false;
    if (this.consumeKeyword('GRANT')) {
      this.expectKeyword('OPTION');
      this.expectKeyword('FOR');
      grantOptionOnly = true;
    }
    const privileges = this.parseObjectPrivilegeList();
    this.expectKeyword('ON');
    const object = this.parsePrivilegeObject();
    this.expectKeyword('FROM');
    const grantees = this.parseRoleGrantees();
    this.finishStandaloneStatement();
    return { kind: 'revokePrivileges', privileges, object, grantees, grantOptionOnly };
  }

  private parseDenyPrivileges(): DenyPrivilegesStatement {
    this.expectKeyword('DENY');
    const privileges = this.parseObjectPrivilegeList();
    this.expectKeyword('ON');
    const object = this.parsePrivilegeObject();
    this.expectKeyword('TO');
    const grantees = this.parseRoleGrantees();
    this.finishStandaloneStatement();
    return { kind: 'denyPrivileges', privileges, object, grantees };
  }

  private parseObjectPrivilegeList(): readonly SqlObjectPrivilege[] {
    if (this.consumeKeyword('ALL')) {
      this.expectKeyword('PRIVILEGES');
      return ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];
    }
    const privileges: SqlObjectPrivilege[] = [];
    do {
      if (this.consumeKeyword('SELECT')) privileges.push('SELECT');
      else if (this.consumeKeyword('INSERT')) privileges.push('INSERT');
      else if (this.consumeKeyword('UPDATE')) privileges.push('UPDATE');
      else if (this.consumeKeyword('DELETE')) privileges.push('DELETE');
      else throw this.error('Expected SELECT, INSERT, UPDATE, DELETE, or ALL PRIVILEGES');
    } while (this.consumeSymbol(','));
    return [...new Set(privileges)];
  }

  private parsePrivilegeObject(): PrivilegeObjectSpecification {
    if (this.consumeKeyword('SCHEMA')) {
      const name = this.parseQualifiedName();
      if (name.length > 2) throw this.error('A schema name must have one or two parts');
      return { kind: 'schema', name };
    }
    this.consumeKeyword('TABLE');
    const name = this.parseQualifiedName();
    if (name.length > 3) throw this.error('A table name must have one, two, or three parts');
    return { kind: 'table', name };
  }

  private objectPrivilegeStatementFollows(objectMarker: 'ON', roleMarker: 'TO' | 'FROM'): boolean {
    for (let index = this.#index + 1; index < this.tokens.length; index++) {
      const token = this.tokens[index]!;
      if (token.kind !== 'identifier') continue;
      const keyword = token.value.toUpperCase();
      if (keyword === objectMarker) return true;
      if (keyword === roleMarker) return false;
    }
    return false;
  }

  private parseSetRole(): SetRoleStatement {
    this.expectKeyword('SET');
    this.expectKeyword('ROLE');
    let role: string | 'ALL' | 'NONE';
    if (this.consumeKeyword('ALL')) role = 'ALL';
    else if (this.consumeKeyword('NONE')) role = 'NONE';
    else role = this.expectIdentifier('Expected a role name, ALL, or NONE').value;
    const catalog = this.consumeKeyword('IN')
      ? this.expectIdentifier('Expected a catalog name after IN').value
      : undefined;
    this.finishStandaloneStatement();
    return { kind: 'setRole', role, ...(catalog === undefined ? {} : { catalog }) };
  }

  private parseRoleGrantees(): readonly Exclude<RolePrincipalSpecification, { readonly kind: 'currentUser' | 'currentRole' }>[] {
    const principals: Exclude<RolePrincipalSpecification, { readonly kind: 'currentUser' | 'currentRole' }>[] = [];
    do {
      const principal = this.parseRolePrincipal(false);
      if (principal.kind === 'currentUser' || principal.kind === 'currentRole') {
        throw this.error('A role grant target must be a user or role');
      }
      principals.push(principal);
    } while (this.consumeSymbol(','));
    return principals;
  }

  private parseRolePrincipal(allowCurrent: boolean): RolePrincipalSpecification {
    if (this.consumeKeyword('CURRENT_USER')) {
      if (!allowCurrent) throw this.error('CURRENT_USER is not valid here');
      return { kind: 'currentUser' };
    }
    if (this.consumeKeyword('CURRENT_ROLE')) {
      if (!allowCurrent) throw this.error('CURRENT_ROLE is not valid here');
      return { kind: 'currentRole' };
    }
    if (this.consumeKeyword('USER')) {
      return { kind: 'user', name: this.expectIdentifier('Expected a user name').value };
    }
    if (this.consumeKeyword('ROLE')) {
      return { kind: 'role', name: this.expectIdentifier('Expected a role name').value };
    }
    return { kind: 'user', name: this.expectIdentifier('Expected a user name').value };
  }

  private parseSecurityIdentifierList(message: string): readonly string[] {
    const values = [this.expectIdentifier(message).value];
    while (this.consumeSymbol(',')) values.push(this.expectIdentifier(message).value);
    return values;
  }

  private parseCreateFunction(): CreateFunctionStatement {
    const start = this.current().position;
    this.expectKeyword('CREATE');
    const replace = this.consumeKeyword('OR');
    if (replace) this.expectKeyword('REPLACE');
    this.expectKeyword('FUNCTION');
    const name = this.parseQualifiedName();
    if (name.length !== 3) {
      throw this.error('A catalog function name must include catalog, schema, and function');
    }
    const definition = this.parseFunctionDefinition(name.at(-1)!);
    if (definition.parameters.some((parameter) => parameter.name === undefined)) {
      throw this.error('Catalog function parameters must have names');
    }
    if (!hasTopLevelFunctionReturn(definition.body)) {
      throw this.error('Catalog SQL function must end with a RETURN statement');
    }
    this.finishStatement();
    return {
      kind: 'createFunction',
      name,
      replace,
      definition,
      createSql: this.source.slice(start).trim(),
    };
  }

  private parseDropFunction(): DropFunctionStatement {
    this.expectKeyword('DROP');
    this.expectKeyword('FUNCTION');
    const ifExists = this.consumeKeyword('IF') ? (this.expectKeyword('EXISTS'), true) : false;
    const name = this.parseQualifiedName();
    if (name.length !== 3) {
      throw this.error('A catalog function name must include catalog, schema, and function');
    }
    this.expectSymbol('(');
    const parameterTypes: TrinoType[] = [];
    if (!this.consumeSymbol(')')) {
      do {
        const first = this.current();
        const next = this.peekNext();
        const firstIsType = this.isCastTypeStart(first);
        const nextIsType = this.isCastTypeStart(next);
        const unnamedTypeEndsHere = next.kind === 'symbol' && [',', ')', '('].includes(next.value)
          || next.kind === 'identifier' && ['WITH', 'TO'].includes(next.value.toUpperCase());
        if (firstIsType && (unnamedTypeEndsHere || !nextIsType)) {
          parameterTypes.push(this.parseCastType());
        } else {
          this.expectIdentifier('Expected a function parameter name');
          parameterTypes.push(this.parseCastType());
        }
      } while (this.consumeSymbol(','));
      this.expectSymbol(')');
    }
    this.finishStatement();
    return { kind: 'dropFunction', name, parameterTypes, ifExists };
  }

  private parsePrepare(): PrepareStatement {
    this.expectKeyword('PREPARE');
    const name = this.expectIdentifier('Expected a prepared statement name').value;
    this.expectKeyword('FROM');
    const statement = this.source.slice(this.current().position).trim();
    if (statement.length === 0) throw this.error('PREPARE requires a statement after FROM');
    const parsed = parseStatement(replaceSqlParameterMarkers(statement, 'NULL'));
    if (parsed.kind === 'prepare' || parsed.kind === 'execute' || parsed.kind === 'executeImmediate'
      || parsed.kind === 'deallocatePrepare') {
      throw this.error('PREPARE requires a query or data statement');
    }
    this.#index = this.tokens.length - 1;
    return { kind: 'prepare', name, statement };
  }

  private parseExecute(): ExecuteStatement {
    this.expectKeyword('EXECUTE');
    const name = this.expectIdentifier('Expected a prepared statement name').value;
    const parameters = this.parseExecuteParameters();
    this.finishStandaloneStatement();
    return { kind: 'execute', name, parameters };
  }

  private parseExecuteImmediate(): ExecuteImmediateStatement {
    this.expectKeyword('EXECUTE');
    this.expectKeyword('IMMEDIATE');
    const statement = this.current();
    if (statement.kind !== 'string') {
      throw new SqlParseError('EXECUTE IMMEDIATE requires a string literal', statement.position);
    }
    this.advance();
    const parameters = this.parseExecuteParameters();
    this.finishStandaloneStatement();
    return { kind: 'executeImmediate', statement: statement.value, parameters };
  }

  private parseExecuteParameters(): string[] {
    const parameters: string[] = [];
    if (this.consumeKeyword('USING')) {
      do {
        const start = this.current().position;
        this.parseExpression();
        const last = this.tokens[this.#index - 1];
        if (last === undefined || last.kind === 'eof') throw this.error('Expected a value after USING');
        parameters.push(this.source.slice(start, tokenEndPosition(this.source, last)).trim());
      } while (this.consumeSymbol(','));
    }
    return parameters;
  }

  private parseDeallocatePrepare(): DeallocatePrepareStatement {
    this.expectKeyword('DEALLOCATE');
    this.expectKeyword('PREPARE');
    const name = this.expectIdentifier('Expected a prepared statement name').value;
    this.finishStandaloneStatement();
    return { kind: 'deallocatePrepare', name };
  }

  private parseUse(): UseStatement {
    this.expectKeyword('USE');
    const first = this.expectIdentifier('Expected a schema or catalog name after USE').value;
    if (!this.consumeSymbol('.')) {
      this.finishStandaloneStatement();
      return { kind: 'use', schema: first };
    }
    const schema = this.expectIdentifier('Expected a schema name after the catalog separator').value;
    if (this.consumeSymbol('.')) throw this.error('USE accepts a schema or catalog.schema name');
    this.finishStandaloneStatement();
    return { kind: 'use', catalog: first, schema };
  }

  private parseSetSession(): SetSessionStatement {
    this.expectKeyword('SET');
    this.expectKeyword('SESSION');
    const first = this.expectIdentifier('Expected a session property name').value;
    const name = this.consumeSymbol('.')
      ? `${first}.${this.expectIdentifier('Expected a catalog session property name').value}`
      : first;
    this.expectSymbol('=');
    const expression = this.parseExpression();
    this.finishStandaloneStatement();
    return { kind: 'setSession', name, expression };
  }

  private parseSetSessionAuthorization(): SetSessionAuthorizationStatement {
    this.expectKeyword('SET');
    this.expectKeyword('SESSION');
    this.expectKeyword('AUTHORIZATION');
    const user = this.current().kind === 'string'
      ? this.advance().value
      : this.expectIdentifier('Expected a user name after SET SESSION AUTHORIZATION').value;
    this.finishStandaloneStatement();
    return { kind: 'setSessionAuthorization', user };
  }

  private parseSetTimeZone(): SetTimeZoneStatement {
    this.expectKeyword('SET');
    this.expectKeyword('TIME');
    this.expectKeyword('ZONE');
    const expression = this.consumeKeyword('LOCAL') ? undefined : this.parseExpression();
    this.finishStandaloneStatement();
    return { kind: 'setTimeZone', ...(expression === undefined ? {} : { expression }) };
  }

  private parseResetSession(): ResetSessionStatement {
    this.expectKeyword('RESET');
    this.expectKeyword('SESSION');
    const first = this.expectIdentifier('Expected a session property name');
    const name = this.consumeSymbol('.')
      ? `${first.value}.${this.expectIdentifier('Expected a catalog session property name').value}`
      : first.value;
    this.finishStandaloneStatement();
    return { kind: 'resetSession', name };
  }

  private parseResetSessionAuthorization(): ResetSessionAuthorizationStatement {
    this.expectKeyword('RESET');
    this.expectKeyword('SESSION');
    this.expectKeyword('AUTHORIZATION');
    this.finishStandaloneStatement();
    return { kind: 'resetSessionAuthorization' };
  }

  private parseSetPath(): SetPathStatement {
    this.expectKeyword('SET');
    this.expectKeyword('PATH');
    const start = this.current().position;
    const path: SqlPathElement[] = [];
    do {
      const parts = this.parseQualifiedName();
      if (parts.length === 1) path.push({ schema: parts[0]! });
      else if (parts.length === 2) path.push({ catalog: parts[0]!, schema: parts[1]! });
      else throw this.error('A path element must be a schema or catalog.schema');
    } while (this.consumeSymbol(','));
    const last = this.tokens[this.#index - 1];
    if (last === undefined || last.kind === 'eof') throw this.error('SET PATH requires at least one path element');
    const rawPath = this.source.slice(start, tokenEndPosition(this.source, last)).trim();
    this.finishStandaloneStatement();
    return { kind: 'setPath', path, rawPath };
  }

  private parseStartTransaction(): StartTransactionStatement {
    this.expectKeyword('START');
    this.expectKeyword('TRANSACTION');
    let readOnly = false;
    let hasReadMode = false;
    let isolationLevel: StartTransactionStatement['isolationLevel'];
    let hasIsolationLevel = false;
    while (!this.at('eof') && !this.isSymbol(';')) {
      if (this.consumeKeyword('ISOLATION')) {
        if (hasIsolationLevel) throw this.error('ISOLATION LEVEL can only be specified once');
        this.expectKeyword('LEVEL');
        if (this.consumeKeyword('READ')) {
          if (this.consumeKeyword('UNCOMMITTED')) isolationLevel = 'READ UNCOMMITTED';
          else if (this.consumeKeyword('COMMITTED')) isolationLevel = 'READ COMMITTED';
          else throw this.error('Expected UNCOMMITTED or COMMITTED after ISOLATION LEVEL READ');
        } else if (this.consumeKeyword('REPEATABLE')) {
          this.expectKeyword('READ');
          isolationLevel = 'REPEATABLE READ';
        } else if (this.consumeKeyword('SERIALIZABLE')) {
          isolationLevel = 'SERIALIZABLE';
        } else {
          throw this.error('Unsupported transaction isolation level');
        }
        hasIsolationLevel = true;
      } else if (this.consumeKeyword('READ')) {
        if (hasReadMode) throw this.error('READ mode can only be specified once');
        if (this.consumeKeyword('ONLY')) readOnly = true;
        else if (this.consumeKeyword('WRITE')) readOnly = false;
        else throw this.error('Expected ONLY or WRITE after READ');
        hasReadMode = true;
      } else {
        throw this.error(`Unexpected transaction mode ${this.current().value}`);
      }
      if (!this.consumeSymbol(',')) break;
      if (this.at('eof') || this.isSymbol(';')) throw this.error('Expected a transaction mode after comma');
    }
    this.finishStandaloneStatement();
    return {
      kind: 'startTransaction',
      readOnly,
      ...(isolationLevel === undefined ? {} : { isolationLevel }),
    };
  }

  private parseCommit(): CommitStatement {
    this.expectKeyword('COMMIT');
    this.consumeKeyword('WORK');
    this.finishStandaloneStatement();
    return { kind: 'commit' };
  }

  private parseRollback(): RollbackStatement {
    this.expectKeyword('ROLLBACK');
    this.consumeKeyword('WORK');
    this.finishStandaloneStatement();
    return { kind: 'rollback' };
  }

  private finishStandaloneStatement(): void {
    this.consumeSymbol(';');
    if (!this.at('eof')) throw this.error(`Unexpected token ${this.current().value}`);
  }

  private parseExplain(): ExplainStatement | ExplainAnalyzeStatement {
    this.expectKeyword('EXPLAIN');
    if (this.consumeKeyword('ANALYZE')) {
      const verbose = this.consumeKeyword('VERBOSE');
      if (this.at('eof')) throw this.error('Expected a statement after EXPLAIN ANALYZE');
      const start = this.current().position;
      const statement = this.parseStatement();
      if (statement.kind === 'explainAnalyze') throw this.error('Nested EXPLAIN ANALYZE statements are not supported');
      return {
        kind: 'explainAnalyze',
        statement,
        statementSql: this.source.slice(start).trim(),
        verbose,
      } satisfies ExplainAnalyzeStatement;
    }
    let type: ExplainStatement['type'] = 'DISTRIBUTED';
    let format: ExplainStatement['format'] = 'TEXT';
    let hasType = false;
    let hasFormat = false;
    if (this.consumeSymbol('(')) {
      if (this.isSymbol(')')) throw this.error('EXPLAIN options cannot be empty');
      do {
        if (this.consumeKeyword('TYPE')) {
          if (hasType) throw this.error('EXPLAIN TYPE can only be specified once');
          const value = this.expectIdentifier('Expected an EXPLAIN type').value.toUpperCase();
          if (value !== 'LOGICAL' && value !== 'DISTRIBUTED' && value !== 'VALIDATE' && value !== 'IO') {
            throw this.error(`Unsupported EXPLAIN type ${value}`);
          }
          type = value;
          hasType = true;
        } else if (this.consumeKeyword('FORMAT')) {
          if (hasFormat) throw this.error('EXPLAIN FORMAT can only be specified once');
          const value = this.expectIdentifier('Expected an EXPLAIN format').value.toUpperCase();
          if (value !== 'TEXT' && value !== 'GRAPHVIZ' && value !== 'JSON') {
            throw this.error(`Unsupported EXPLAIN format ${value}`);
          }
          format = value;
          hasFormat = true;
        } else {
          throw this.error('Expected TYPE or FORMAT in EXPLAIN options');
        }
      } while (this.consumeSymbol(','));
      this.expectSymbol(')');
    }
    return { kind: 'explain', query: this.parse(), type, format };
  }

  parse(): QueryStatement {
    const sessionProperties = this.parseWithSessionProperties();
    const withFunctions = this.parseWithFunctions();
    const withClause = this.parseWithQueries();
    const query = this.parseSetExpression(0);
    let orderBy: QueryStatement['orderBy'];
    let offset: number | undefined;
    let limit: number | undefined;
    let fetch: QueryStatement['fetch'];
    if (this.consumeKeyword('ORDER')) {
      this.expectKeyword('BY');
      orderBy = this.parseOrderBy();
    }
    if (this.consumeKeyword('OFFSET')) {
      offset = this.parseIntegerCount('OFFSET', true);
      this.consumeKeyword('ROW') || this.consumeKeyword('ROWS');
    }
    if (this.consumeKeyword('LIMIT')) {
      if (!this.consumeKeyword('ALL')) limit = this.parseLimit();
    } else if (this.consumeKeyword('FETCH')) {
      fetch = this.parseFetch();
    }
    this.consumeSymbol(';');
    if (!this.at('eof')) throw this.error(`Unexpected token ${this.current().value}`);
    return {
      kind: 'query',
      ...(sessionProperties === undefined ? {} : { sessionProperties }),
      ...(withFunctions === undefined ? {} : { withFunctions }),
      ...(withClause === undefined ? {} : {
        withQueries: withClause.queries,
        ...(withClause.recursive ? { withRecursive: true } : {}),
      }),
      query,
      ...(orderBy === undefined ? {} : { orderBy }),
      ...(offset === undefined ? {} : { offset }),
      ...(limit === undefined ? {} : { limit }),
      ...(fetch === undefined ? {} : { fetch }),
    };
  }

  private parseCreateTable(): CreateTableStatement {
    this.expectKeyword('CREATE');
    const replace = this.consumeKeyword('OR');
    if (replace) this.expectKeyword('REPLACE');
    this.expectKeyword('TABLE');
    const ifNotExists = this.consumeKeyword('IF');
    if (ifNotExists) {
      this.expectKeyword('NOT');
      this.expectKeyword('EXISTS');
    }
    if (replace && ifNotExists) {
      throw this.error('OR REPLACE and IF NOT EXISTS cannot be used together');
    }
    const name = this.parseQualifiedName();
    let columns: CreateTableStatement['columns'];
    const properties: { name: string; value: Expression }[] = [];
    if (this.consumeSymbol('(')) {
      const definitions: NonNullable<CreateTableStatement['columns']>[number][] = [];
      do {
        const columnName = this.expectIdentifier('Expected a column name').value;
        const type = this.parseCastType();
        let nullable = true;
        if (this.consumeKeyword('NOT')) {
          this.expectKeyword('NULL');
          nullable = false;
        } else {
          this.consumeKeyword('NULL');
        }
        definitions.push({ name: columnName, type, nullable });
      } while (this.consumeSymbol(','));
      this.expectSymbol(')');
      columns = definitions;
    }
    if (this.consumeKeyword('WITH')) {
      this.expectSymbol('(');
      do {
        const propertyName = this.expectIdentifier('Expected a table property name').value;
        this.expectSymbol('=');
        properties.push({ name: propertyName, value: this.parseExpression() });
      } while (this.consumeSymbol(','));
      this.expectSymbol(')');
    }
    const query = this.consumeKeyword('AS') ? this.parse() : undefined;
    if (columns === undefined && query === undefined) {
      throw this.error('CREATE TABLE requires column definitions or AS query');
    }
    if (columns !== undefined && query !== undefined) {
      throw this.error('CREATE TABLE cannot use column definitions with AS query');
    }
    if (query === undefined) this.finishStatement();
    return {
      kind: 'createTable',
      name,
      ifNotExists,
      replace,
      ...(columns === undefined ? {} : { columns }),
      ...(properties.length === 0 ? {} : { properties }),
      ...(query === undefined ? {} : { query }),
    };
  }

  private parseCreateView(): CreateViewStatement {
    this.expectKeyword('CREATE');
    const replace = this.consumeKeyword('OR');
    if (replace) this.expectKeyword('REPLACE');
    this.expectKeyword('VIEW');
    const ifNotExists = this.consumeKeyword('IF');
    if (ifNotExists) {
      this.expectKeyword('NOT');
      this.expectKeyword('EXISTS');
    }
    if (replace && ifNotExists) throw this.error('OR REPLACE and IF NOT EXISTS cannot be used together');
    const name = this.parseQualifiedName();
    this.expectKeyword('AS');
    const queryStart = this.current().position;
    const query = this.parse();
    const queryText = this.source.slice(queryStart).trim().replace(/;\s*$/, '');
    return { kind: 'createView', name, ifNotExists, replace, query, queryText };
  }

  private parseCreateMaterializedView(): CreateMaterializedViewStatement {
    const start = this.current().position;
    this.expectKeyword('CREATE');
    const replace = this.consumeKeyword('OR');
    if (replace) this.expectKeyword('REPLACE');
    this.expectKeyword('MATERIALIZED');
    this.expectKeyword('VIEW');
    const ifNotExists = this.consumeKeyword('IF');
    if (ifNotExists) {
      this.expectKeyword('NOT');
      this.expectKeyword('EXISTS');
    }
    if (replace && ifNotExists) throw this.error('OR REPLACE and IF NOT EXISTS cannot be used together');
    const name = this.parseQualifiedName();
    let gracePeriod: Expression | undefined;
    if (this.consumeKeyword('GRACE')) {
      this.expectKeyword('PERIOD');
      gracePeriod = this.parseExpression();
    }
    let staleBehavior: CreateMaterializedViewStatement['staleBehavior'];
    if (this.consumeKeyword('WHEN')) {
      this.expectKeyword('STALE');
      if (this.consumeKeyword('INLINE')) staleBehavior = 'INLINE';
      else {
        this.expectKeyword('FAIL');
        staleBehavior = 'FAIL';
      }
    }
    let comment: string | undefined;
    if (this.consumeKeyword('COMMENT')) {
      if (this.current().kind !== 'string') throw this.error('Expected a comment string after COMMENT');
      comment = this.advance().value;
    }
    const properties: { name: string; value: Expression }[] = [];
    if (this.consumeKeyword('WITH')) {
      this.expectSymbol('(');
      do {
        const propertyName = this.expectIdentifier('Expected a materialized view property name').value;
        this.expectSymbol('=');
        properties.push({ name: propertyName, value: this.parseExpression() });
      } while (this.consumeSymbol(','));
      this.expectSymbol(')');
    }
    this.expectKeyword('AS');
    const queryStart = this.current().position;
    const query = this.parse();
    const queryText = this.source.slice(queryStart).trim().replace(/;\s*$/, '');
    return {
      kind: 'createMaterializedView',
      name,
      replace,
      ifNotExists,
      ...(gracePeriod === undefined ? {} : { gracePeriod }),
      ...(staleBehavior === undefined ? {} : { staleBehavior }),
      ...(comment === undefined ? {} : { comment }),
      properties,
      query,
      queryText,
      createSql: this.source.slice(start).trim(),
    };
  }

  private parseCreateSchema(): CreateSchemaStatement {
    this.expectKeyword('CREATE');
    this.expectKeyword('SCHEMA');
    const ifNotExists = this.consumeKeyword('IF');
    if (ifNotExists) {
      this.expectKeyword('NOT');
      this.expectKeyword('EXISTS');
    }
    const name = this.parseQualifiedName();
    if (name.length > 2) throw this.error('A schema name must have one or two parts');
    let authorization: CreateSchemaStatement['authorization'];
    if (this.consumeKeyword('AUTHORIZATION')) {
      const principal = this.parseRolePrincipal(false);
      if (principal.kind === 'currentUser' || principal.kind === 'currentRole') {
        throw this.error('A schema owner must be a user or role');
      }
      authorization = principal;
    }
    const properties: { name: string; value: Expression }[] = [];
    if (this.consumeKeyword('WITH')) {
      this.expectSymbol('(');
      do {
        const propertyName = this.expectIdentifier('Expected a schema property name').value;
        this.expectSymbol('=');
        properties.push({ name: propertyName, value: this.parseExpression() });
      } while (this.consumeSymbol(','));
      this.expectSymbol(')');
    }
    this.finishStatement();
    return {
      kind: 'createSchema',
      name,
      ifNotExists,
      ...(authorization === undefined ? {} : { authorization }),
      properties,
    };
  }

  private parseCreateBranch(): CreateBranchStatement {
    this.expectKeyword('CREATE');
    const replace = this.consumeKeyword('OR');
    if (replace) this.expectKeyword('REPLACE');
    this.expectKeyword('BRANCH');
    const ifNotExists = this.consumeKeyword('IF');
    if (ifNotExists) {
      this.expectKeyword('NOT');
      this.expectKeyword('EXISTS');
    }
    if (replace && ifNotExists) {
      throw this.error('OR REPLACE and IF NOT EXISTS cannot be used together');
    }
    const name = this.expectIdentifier('Expected a branch name').value;
    const properties: CreateBranchStatement['properties'][number][] = [];
    if (this.consumeKeyword('WITH')) {
      this.expectSymbol('(');
      do {
        const propertyName = this.expectIdentifier('Expected a branch property name').value;
        this.expectSymbol('=');
        properties.push({ name: propertyName, value: this.parseExpression() });
      } while (this.consumeSymbol(','));
      this.expectSymbol(')');
    }
    this.expectKeyword('IN');
    this.expectKeyword('TABLE');
    const table = this.parseQualifiedName();
    if (table.length > 3) throw this.error('A table name must have one, two, or three parts');
    const sourceBranch = this.consumeKeyword('FROM')
      ? this.expectIdentifier('Expected a source branch name after FROM').value
      : undefined;
    this.finishStatement();
    return {
      kind: 'createBranch',
      name,
      table,
      replace,
      ifNotExists,
      properties,
      ...(sourceBranch === undefined ? {} : { sourceBranch }),
    };
  }

  private parseInsert(): InsertStatement {
    this.expectKeyword('INSERT');
    this.expectKeyword('INTO');
    const name = this.parseQualifiedName();
    const branch = this.parseOptionalWriteBranch();
    const columns = this.isSymbol('(') ? this.parseIdentifierList() : undefined;
    const source = this.parse();
    return {
      kind: 'insert',
      name,
      ...(branch === undefined ? {} : { branch }),
      ...(columns === undefined ? {} : { columns }),
      source,
    };
  }

  private parseUpdate(): UpdateStatement {
    this.expectKeyword('UPDATE');
    const name = this.parseQualifiedName();
    const branch = this.parseOptionalWriteBranch();
    this.expectKeyword('SET');
    const parenthesized = this.consumeSymbol('(');
    const assignments: UpdateStatement['assignments'][number][] = [];
    do {
      const column = this.expectIdentifier('Expected a column name in UPDATE assignment').value;
      this.expectSymbol('=');
      assignments.push({ column, expression: this.parseExpression() });
    } while (this.consumeSymbol(','));
    if (parenthesized) this.expectSymbol(')');
    const where = this.consumeKeyword('WHERE') ? this.parseExpression() : undefined;
    this.finishStatement();
    return {
      kind: 'update',
      name,
      ...(branch === undefined ? {} : { branch }),
      assignments,
      ...(where === undefined ? {} : { where }),
    };
  }

  private parseDelete(): DeleteStatement {
    this.expectKeyword('DELETE');
    this.expectKeyword('FROM');
    const name = this.parseQualifiedName();
    const branch = this.parseOptionalWriteBranch();
    const where = this.consumeKeyword('WHERE') ? this.parseExpression() : undefined;
    this.finishStatement();
    return {
      kind: 'delete',
      name,
      ...(branch === undefined ? {} : { branch }),
      ...(where === undefined ? {} : { where }),
    };
  }

  private parseTruncate(): TruncateStatement {
    this.expectKeyword('TRUNCATE');
    this.expectKeyword('TABLE');
    const name = this.parseQualifiedName();
    if (name.length > 3) throw this.error('A table name must have one, two, or three parts');
    this.finishStatement();
    return { kind: 'truncate', name };
  }

  private parseMerge(): MergeStatement {
    this.expectKeyword('MERGE');
    this.expectKeyword('INTO');
    const name = this.parseQualifiedName();
    const branch = this.parseOptionalWriteBranch();
    const targetAlias = this.parseTableAlias();
    this.expectKeyword('USING');

    let source: QueryStatement;
    let sourceAlias: string | undefined;
    if (this.parenthesizedQueryStarts()) {
      source = this.parseParenthesizedQuery();
      sourceAlias = this.parseTableAlias();
    } else {
      const sourceName = this.parseQualifiedName();
      sourceAlias = this.parseTableAlias() ?? sourceName.at(-1);
      source = {
        kind: 'query',
        query: {
          kind: 'select',
          distinct: false,
          items: [{ expression: { kind: 'star' } }],
          from: { kind: 'table', parts: sourceName },
        },
      };
    }
    const sourceColumnAliases = this.isSymbol('(') ? this.parseIdentifierList() : undefined;
    if (sourceColumnAliases !== undefined) {
      if (sourceAlias === undefined) throw this.error('MERGE source column aliases require a relation alias');
      source = {
        kind: 'query',
        query: {
          kind: 'select',
          distinct: false,
          items: [{ expression: { kind: 'star' } }],
          from: { kind: 'subquery', query: source, alias: sourceAlias, columnAliases: sourceColumnAliases },
        },
      };
    }

    this.expectKeyword('ON');
    const condition = this.parseExpression();
    const clauses: MergeWhenClause[] = [];
    while (this.consumeKeyword('WHEN')) {
      const match = this.consumeKeyword('MATCHED')
        ? 'MATCHED'
        : (this.expectKeyword('NOT'), this.expectKeyword('MATCHED'), 'NOT MATCHED');
      const whenCondition = this.consumeKeyword('AND') ? this.parseExpression() : undefined;
      this.expectKeyword('THEN');

      let action: MergeWhenClause['action'];
      if (this.consumeKeyword('DELETE')) {
        action = { kind: 'delete' };
      } else if (this.consumeKeyword('UPDATE')) {
        this.expectKeyword('SET');
        const parenthesized = this.consumeSymbol('(');
        const assignments: UpdateStatement['assignments'][number][] = [];
        do {
          const column = this.expectIdentifier('Expected a column name in MERGE UPDATE assignment').value;
          this.expectSymbol('=');
          assignments.push({ column, expression: this.parseExpression() });
        } while (this.consumeSymbol(','));
        if (parenthesized) this.expectSymbol(')');
        action = { kind: 'update', assignments };
      } else if (this.consumeKeyword('INSERT')) {
        const columns = this.isSymbol('(') ? this.parseIdentifierList() : undefined;
        this.expectKeyword('VALUES');
        this.expectSymbol('(');
        const values = this.parseExpressionList();
        this.expectSymbol(')');
        action = {
          kind: 'insert',
          ...(columns === undefined ? {} : { columns }),
          values,
        };
      } else {
        throw this.error('Expected DELETE, UPDATE, or INSERT after MERGE THEN');
      }
      clauses.push({
        match,
        ...(whenCondition === undefined ? {} : { condition: whenCondition }),
        action,
      });
    }
    if (clauses.length === 0) throw this.error('MERGE requires at least one WHEN clause');
    this.finishStatement();
    return {
      kind: 'merge',
      name,
      ...(branch === undefined ? {} : { branch }),
      ...(targetAlias === undefined ? {} : { targetAlias }),
      source,
      ...(sourceAlias === undefined ? {} : { sourceAlias }),
      condition,
      clauses,
    };
  }

  private parseDropSchema(): DropSchemaStatement {
    this.expectKeyword('DROP');
    this.expectKeyword('SCHEMA');
    const ifExists = this.consumeKeyword('IF');
    if (ifExists) {
      this.expectKeyword('EXISTS');
    }
    const name = this.parseQualifiedName();
    if (name.length > 2) throw this.error('A schema name must have one or two parts');
    const behavior = this.consumeKeyword('CASCADE') ? 'CASCADE' : (this.consumeKeyword('RESTRICT'), 'RESTRICT');
    this.finishStatement();
    return { kind: 'dropSchema', name, ifExists, behavior };
  }

  private parseDropTable(): DropTableStatement {
    this.expectKeyword('DROP');
    this.expectKeyword('TABLE');
    const ifExists = this.consumeKeyword('IF');
    if (ifExists) this.expectKeyword('EXISTS');
    const name = this.parseQualifiedName();
    this.finishStatement();
    return { kind: 'dropTable', name, ifExists };
  }

  private parseDropBranch(): DropBranchStatement {
    this.expectKeyword('DROP');
    this.expectKeyword('BRANCH');
    const ifExists = this.consumeKeyword('IF');
    if (ifExists) this.expectKeyword('EXISTS');
    const name = this.expectIdentifier('Expected a branch name').value;
    this.expectKeyword('IN');
    this.expectKeyword('TABLE');
    const table = this.parseQualifiedName();
    if (table.length > 3) throw this.error('A table name must have one, two, or three parts');
    this.finishStatement();
    return { kind: 'dropBranch', name, table, ifExists };
  }

  private parseDropView(): DropViewStatement {
    this.expectKeyword('DROP');
    this.expectKeyword('VIEW');
    const ifExists = this.consumeKeyword('IF');
    if (ifExists) this.expectKeyword('EXISTS');
    const name = this.parseQualifiedName();
    this.finishStatement();
    return { kind: 'dropView', name, ifExists };
  }

  private parseDropMaterializedView(): DropMaterializedViewStatement {
    this.expectKeyword('DROP');
    this.expectKeyword('MATERIALIZED');
    this.expectKeyword('VIEW');
    const ifExists = this.consumeKeyword('IF');
    if (ifExists) this.expectKeyword('EXISTS');
    const name = this.parseQualifiedName();
    this.finishStandaloneStatement();
    return { kind: 'dropMaterializedView', name, ifExists };
  }

  private parseAlterSchema(): AlterSchemaStatement {
    this.expectKeyword('ALTER');
    this.expectKeyword('SCHEMA');
    const name = this.parseQualifiedName();
    if (name.length > 2) throw this.error('A schema name must have one or two parts');
    let operation: AlterSchemaStatement['operation'];
    if (this.consumeKeyword('RENAME')) {
      this.expectKeyword('TO');
      const newName = this.expectIdentifier('Expected a new schema name after RENAME TO').value;
      operation = { kind: 'rename', newName };
    } else {
      this.expectKeyword('SET');
      this.expectKeyword('AUTHORIZATION');
      const principal = this.parseRolePrincipal(false);
      if (principal.kind === 'currentUser' || principal.kind === 'currentRole') {
        throw this.error('A schema owner must be a user or role');
      }
      operation = { kind: 'setAuthorization', principal };
    }
    this.finishStandaloneStatement();
    return { kind: 'alterSchema', name, operation };
  }

  private parseAlterBranch(): AlterBranchStatement {
    this.expectKeyword('ALTER');
    this.expectKeyword('BRANCH');
    const name = this.expectIdentifier('Expected a branch name').value;
    this.expectKeyword('IN');
    this.expectKeyword('TABLE');
    const table = this.parseQualifiedName();
    if (table.length > 3) throw this.error('A table name must have one, two, or three parts');
    this.expectKeyword('FAST');
    this.expectKeyword('FORWARD');
    this.expectKeyword('TO');
    const targetBranch = this.expectIdentifier('Expected a target branch name after FAST FORWARD TO').value;
    this.finishStatement();
    return { kind: 'alterBranch', name, table, targetBranch };
  }

  private parseAlterView(): AlterViewStatement {
    this.expectKeyword('ALTER');
    this.expectKeyword('VIEW');
    const name = this.parseQualifiedName();
    this.expectKeyword('RENAME');
    this.expectKeyword('TO');
    const newName = this.parseQualifiedName();
    this.finishStandaloneStatement();
    return { kind: 'alterView', name, newName };
  }

  private parseAlterMaterializedView(): AlterMaterializedViewStatement {
    this.expectKeyword('ALTER');
    this.expectKeyword('MATERIALIZED');
    this.expectKeyword('VIEW');
    const ifExists = this.consumeKeyword('IF');
    if (ifExists) this.expectKeyword('EXISTS');
    const name = this.parseQualifiedName();
    let operation: AlterMaterializedViewStatement['operation'];
    if (this.consumeKeyword('RENAME')) {
      this.expectKeyword('TO');
      operation = { kind: 'rename', newName: this.parseQualifiedName(), ifExists };
    } else {
      if (ifExists) throw this.error('IF EXISTS is only supported for materialized view renaming');
      if (this.consumeKeyword('SET')) {
        if (this.consumeKeyword('PROPERTIES')) {
          const properties: MaterializedViewPropertyAssignment[] = [];
          do {
            const propertyName = this.expectIdentifier('Expected a materialized view property name').value;
            this.expectSymbol('=');
            if (this.consumeKeyword('DEFAULT')) properties.push({ name: propertyName, isDefault: true });
            else properties.push({ name: propertyName, value: this.parseExpression() });
          } while (this.consumeSymbol(','));
          operation = { kind: 'setProperties', properties };
        } else {
          this.expectKeyword('AUTHORIZATION');
          const principal = this.parseRolePrincipal(false);
          if (principal.kind === 'currentUser' || principal.kind === 'currentRole') {
            throw this.error('A materialized view owner must be a user or role');
          }
          operation = { kind: 'setAuthorization', principal };
        }
      } else if (this.consumeKeyword('EXECUTE')) {
        const procedure = this.expectIdentifier('Expected a materialized view procedure name').value;
        const parsedArguments: { name?: string; expression: Expression }[] = [];
        let hasNamedArguments = false;
        let hasPositionalArguments = false;
        if (this.consumeSymbol('(')) {
          if (!this.consumeSymbol(')')) {
            do {
              let argumentName: string | undefined;
              if ((this.current().kind === 'identifier' || this.current().kind === 'quotedIdentifier')
                && this.peekNext().kind === 'symbol' && this.peekNext().value === '=>') {
                argumentName = this.advance().value;
                this.expectSymbol('=>');
                hasNamedArguments = true;
              } else {
                hasPositionalArguments = true;
              }
              parsedArguments.push({
                ...(argumentName === undefined ? {} : { name: argumentName }),
                expression: this.parseExpression(),
              });
            } while (this.consumeSymbol(','));
            this.expectSymbol(')');
          }
        }
        if (hasNamedArguments && hasPositionalArguments) {
          throw this.error('Named and positional procedure arguments cannot be mixed');
        }
        const where = this.consumeKeyword('WHERE') ? this.parseExpression() : undefined;
        operation = {
          kind: 'execute',
          procedure,
          arguments: parsedArguments,
          ...(where === undefined ? {} : { where }),
        };
      } else {
        throw this.error('Expected RENAME, SET PROPERTIES, SET AUTHORIZATION, or EXECUTE after ALTER MATERIALIZED VIEW');
      }
    }
    this.finishStandaloneStatement();
    return { kind: 'alterMaterializedView', name, operation };
  }

  private parseAlterTable(): AlterTableStatement {
    this.expectKeyword('ALTER');
    this.expectKeyword('TABLE');
    const ifExists = this.consumeKeyword('IF');
    if (ifExists) this.expectKeyword('EXISTS');
    const name = this.parseQualifiedName();
    let operation: AlterTableOperation;
    if (this.consumeKeyword('RENAME')) {
      if (this.consumeKeyword('COLUMN')) {
        const ifColumnExists = this.consumeKeyword('IF');
        if (ifColumnExists) this.expectKeyword('EXISTS');
        const column = this.expectIdentifier('Expected a column name after RENAME COLUMN').value;
        this.expectKeyword('TO');
        const newName = this.expectIdentifier('Expected a new column name after TO').value;
        operation = { kind: 'renameColumn', column, newName, ifExists: ifColumnExists };
      } else {
        this.expectKeyword('TO');
        operation = { kind: 'renameTable', newName: this.parseQualifiedName() };
      }
    } else if (this.consumeKeyword('ADD')) {
      this.consumeKeyword('COLUMN');
      const ifNotExists = this.consumeKeyword('IF');
      if (ifNotExists) {
        this.expectKeyword('NOT');
        this.expectKeyword('EXISTS');
      }
      const columnName = this.expectIdentifier('Expected a column name after ADD COLUMN').value;
      const type = this.parseCastType();
      const defaultValue = this.consumeKeyword('DEFAULT') ? this.parseExpression() : undefined;
      let nullable = true;
      if (this.consumeKeyword('NOT')) {
        this.expectKeyword('NULL');
        nullable = false;
      } else {
        this.consumeKeyword('NULL');
      }
      let position: Extract<AlterTableOperation, { kind: 'addColumn' }>['position'];
      if (this.consumeKeyword('FIRST')) position = { kind: 'FIRST' };
      else if (this.consumeKeyword('LAST')) position = { kind: 'LAST' };
      else if (this.consumeKeyword('AFTER')) {
        position = { kind: 'AFTER', column: this.expectIdentifier('Expected a column name after AFTER').value };
      }
      operation = {
        kind: 'addColumn',
        column: { name: columnName, type, nullable },
        ifNotExists,
        ...(defaultValue === undefined ? {} : { defaultValue }),
        ...(position === undefined ? {} : { position }),
      };
    } else if (this.consumeKeyword('DROP')) {
      this.expectKeyword('COLUMN');
      const ifColumnExists = this.consumeKeyword('IF');
      if (ifColumnExists) this.expectKeyword('EXISTS');
      const column = this.expectIdentifier('Expected a column name after DROP COLUMN').value;
      operation = { kind: 'dropColumn', column, ifExists: ifColumnExists };
    } else {
      throw this.error('Expected RENAME, ADD COLUMN, or DROP COLUMN after ALTER TABLE');
    }
    this.finishStatement();
    return { kind: 'alterTable', name, ifExists, operation };
  }

  private parseShow(): ShowCatalogsStatement | ShowSchemasStatement | ShowTablesStatement | ShowBranchesStatement | ShowColumnsStatement
    | ShowStatsStatement
    | ShowSessionStatement | ShowFunctionsStatement | ShowCreateStatement | ShowRolesStatement | ShowRoleGrantsStatement
    | ShowGrantsStatement {
    this.expectKeyword('SHOW');
    if (this.consumeKeyword('GRANTS')) {
      const object = this.consumeKeyword('ON') ? this.parsePrivilegeObject() : undefined;
      this.finishStatement();
      return { kind: 'showGrants', ...(object === undefined ? {} : { object }) };
    }
    if (this.consumeKeyword('BRANCHES')) {
      if (!this.consumeKeyword('FROM')) this.expectKeyword('IN');
      this.expectKeyword('TABLE');
      const table = this.parseQualifiedName();
      if (table.length > 3) throw this.error('A table name must have one, two, or three parts');
      this.finishStatement();
      return { kind: 'showBranches', table };
    }
    if (this.consumeKeyword('ROLES')) {
      const catalog = this.consumeKeyword('FROM')
        ? this.expectIdentifier('Expected a catalog name after FROM').value
        : undefined;
      this.finishStatement();
      return { kind: 'showRoles', ...(catalog === undefined ? {} : { catalog }) };
    }
    if (this.consumeKeyword('ROLE')) {
      this.expectKeyword('GRANTS');
      const catalog = this.consumeKeyword('FROM')
        ? this.expectIdentifier('Expected a catalog name after FROM').value
        : undefined;
      this.finishStatement();
      return { kind: 'showRoleGrants', ...(catalog === undefined ? {} : { catalog }) };
    }
    if (this.consumeKeyword('STATS')) {
      this.expectKeyword('FOR');
      let relation: ShowStatsStatement['relation'];
      if (this.isSymbol('(')) {
        this.advance();
        relation = { kind: 'query', query: this.parseQueryUntilClosingParenthesis() };
      } else {
        const name = this.parseQualifiedName();
        if (name.length > 3) throw this.error('A table name must have one, two, or three parts');
        relation = { kind: 'table', name };
      }
      this.finishStatement();
      return { kind: 'showStats', relation };
    }
    if (this.consumeKeyword('CREATE')) {
      let kind: ShowCreateStatement['kind'];
      if (this.consumeKeyword('TABLE')) kind = 'showCreateTable';
      else if (this.consumeKeyword('VIEW')) kind = 'showCreateView';
      else if (this.consumeKeyword('MATERIALIZED')) {
        this.expectKeyword('VIEW');
        kind = 'showCreateMaterializedView';
      }
      else if (this.consumeKeyword('SCHEMA')) kind = 'showCreateSchema';
      else if (this.consumeKeyword('FUNCTION')) kind = 'showCreateFunction';
      else throw this.error('Expected TABLE, VIEW, MATERIALIZED VIEW, SCHEMA, or FUNCTION after SHOW CREATE');
      const name = this.parseQualifiedName();
      const maximumParts = kind === 'showCreateSchema' ? 2 : 3;
      if (name.length > maximumParts) {
        throw this.error(kind === 'showCreateSchema'
          ? 'A schema name must have one or two parts'
          : 'An object name must have one, two, or three parts');
      }
      this.finishStatement();
      return { kind, name };
    }
    if (this.consumeKeyword('SESSION')) {
      const pattern = this.parseOptionalLikePattern();
      this.finishStatement();
      return { kind: 'showSession', ...pattern };
    }
    if (this.consumeKeyword('FUNCTIONS')) {
      const schema = this.consumeKeyword('FROM') ? this.parseQualifiedName() : undefined;
      if (schema !== undefined && schema.length !== 2) {
        throw this.error('SHOW FUNCTIONS FROM requires a catalog and schema');
      }
      const pattern = this.parseOptionalLikePattern();
      this.finishStatement();
      return { kind: 'showFunctions', ...(schema === undefined ? {} : { schema }), ...pattern };
    }
    if (this.consumeKeyword('CATALOGS')) {
      const pattern = this.parseOptionalLikePattern();
      this.finishStatement();
      return { kind: 'showCatalogs', ...pattern };
    }
    if (this.consumeKeyword('SCHEMAS')) {
      const catalog = this.consumeKeyword('FROM')
        ? this.expectIdentifier('Expected a catalog name after FROM').value
        : undefined;
      const pattern = this.parseOptionalLikePattern();
      this.finishStatement();
      return { kind: 'showSchemas', ...(catalog === undefined ? {} : { catalog }), ...pattern };
    }
    if (this.consumeKeyword('TABLES')) {
      const schema = this.consumeKeyword('FROM') ? this.parseQualifiedName() : undefined;
      if (schema !== undefined && schema.length > 2) throw this.error('A schema name must have one or two parts');
      const pattern = this.parseOptionalLikePattern();
      this.finishStatement();
      return { kind: 'showTables', ...(schema === undefined ? {} : { schema }), ...pattern };
    }
    if (this.consumeKeyword('COLUMNS')) {
      this.expectKeyword('FROM');
      const name = this.parseQualifiedName();
      const pattern = this.parseOptionalLikePattern();
      this.finishStatement();
      return { kind: 'showColumns', name, ...pattern };
    }
    throw this.error('Expected BRANCHES, CATALOGS, SCHEMAS, TABLES, COLUMNS, STATS, FUNCTIONS, ROLES, ROLE GRANTS, CREATE, or SESSION after SHOW');
  }

  private parseDescribe(): ShowColumnsStatement | DescribeInputStatement | DescribeOutputStatement {
    this.expectKeyword('DESCRIBE');
    if (this.consumeKeyword('INPUT')) {
      const name = this.expectIdentifier('Expected a prepared statement name after DESCRIBE INPUT').value;
      this.finishStatement();
      return { kind: 'describeInput', name };
    }
    if (this.consumeKeyword('OUTPUT')) {
      if (this.isSymbol('(')) {
        const opening = this.advance();
        let depth = 1;
        for (let index = this.#index; index < this.tokens.length; index++) {
          const token = this.tokens[index]!;
          if (token.kind !== 'symbol') continue;
          if (token.value === '(') depth++;
          else if (token.value === ')') {
            depth--;
            if (depth === 0) {
              const sql = this.source.slice(opening.position + 1, token.position).trim();
              if (sql.length === 0) throw new SqlParseError('DESCRIBE OUTPUT requires a query in parentheses', opening.position);
              this.#index = index + 1;
              this.finishStatement();
              return { kind: 'describeOutput', source: { kind: 'query', sql } };
            }
          }
        }
        throw this.error('Unterminated query after DESCRIBE OUTPUT');
      }
      const name = this.expectIdentifier('Expected a prepared statement name or query after DESCRIBE OUTPUT').value;
      this.finishStatement();
      return { kind: 'describeOutput', source: { kind: 'prepared', name } };
    }
    const name = this.parseQualifiedName();
    this.finishStatement();
    return { kind: 'showColumns', name };
  }

  private parseOptionalLikePattern(): { readonly pattern?: string; readonly escape?: string } {
    if (!this.consumeKeyword('LIKE')) return {};
    const pattern = this.expectString('Expected a string literal after LIKE').value;
    const escape = this.consumeKeyword('ESCAPE') ? this.expectString('Expected a string literal after ESCAPE').value : undefined;
    return {
      pattern,
      ...(escape === undefined ? {} : { escape }),
    };
  }

  private parseSelectBody(): SelectStatement {
    this.expectKeyword('SELECT');
    const distinct = this.consumeKeyword('DISTINCT');
    this.consumeKeyword('ALL');
    const items = this.parseSelectItems();
    let from: FromRelation | undefined;
    let where: Expression | undefined;
    let groupBy: readonly Expression[] | undefined;
    let groupingElements: readonly GroupingElement[] | undefined;
    let groupingSetsDistinct: boolean | undefined;
    let having: Expression | undefined;
    let windowDefinitions: readonly NamedWindowDefinition[] | undefined;

    if (this.consumeKeyword('FROM')) from = this.parseFromRelation();
    if (this.consumeKeyword('WHERE')) where = this.parseExpression();
    if (this.consumeKeyword('GROUP')) {
      this.expectKeyword('BY');
      const parsed = this.parseGroupingClause();
      groupBy = parsed.groupBy;
      groupingElements = parsed.groupingElements;
      groupingSetsDistinct = parsed.groupingSetsDistinct;
    }
    if (this.consumeKeyword('HAVING')) having = this.parseExpression();
    if (this.consumeKeyword('WINDOW')) {
      const definitions: NamedWindowDefinition[] = [];
      do {
        const name = this.expectIdentifier('Expected a window name').value;
        this.expectKeyword('AS');
        definitions.push({ name, specification: this.parseWindowSpecification() });
      } while (this.consumeSymbol(','));
      windowDefinitions = definitions;
    }
    return {
      kind: 'select',
      distinct,
      items,
      ...(from === undefined ? {} : { from }),
      ...(where === undefined ? {} : { where }),
      ...(groupBy === undefined ? {} : { groupBy }),
      ...(groupingElements === undefined ? {} : { groupingElements }),
      ...(groupingSetsDistinct === undefined ? {} : { groupingSetsDistinct }),
      ...(having === undefined ? {} : { having }),
      ...(windowDefinitions === undefined ? {} : { windowDefinitions }),
    };
  }

  private parseWithQueries(): { readonly queries: readonly WithQuery[]; readonly recursive: boolean } | undefined {
    if (!this.consumeKeyword('WITH')) return undefined;
    const recursive = this.consumeKeyword('RECURSIVE');
    const queries: WithQuery[] = [];
    do {
      const name = this.expectIdentifier('Expected a name after WITH').value;
      const columnAliases = this.current().kind === 'symbol' && this.current().value === '('
        ? this.parseIdentifierList()
        : undefined;
      this.expectKeyword('AS');
      const query = this.parseParenthesizedQuery();
      queries.push({
        name,
        ...(columnAliases === undefined ? {} : { columnAliases }),
        query,
      });
    } while (this.consumeSymbol(','));
    return { queries, recursive };
  }

  private parseWithFunctions(): readonly InlineFunctionDefinition[] | undefined {
    if (!this.isKeyword('WITH') || this.peekNext().value.toUpperCase() !== 'FUNCTION') return undefined;
    this.expectKeyword('WITH');
    const functions: InlineFunctionDefinition[] = [];
    do {
      this.expectKeyword('FUNCTION');
      const definition = this.parseInlineFunction();
      const key = definition.name.toLowerCase();
      const overloads = this.inlineFunctionScope.get(key) ?? [];
      const sameSignature = (overload: InlineFunctionDefinition): boolean =>
        overload.name.toLowerCase() === definition.name.toLowerCase()
        && overload.parameters.length === definition.parameters.length
        && overload.parameters.every((parameter, index) => parameter.type === definition.parameters[index]?.type);
      if (functions.some(sameSignature)) {
        throw this.error(`Function ${definition.name} is already declared with the same parameter types`);
      }
      this.inlineFunctionScope.set(key, [...overloads.filter((overload) => !sameSignature(overload)), definition]);
      functions.push(definition);
    } while (this.consumeSymbol(','));
    return functions;
  }

  private parseInlineFunction(): InlineFunctionDefinition {
    const nameParts = this.parseQualifiedName();
    if (nameParts.length !== 1) throw this.error('Inline function names cannot be qualified');
    const name = nameParts[0]!;
    if (name.includes('.')) throw this.error('Inline function names cannot contain dots');
    return this.parseFunctionDefinition(name);
  }

  private parseFunctionDefinition(name: string): InlineFunctionDefinition {
    this.expectSymbol('(');
    const parameters: { readonly name?: string; readonly type: TrinoType }[] = [];
    if (!this.consumeSymbol(')')) {
      do {
        const first = this.current();
        const next = this.peekNext();
        const firstIsType = this.isCastTypeStart(first);
        const nextIsType = this.isCastTypeStart(next);
        const unnamedTypeEndsHere = next.kind === 'symbol' && [',', ')', '('].includes(next.value)
          || next.kind === 'identifier' && ['WITH', 'TO'].includes(next.value.toUpperCase());
        if (firstIsType && (unnamedTypeEndsHere || !nextIsType)) {
          parameters.push({ type: this.parseCastType() });
        } else {
          const parameterName = this.expectIdentifier('Expected a function parameter name').value;
          parameters.push({ name: parameterName, type: this.parseCastType() });
        }
      } while (this.consumeSymbol(','));
      this.expectSymbol(')');
    }
    this.expectKeyword('RETURNS');
    const returnType = this.parseCastType();
    let returnsNullOnNullInput = false;
    let deterministic = true;
    let comment: string | undefined;
    let security: InlineFunctionDefinition['security'];
    while (true) {
      if (this.consumeKeyword('LANGUAGE')) {
        const language = this.expectIdentifier('Expected a function language').value;
        if (language.toUpperCase() !== 'SQL') throw this.error(`Function language ${language} is not supported`);
      } else if (this.consumeKeyword('DETERMINISTIC')) {
        deterministic = true;
        continue;
      } else if (this.consumeKeyword('NOT')) {
        this.expectKeyword('DETERMINISTIC');
        deterministic = false;
      } else if (this.consumeKeyword('RETURNS')) {
        this.expectKeyword('NULL');
        this.expectKeyword('ON');
        this.expectKeyword('NULL');
        this.expectKeyword('INPUT');
        returnsNullOnNullInput = true;
      } else if (this.consumeKeyword('CALLED')) {
        this.expectKeyword('ON');
        this.expectKeyword('NULL');
        this.expectKeyword('INPUT');
        returnsNullOnNullInput = false;
      } else if (this.consumeKeyword('COMMENT')) {
        if (this.current().kind !== 'string') throw this.error('Expected a function comment string');
        comment = this.advance().value;
      } else if (this.consumeKeyword('SECURITY')) {
        security = this.consumeKeyword('DEFINER') ? 'DEFINER' : (this.expectKeyword('INVOKER'), 'INVOKER');
      } else if (this.isKeyword('WITH') && this.peekNext().value === '(') {
        this.advance();
        this.skipInlineFunctionProperties();
      } else {
        break;
      }
    }
    if (this.consumeKeyword('AS')) throw this.error('String-defined inline functions are not supported');
    const body = this.parseInlineFunctionStatement();
    const parameterNames = new Set<string>();
    for (const parameter of parameters) {
      if (parameter.name === undefined) continue;
      const key = parameter.name.toLowerCase();
      if (parameterNames.has(key)) throw this.error(`Function parameter ${parameter.name} is declared more than once`);
      parameterNames.add(key);
    }
    return {
      name,
      parameters,
      returnType,
      returnsNullOnNullInput,
      deterministic,
      ...(comment === undefined ? {} : { comment }),
      ...(security === undefined ? {} : { security }),
      body,
    };
  }

  private skipInlineFunctionProperties(): void {
    this.expectSymbol('(');
    if (!this.consumeSymbol(')')) {
      do {
        this.expectIdentifier('Expected a function property name');
        this.expectSymbol('=');
        this.parseExpression();
      } while (this.consumeSymbol(','));
      this.expectSymbol(')');
    }
  }

  private isCastTypeStart(token: Token): boolean {
    if (token.kind !== 'identifier') return false;
    return rowTypeWords.has(token.value.toUpperCase())
      || ['BOOLEAN', 'JSON', 'UUID', 'VARBINARY'].includes(token.value.toUpperCase());
  }

  private parseInlineFunctionStatement(): InlineFunctionStatement {
    if (this.consumeKeyword('RETURN')) return { kind: 'return', value: this.parseExpression() };
    if (this.consumeKeyword('SET')) {
      const name = this.expectIdentifier('Expected a variable after SET').value;
      this.expectSymbol('=');
      return { kind: 'set', name, value: this.parseExpression() };
    }
    if (this.consumeKeyword('BEGIN')) {
      const declarations: InlineFunctionVariableDeclaration[] = [];
      while (this.consumeKeyword('DECLARE')) declarations.push(this.parseInlineFunctionDeclaration());
      const statements = this.parseInlineFunctionStatementList(['END']);
      this.expectKeyword('END');
      return { kind: 'block', declarations, statements };
    }
    if (this.consumeKeyword('IF')) {
      const branches: { condition: Expression; statements: readonly InlineFunctionStatement[] }[] = [];
      const condition = this.parseExpression();
      this.expectKeyword('THEN');
      branches.push({ condition, statements: this.parseInlineFunctionStatementList(['ELSEIF', 'ELSE', 'END']) });
      while (this.consumeKeyword('ELSEIF')) {
        const elseIfCondition = this.parseExpression();
        this.expectKeyword('THEN');
        branches.push({ condition: elseIfCondition, statements: this.parseInlineFunctionStatementList(['ELSEIF', 'ELSE', 'END']) });
      }
      const elseStatements = this.consumeKeyword('ELSE')
        ? this.parseInlineFunctionStatementList(['END'])
        : undefined;
      this.expectKeyword('END');
      this.expectKeyword('IF');
      return {
        kind: 'if',
        branches,
        ...(elseStatements === undefined ? {} : { elseStatements }),
      };
    }
    if (this.consumeKeyword('CASE')) {
      const operand = this.isKeyword('WHEN') ? undefined : this.parseExpression();
      const branches: { condition: Expression; statements: readonly InlineFunctionStatement[] }[] = [];
      do {
        this.expectKeyword('WHEN');
        const condition = this.parseExpression();
        this.expectKeyword('THEN');
        branches.push({ condition, statements: this.parseInlineFunctionStatementList(['WHEN', 'ELSE', 'END']) });
      } while (this.isKeyword('WHEN'));
      const elseStatements = this.consumeKeyword('ELSE')
        ? this.parseInlineFunctionStatementList(['END'])
        : undefined;
      this.expectKeyword('END');
      this.expectKeyword('CASE');
      return {
        kind: 'case',
        ...(operand === undefined ? {} : { operand }),
        branches,
        ...(elseStatements === undefined ? {} : { elseStatements }),
      };
    }
    const label = this.parseInlineFunctionLoopLabel();
    if (this.consumeKeyword('LOOP')) {
      const statements = this.parseInlineFunctionStatementList(['END']);
      this.expectKeyword('END');
      this.expectKeyword('LOOP');
      return { kind: 'loop', ...(label === undefined ? {} : { label }), statements };
    }
    if (this.consumeKeyword('WHILE')) {
      const condition = this.parseExpression();
      this.expectKeyword('DO');
      const statements = this.parseInlineFunctionStatementList(['END']);
      this.expectKeyword('END');
      this.expectKeyword('WHILE');
      return { kind: 'while', ...(label === undefined ? {} : { label }), condition, statements };
    }
    if (this.consumeKeyword('REPEAT')) {
      const statements = this.parseInlineFunctionStatementList(['UNTIL']);
      this.expectKeyword('UNTIL');
      const until = this.parseExpression();
      this.expectKeyword('END');
      this.expectKeyword('REPEAT');
      return { kind: 'repeat', ...(label === undefined ? {} : { label }), statements, until };
    }
    if (label !== undefined) throw this.error('A function label must precede LOOP, WHILE, or REPEAT');
    if (this.consumeKeyword('ITERATE')) {
      return { kind: 'iterate', label: this.expectIdentifier('Expected a loop label after ITERATE').value };
    }
    if (this.consumeKeyword('LEAVE')) {
      return { kind: 'leave', label: this.expectIdentifier('Expected a loop label after LEAVE').value };
    }
    throw this.error('Expected a SQL function statement');
  }

  private parseInlineFunctionLoopLabel(): string | undefined {
    if (this.current().kind !== 'identifier'
      || this.peekNext().kind !== 'symbol' || this.peekNext().value !== ':') return undefined;
    const label = this.advance().value;
    this.expectSymbol(':');
    return label;
  }

  private parseInlineFunctionDeclaration(): InlineFunctionVariableDeclaration {
    const names = [this.expectIdentifier('Expected a variable name after DECLARE').value];
    while (this.consumeSymbol(',')) names.push(this.expectIdentifier('Expected a variable name after ,').value);
    const type = this.parseCastType();
    const defaultValue = this.consumeKeyword('DEFAULT') ? this.parseExpression() : undefined;
    this.expectSymbol(';');
    return { names, type, ...(defaultValue === undefined ? {} : { defaultValue }) };
  }

  private parseInlineFunctionStatementList(terminators: readonly string[]): readonly InlineFunctionStatement[] {
    const statements: InlineFunctionStatement[] = [];
    while (!this.at('eof') && !(this.current().kind === 'identifier'
      && terminators.includes(this.current().value.toUpperCase()))) {
      statements.push(this.parseInlineFunctionStatement());
      this.expectSymbol(';');
    }
    return statements;
  }

  private parseWithSessionProperties(): readonly SessionPropertyOverride[] | undefined {
    if (!this.isKeyword('WITH') || this.peekNext().value.toUpperCase() !== 'SESSION') return undefined;
    this.expectKeyword('WITH');
    this.expectKeyword('SESSION');
    const properties: SessionPropertyOverride[] = [];
    do {
      const parts = this.parseQualifiedName();
      if (parts.length > 2) throw this.error('A session property name must have one or two parts');
      this.expectSymbol('=');
      properties.push({ name: parts.join('.'), value: this.parseExpression() });
    } while (this.consumeSymbol(','));
    return properties;
  }

  private parseSetExpression(minPrecedence: number): QueryExpression {
    let left = this.parseQueryPrimary();
    while (true) {
      const operator = this.setOperator();
      if (operator === undefined) break;
      const precedence = operator === 'INTERSECT' ? 2 : 1;
      if (precedence < minPrecedence) break;
      this.advance();
      const all = this.consumeKeyword('ALL');
      if (!all) this.consumeKeyword('DISTINCT');
      const corresponding = this.consumeKeyword('CORRESPONDING');
      const correspondingColumns = corresponding && this.consumeKeyword('BY') ? this.parseIdentifierList() : undefined;
      const right = this.parseSetExpression(precedence + 1);
      const operation: SetOperationStatement = {
        kind: 'setOperation',
        operator,
        all,
        ...(corresponding ? { corresponding: true } : {}),
        ...(correspondingColumns === undefined ? {} : { correspondingColumns }),
        left,
        right,
      };
      left = operation;
    }
    return left;
  }

  private parseQueryPrimary(): QueryExpression {
    if (this.isSymbol('(')) return { kind: 'nestedQuery', query: this.parseParenthesizedQuery() };
    if (this.isKeyword('VALUES')) return this.parseValues();
    if (this.consumeKeyword('TABLE')) {
      return {
        kind: 'select', distinct: false,
        items: [{ expression: { kind: 'star' } }],
        from: { kind: 'table', parts: this.parseQualifiedName() },
      };
    }
    return this.parseSelectBody();
  }

  private parseValues(): QueryExpression {
    this.expectKeyword('VALUES');
    if (this.at('eof') || this.isSymbol(';')) throw this.error('VALUES requires at least one row');
    const rows: Expression[][] = [];
    do {
      if (this.consumeSymbol('(')) {
        const row = this.parseExpressionList();
        this.expectSymbol(')');
        rows.push([...row]);
      } else {
        rows.push([this.parseExpression()]);
      }
    } while (this.consumeSymbol(','));
    return { kind: 'values', rows };
  }

  private setOperator(): SetOperationStatement['operator'] | undefined {
    const keyword = this.keywordValue();
    return keyword === 'UNION' || keyword === 'INTERSECT' || keyword === 'EXCEPT' ? keyword : undefined;
  }

  private parseParenthesizedQuery(): QueryStatement {
    this.expectSymbol('(');
    const contentStart = this.#index;
    let depth = 1;
    for (let index = contentStart; index < this.tokens.length; index++) {
      const token = this.tokens[index]!;
      if (token.kind !== 'symbol') continue;
      if (token.value === '(') depth++;
      else if (token.value === ')') {
        depth--;
        if (depth === 0) {
          const nestedTokens: Token[] = [
            ...this.tokens.slice(contentStart, index),
            { kind: 'eof', value: '', position: token.position },
          ];
          this.#index = index + 1;
          return new Parser(
            nestedTokens,
            this.source,
            this.inlineFunctionScope,
            this.preserveParameterMarkers,
            this.parameterIndex,
          ).parse();
        }
      }
    }
    throw this.error('Unterminated query parenthesis');
  }

  private parseIdentifierList(): readonly string[] {
    this.expectSymbol('(');
    const values: string[] = [];
    do values.push(this.expectIdentifier('Expected a column name').value); while (this.consumeSymbol(','));
    this.expectSymbol(')');
    return values;
  }

  private parseQualifiedName(): readonly string[] {
    const parts = [this.expectIdentifier('Expected a table name').value];
    while (this.consumeSymbol('.')) parts.push(this.expectIdentifier('Expected a name after .').value);
    return parts;
  }

  private finishStatement(): void {
    this.consumeSymbol(';');
    if (!this.at('eof')) throw this.error(`Unexpected token ${this.current().value}`);
  }

  private parseExpressionList(): readonly Expression[] {
    const expressions: Expression[] = [];
    do expressions.push(this.parseExpression()); while (this.consumeSymbol(','));
    return expressions;
  }

  private parseGroupingClause(): Pick<SelectStatement, 'groupBy' | 'groupingElements' | 'groupingSetsDistinct'> {
    const distinct = this.consumeKeyword('DISTINCT');
    if (!distinct) this.consumeKeyword('ALL');
    const elements: { readonly element: GroupingElement; readonly complex: boolean }[] = [];
    do elements.push(this.parseGroupingElement()); while (this.consumeSymbol(','));
    const complex = elements.some((element) => element.complex);
    const groupBy = elements.flatMap(({ element }) => element.sets.flat());
    if (!complex) return { groupBy };
    return {
      groupBy,
      groupingElements: elements.map(({ element }) => element),
      groupingSetsDistinct: distinct,
    };
  }

  private parseGroupingElement(): { readonly element: GroupingElement; readonly complex: boolean } {
    if (this.consumeKeyword('AUTO')) return { element: { kind: 'auto', sets: [[]] }, complex: true };
    if (this.consumeKeyword('GROUPING')) {
      this.expectKeyword('SETS');
      this.expectSymbol('(');
      const sets: (readonly Expression[])[] = [];
      do sets.push(this.parseGroupingSet()); while (this.consumeSymbol(','));
      this.expectSymbol(')');
      return { element: { kind: 'sets', sets }, complex: true };
    }
    let kind: 'rollup' | 'cube' | undefined;
    if (this.consumeKeyword('ROLLUP')) kind = 'rollup';
    else if (this.consumeKeyword('CUBE')) kind = 'cube';
    if (kind !== undefined) {
      this.expectSymbol('(');
      const sets: (readonly Expression[])[] = [];
      if (!this.isSymbol(')')) {
        do sets.push(this.parseGroupingSet()); while (this.consumeSymbol(','));
      }
      this.expectSymbol(')');
      return { element: { kind, sets }, complex: true };
    }
    if (this.consumeSymbol('(')) {
      const expressions = this.isSymbol(')') ? [] : [...this.parseExpressionList()];
      this.expectSymbol(')');
      return { element: { kind: 'simple', sets: [expressions] }, complex: expressions.length === 0 };
    }
    const expression = this.parseExpression();
    return { element: { kind: 'simple', sets: [[expression]] }, complex: false };
  }

  private parseGroupingSet(): readonly Expression[] {
    if (!this.consumeSymbol('(')) return [this.parseExpression()];
    const expressions = this.isSymbol(')') ? [] : this.parseExpressionList();
    this.expectSymbol(')');
    return expressions;
  }

  private parseOrderBy(): NonNullable<SelectStatement['orderBy']> {
    const items: SortItem[] = [];
    do {
      const expression = this.parseExpression();
      const direction = this.consumeKeyword('DESC') ? 'DESC' : (this.consumeKeyword('ASC'), 'ASC');
      let nulls: 'FIRST' | 'LAST' = 'LAST';
      if (this.consumeKeyword('NULLS')) {
        if (this.consumeKeyword('FIRST')) nulls = 'FIRST';
        else if (this.consumeKeyword('LAST')) nulls = 'LAST';
        else throw this.error('Expected FIRST or LAST after NULLS');
      }
      items.push({ expression, direction, nulls });
    } while (this.consumeSymbol(','));
    return items;
  }

  private parseSelectItems(): readonly SelectItem[] {
    const items: SelectItem[] = [];
    do {
      let expression = this.parseExpression();
      let alias: string | undefined;
      if (expression.kind === 'call'
        && expression.intervalQualifierCast === true
        && expression.ambiguousIntervalAlias !== undefined
        && !this.isKeyword('AS')
        && (this.isSymbol(',') || this.isSymbol(';') || this.at('eof')
          || this.current().kind === 'identifier' && aliasTerminators.has(this.current().value.toUpperCase()))) {
        alias = expression.ambiguousIntervalAlias;
        const operand = expression.arguments[0];
        if (operand === undefined) throw this.error('Interval qualifier requires a datetime subtraction');
        expression = operand;
      }
      if (this.consumeKeyword('AS')) {
        alias = this.expectIdentifier('Expected a column alias').value;
      } else if (this.current().kind === 'identifier' && !aliasTerminators.has(this.current().value.toUpperCase())) {
        alias = this.expectIdentifier('Expected a column alias').value;
      } else if (this.current().kind === 'quotedIdentifier') {
        alias = this.advance().value;
      }
      items.push({ expression, ...(alias === undefined ? {} : { alias }) });
    } while (this.consumeSymbol(','));
    return items;
  }

  private parseTableReference(): FromRelation {
    let relation = this.parseTableReferenceAtom();
    while (true) {
      if (this.consumeKeyword('PIVOT')) relation = this.parsePivotReference(relation);
      else if (this.consumeKeyword('MATCH_RECOGNIZE')) relation = this.parseMatchRecognizeReference(relation);
      else break;
    }
    if (!this.consumeKeyword('TABLESAMPLE')) return relation;
    const method = this.consumeKeyword('BERNOULLI') ? 'BERNOULLI' : this.consumeKeyword('SYSTEM') ? 'SYSTEM' : undefined;
    if (method === undefined) throw this.error('Expected BERNOULLI or SYSTEM after TABLESAMPLE');
    this.expectSymbol('(');
    const percentage = this.parseExpression();
    this.expectSymbol(')');
    return { kind: 'sample', input: relation, method, percentage };
  }

  private parseTableReferenceAtom(): FromRelation {
    if (this.consumeKeyword('TABLE')) return this.parseTableFunctionReference();
    if (this.consumeKeyword('JSON_TABLE')) return this.parseJsonTableReference();
    if (this.isKeyword('NEAREST') && this.peekNext().kind === 'symbol' && this.peekNext().value === '(') {
      this.advance();
      return this.parseNearestReference();
    }
    if (this.consumeKeyword('UNNEST')) {
      this.expectSymbol('(');
      const expressions = this.parseExpressionList();
      this.expectSymbol(')');
      const withOrdinality = this.consumeKeyword('WITH');
      if (withOrdinality) this.expectKeyword('ORDINALITY');
      const alias = this.parseTableAlias();
      const columnAliases = this.isSymbol('(') ? this.parseIdentifierList() : undefined;
      if (columnAliases !== undefined && alias === undefined) {
        throw this.error('UNNEST column aliases require a relation alias');
      }
      return {
        kind: 'unnest',
        expressions,
        withOrdinality,
        ...(alias === undefined ? {} : { alias }),
        ...(columnAliases === undefined ? {} : { columnAliases }),
      };
    }
    const lateral = this.consumeKeyword('LATERAL');
    if (lateral && this.consumeKeyword('JSON_TABLE')) return this.parseJsonTableReference();
    if (lateral && !this.parenthesizedQueryStarts()) {
      throw this.error('LATERAL requires a subquery');
    }
    if (this.parenthesizedQueryStarts()) {
      const query = this.parseParenthesizedQuery();
      const alias = this.parseTableAlias();
      const columnAliases = this.isSymbol('(') ? this.parseIdentifierList() : undefined;
      return {
        kind: 'subquery',
        query,
        ...(alias === undefined ? {} : { alias }),
        ...(lateral ? { lateral: true } : {}),
        ...(columnAliases === undefined ? {} : { columnAliases }),
      };
    }
    if (this.isSymbol('(')) {
      this.expectSymbol('(');
      const relation = this.parseFromRelation();
      this.expectSymbol(')');
      return relation;
    }
    if (lateral) throw this.error('LATERAL requires a subquery');
    const parts = [this.expectIdentifier('Expected a table name').value];
    while (this.consumeSymbol('.')) parts.push(this.expectIdentifier('Expected a name after .').value);
    let version: Expression | undefined;
    let timestamp: Expression | undefined;
    if (this.consumeKeyword('FOR')) {
      if (this.consumeKeyword('VERSION')) {
        this.expectKeyword('AS');
        this.expectKeyword('OF');
        version = this.parseExpression();
      } else {
        this.expectKeyword('TIMESTAMP');
        this.expectKeyword('AS');
        this.expectKeyword('OF');
        timestamp = this.parseExpression();
      }
    }
    const alias = this.parseTableAlias();
    const columnAliases = this.isSymbol('(') ? this.parseIdentifierList() : undefined;
    return {
      kind: 'table',
      parts,
      ...(version === undefined ? {} : { version }),
      ...(timestamp === undefined ? {} : { timestamp }),
      ...(alias === undefined ? {} : { alias }),
      ...(columnAliases === undefined ? {} : { columnAliases }),
    };
  }

  private parseNearestReference(): NearestReference {
    this.expectSymbol('(');
    this.expectKeyword('FROM');
    this.#nearestFromDepth++;
    let input: FromRelation;
    try {
      input = this.parseFromRelation();
    } finally {
      this.#nearestFromDepth--;
    }
    const where = this.consumeKeyword('WHERE') ? this.parseExpression() : undefined;
    this.expectKeyword('MATCH');
    const match = this.parseExpression();
    this.expectSymbol(')');
    const alias = this.parseTableAlias();
    const columnAliases = this.isSymbol('(') ? this.parseIdentifierList() : undefined;
    if (columnAliases !== undefined && alias === undefined) {
      throw this.error('NEAREST column aliases require a relation alias');
    }
    return {
      kind: 'nearest', input, match,
      ...(where === undefined ? {} : { where }),
      ...(alias === undefined ? {} : { alias }),
      ...(columnAliases === undefined ? {} : { columnAliases }),
    };
  }

  private parseOptionalWriteBranch(): string | undefined {
    if (!this.consumeSymbol('@')) return undefined;
    return this.expectIdentifier('Expected a branch name after @').value;
  }

  private parseTableFunctionReference(): TableFunctionReference {
    this.expectSymbol('(');
    const name = this.parseQualifiedName();
    this.expectSymbol('(');
    const arguments_: TableFunctionArgument[] = [];
    let hasNamedArguments = false;
    let hasPositionalArguments = false;
    if (!this.consumeSymbol(')')) {
      do {
        let argumentName: string | undefined;
        if ((this.current().kind === 'identifier' || this.current().kind === 'quotedIdentifier')
          && this.peekNext().kind === 'symbol' && this.peekNext().value === '=>') {
          argumentName = this.advance().value;
          this.expectSymbol('=>');
          hasNamedArguments = true;
        } else {
          hasPositionalArguments = true;
        }
        arguments_.push(this.parseTableFunctionArgument(argumentName));
      } while (this.consumeSymbol(','));
      this.expectSymbol(')');
    }
    if (hasNamedArguments && hasPositionalArguments) {
      throw this.error('Table function arguments cannot mix named and positional styles');
    }
    this.expectSymbol(')');
    const alias = this.parseTableAlias();
    const columnAliases = this.isSymbol('(') ? this.parseIdentifierList() : undefined;
    if (columnAliases !== undefined && alias === undefined) {
      throw this.error('Table function column aliases require a relation alias');
    }
    return {
      kind: 'tableFunction',
      name,
      arguments: arguments_,
      ...(alias === undefined ? {} : { alias }),
      ...(columnAliases === undefined ? {} : { columnAliases }),
    };
  }

  private parseTableFunctionArgument(name?: string): TableFunctionArgument {
    if (this.consumeKeyword('DESCRIPTOR')) {
      this.expectSymbol('(');
      let fields: Extract<TableFunctionArgument, { readonly kind: 'descriptor' }>['fields'];
      if (this.consumeSymbol('*')) {
        fields = null;
      } else {
        const names: string[] = [];
        if (!this.isSymbol(')')) {
          do names.push(this.expectIdentifier('Expected a descriptor field name').value); while (this.consumeSymbol(','));
        }
        fields = names.map((fieldName) => ({ name: fieldName }));
      }
      this.expectSymbol(')');
      return { kind: 'descriptor', ...(name === undefined ? {} : { name }), fields };
    }
    if (this.consumeKeyword('TABLE')) {
      this.expectSymbol('(');
      let relation: FromRelation | undefined;
      let query: QueryStatement | undefined;
      if (this.isKeyword('SELECT') || this.isKeyword('VALUES') || this.isKeyword('WITH')
        || this.isKeyword('TABLE') || this.isSymbol('(')) {
        query = this.parseQueryUntilClosingParenthesis();
      } else {
        relation = { kind: 'table', parts: this.parseQualifiedName() };
        this.expectSymbol(')');
      }
      return { kind: 'table', ...(name === undefined ? {} : { name }), ...(relation === undefined ? {} : { relation }), ...(query === undefined ? {} : { query }) };
    }
    const expression = this.parseExpression();
    return { kind: 'scalar', ...(name === undefined ? {} : { name }), expression };
  }

  private parseQueryUntilClosingParenthesis(): QueryStatement {
    const contentStart = this.#index;
    let depth = 0;
    for (let index = contentStart; index < this.tokens.length; index++) {
      const token = this.tokens[index]!;
      if (token.kind !== 'symbol') continue;
      if (token.value === '(') depth++;
      else if (token.value === ')') {
        if (depth === 0) {
          const nestedTokens: Token[] = [
            ...this.tokens.slice(contentStart, index),
            { kind: 'eof', value: '', position: token.position },
          ];
          this.#index = index + 1;
          return new Parser(nestedTokens, this.source, this.inlineFunctionScope).parse();
        }
        depth--;
      }
    }
    throw this.error('Unterminated table function query argument');
  }

  private parseMatchRecognizeReference(input: FromRelation): MatchRecognizeReference {
    this.expectSymbol('(');
    const partitionBy = this.consumeKeyword('PARTITION')
      ? (this.expectKeyword('BY'), this.parseExpressionList())
      : [];
    const orderBy = this.consumeKeyword('ORDER')
      ? (this.expectKeyword('BY'), this.parseOrderBy())
      : [];
    const measures: MatchRecognizeReference['measures'][number][] = [];
    if (this.consumeKeyword('MEASURES')) {
      do {
        const semantics = this.consumeKeyword('FINAL') ? 'FINAL'
          : (this.consumeKeyword('RUNNING'), 'RUNNING');
        const expression = this.parseExpression();
        this.expectKeyword('AS');
        measures.push({
          expression,
          name: this.expectIdentifier('Expected a measure name after AS').value,
          semantics,
        });
      } while (this.consumeSymbol(','));
    }

    let rowsPerMatch: 'ONE' | 'ALL' = 'ONE';
    let emptyRows: MatchRecognizeReference['emptyRows'] = 'SHOW';
    if (this.consumeKeyword('ONE')) {
      this.expectKeyword('ROW');
      this.expectKeyword('PER');
      this.expectKeyword('MATCH');
    } else if (this.consumeKeyword('ALL')) {
      rowsPerMatch = 'ALL';
      this.expectKeyword('ROWS');
      this.expectKeyword('PER');
      this.expectKeyword('MATCH');
      if (this.consumeKeyword('SHOW')) {
        this.expectKeyword('EMPTY');
        this.expectKeyword('MATCHES');
      } else if (this.consumeKeyword('OMIT')) {
        this.expectKeyword('EMPTY');
        this.expectKeyword('MATCHES');
        emptyRows = 'OMIT';
      } else if (this.consumeKeyword('WITH')) {
        this.expectKeyword('UNMATCHED');
        this.expectKeyword('ROWS');
        emptyRows = 'WITH_UNMATCHED';
      }
    }

    let skip: MatchRecognizeReference['skip'] = { kind: 'PAST_LAST' };
    if (this.consumeKeyword('AFTER')) {
      this.expectKeyword('MATCH');
      this.expectKeyword('SKIP');
      if (this.consumeKeyword('PAST')) {
        this.expectKeyword('LAST');
        this.expectKeyword('ROW');
      } else {
        this.expectKeyword('TO');
        if (this.consumeKeyword('NEXT')) {
          this.expectKeyword('ROW');
          skip = { kind: 'NEXT_ROW' };
        } else {
          const position = this.consumeKeyword('FIRST') ? 'FIRST'
            : (this.consumeKeyword('LAST'), 'LAST');
          skip = {
            kind: 'VARIABLE',
            position,
            variable: this.expectIdentifier('Expected a pattern variable after AFTER MATCH SKIP TO').value,
          };
        }
      }
    }

    this.expectKeyword('PATTERN');
    this.expectSymbol('(');
    const pattern = this.parseRowPatternAlternation(false);
    this.expectSymbol(')');

    const subsets: MatchRecognizeSubset[] = [];
    if (this.consumeKeyword('SUBSET')) {
      do {
        const name = this.expectIdentifier('Expected a subset name').value;
        this.expectSymbol('=');
        this.expectSymbol('(');
        const variables: string[] = [];
        do variables.push(this.expectIdentifier('Expected a pattern variable in SUBSET').value);
        while (this.consumeSymbol(','));
        this.expectSymbol(')');
        subsets.push({ name, variables });
      } while (this.consumeSymbol(','));
    }

    const definitions: MatchRecognizeDefinition[] = [];
    this.expectKeyword('DEFINE');
    do {
      const variable = this.expectIdentifier('Expected a pattern variable in DEFINE').value;
      this.expectKeyword('AS');
      definitions.push({ variable, condition: this.parseExpression() });
    } while (this.consumeSymbol(','));
    this.expectSymbol(')');

    if (rowsPerMatch === 'ONE' && emptyRows !== 'SHOW') {
      throw this.error('Empty and unmatched row modifiers require ALL ROWS PER MATCH');
    }
    const alias = this.parseTableAlias();
    const columnAliases = this.isSymbol('(') ? this.parseIdentifierList() : undefined;
    if (columnAliases !== undefined && alias === undefined) {
      throw this.error('MATCH_RECOGNIZE column aliases require a relation alias');
    }
    return {
      kind: 'matchRecognize',
      input,
      partitionBy,
      orderBy,
      measures,
      rowsPerMatch,
      emptyRows,
      skip,
      pattern,
      subsets,
      definitions,
      ...(alias === undefined ? {} : { alias }),
      ...(columnAliases === undefined ? {} : { columnAliases }),
    };
  }

  private parseRowPatternAlternation(stopAtExclusionEnd: boolean): RowPattern {
    const alternatives = [this.parseRowPatternSequence(stopAtExclusionEnd)];
    while (this.consumeSymbol('|')) alternatives.push(this.parseRowPatternSequence(stopAtExclusionEnd));
    return alternatives.length === 1 ? alternatives[0]! : { kind: 'alternation', alternatives };
  }

  private parseRowPatternSequence(stopAtExclusionEnd: boolean): RowPattern {
    const patterns: RowPattern[] = [];
    while (!this.isSymbol(')') && !this.isSymbol('|') && !this.at('eof')
      && !(stopAtExclusionEnd && this.isSymbol('-') && this.peekNext().kind === 'symbol' && this.peekNext().value === '}')) {
      patterns.push(this.parseRowPatternTerm());
    }
    if (patterns.length === 0) return { kind: 'empty' };
    return patterns.length === 1 ? patterns[0]! : { kind: 'concat', patterns };
  }

  private parseRowPatternTerm(): RowPattern {
    let pattern: RowPattern;
    if (this.consumeSymbol('{')) {
      this.expectSymbol('-');
      const excluded = this.parseRowPatternAlternation(true);
      this.expectSymbol('-');
      this.expectSymbol('}');
      pattern = { kind: 'exclude', pattern: excluded };
    } else if (this.consumeSymbol('^')) {
      pattern = { kind: 'anchor', anchor: 'START' };
    } else if (this.consumeSymbol('$')) {
      pattern = { kind: 'anchor', anchor: 'END' };
    } else if (this.consumeSymbol('(')) {
      pattern = this.parseRowPatternAlternation(false);
      this.expectSymbol(')');
    } else if (this.isKeyword('PERMUTE') && this.peekNext().kind === 'symbol' && this.peekNext().value === '(') {
      this.advance();
      this.expectSymbol('(');
      const patterns: RowPattern[] = [];
      do patterns.push(this.parseRowPatternTerm()); while (this.consumeSymbol(','));
      this.expectSymbol(')');
      if (patterns.length < 2) throw this.error('PERMUTE requires at least two pattern components');
      pattern = { kind: 'permute', patterns };
    } else {
      pattern = { kind: 'variable', name: this.expectIdentifier('Expected a pattern variable').value };
    }

    let min: number | undefined;
    let max: number | undefined;
    if (this.consumeSymbol('*')) {
      min = 0;
    } else if (this.consumeSymbol('+')) {
      min = 1;
    } else if (this.consumeSymbol('?')) {
      min = 0;
      max = 1;
    } else if (this.consumeSymbol('{')) {
      const lower = this.consumeRowPatternBound();
      if (this.consumeSymbol(',')) {
        const upper = this.consumeRowPatternBound();
        min = lower ?? 0;
        max = upper;
      } else {
        if (lower === undefined) throw this.error('A row pattern repetition requires a bound or comma');
        min = lower;
        max = lower;
      }
      this.expectSymbol('}');
      if (max !== undefined && max < min) throw this.error('Row pattern repetition upper bound is below its lower bound');
    }
    if (min !== undefined) {
      const greedy = !this.consumeSymbol('?');
      pattern = { kind: 'repeat', pattern, min, ...(max === undefined ? {} : { max }), greedy };
    }
    return pattern;
  }

  private consumeRowPatternBound(): number | undefined {
    const token = this.current();
    if (token.kind !== 'number' || !/^\d+$/.test(token.value)) return undefined;
    this.advance();
    const value = Number(token.value);
    if (!Number.isSafeInteger(value)) throw new SqlParseError('Row pattern repetition bound is too large', token.position);
    return value;
  }

  private parsePivotReference(input: FromRelation): PivotReference {
    this.expectSymbol('(');
    const aggregations: PivotReference['aggregations'][number][] = [];
    do {
      const expression = this.parseExpression();
      const alias = this.parsePivotAlias();
      aggregations.push({ expression, ...(alias === undefined ? {} : { alias }) });
    } while (this.consumeSymbol(','));

    this.expectKeyword('FOR');
    const pivotColumns: Expression[] = [];
    if (this.consumeSymbol('(')) {
      do {
        const column = this.parseExpression();
        if (column.kind !== 'column') throw this.error('PIVOT columns must be column references');
        pivotColumns.push(column);
      } while (this.consumeSymbol(','));
      this.expectSymbol(')');
      if (pivotColumns.length < 2) throw this.error('A tuple PIVOT key requires at least two columns');
    } else {
      const column = this.parseExpression(4);
      if (column.kind !== 'column') throw this.error('PIVOT columns must be column references');
      pivotColumns.push(column);
    }

    this.expectKeyword('IN');
    this.expectSymbol('(');
    const valueGroups: PivotReference['valueGroups'][number][] = [];
    do {
      const values: Expression[] = [];
      const valueSql: string[] = [];
      if (this.pivotValueTupleStarts() && this.consumeSymbol('(')) {
        do {
          const value = this.parsePivotValue();
          values.push(value.expression);
          valueSql.push(value.sql);
        } while (this.consumeSymbol(','));
        this.expectSymbol(')');
        if (values.length < 2) throw this.error('A tuple PIVOT value requires at least two expressions');
      } else {
        const value = this.parsePivotValue();
        values.push(value.expression);
        valueSql.push(value.sql);
      }
      const alias = this.parsePivotAlias();
      valueGroups.push({
        values,
        sqlText: valueSql.join('_'),
        ...(alias === undefined ? {} : { alias }),
      });
    } while (this.consumeSymbol(','));
    this.expectSymbol(')');

    let groupBy: readonly Expression[] | undefined;
    let groupingElements: readonly GroupingElement[] | undefined;
    let groupingSetsDistinct: boolean | undefined;
    if (this.consumeKeyword('GROUP')) {
      this.expectKeyword('BY');
      const parsed = this.parseGroupingClause();
      groupBy = parsed.groupBy;
      groupingElements = parsed.groupingElements;
      groupingSetsDistinct = parsed.groupingSetsDistinct;
    }
    this.expectSymbol(')');

    const alias = this.parseTableAlias();
    const columnAliases = this.isSymbol('(') ? this.parseIdentifierList() : undefined;
    if (columnAliases !== undefined && alias === undefined) {
      throw this.error('PIVOT column aliases require a relation alias');
    }
    return {
      kind: 'pivot',
      input,
      pivotColumns,
      aggregations,
      valueGroups,
      ...(groupBy === undefined ? {} : { groupBy }),
      ...(groupingElements === undefined ? {} : { groupingElements }),
      ...(groupingSetsDistinct === undefined ? {} : { groupingSetsDistinct }),
      ...(alias === undefined ? {} : { alias }),
      ...(columnAliases === undefined ? {} : { columnAliases }),
    };
  }

  private parsePivotValue(): { expression: Expression; sql: string } {
    const previousSources = this.pivotExpressionSources;
    const sources = new WeakMap<Expression, string>();
    this.pivotExpressionSources = sources;
    try {
      const expression = this.parseExpression();
      return { expression, sql: formatPivotExpression(expression, sources) };
    } finally {
      this.pivotExpressionSources = previousSources;
    }
  }

  private pivotValueTupleStarts(): boolean {
    if (!this.isSymbol('(')) return false;
    let depth = 0;
    for (let index = this.#index; index < this.tokens.length; index++) {
      const token = this.tokens[index]!;
      if (token.kind !== 'symbol') continue;
      if (token.value === '(' || token.value === '[') depth++;
      else if (token.value === ')' || token.value === ']') {
        if (--depth === 0) return false;
      } else if (token.value === ',' && depth === 1) return true;
    }
    return false;
  }

  private parseJsonTableReference(): JsonTableReference {
    this.expectSymbol('(');
    const input = this.parseExpression();
    this.expectSymbol(',');
    const path = this.expectString('Expected a JSON path string in JSON_TABLE').value;
    let pathName: string | undefined;
    if (this.consumeKeyword('AS')) pathName = this.parseJsonTablePathName();

    const passing: JsonTablePassingArgument[] = [];
    if (this.consumeKeyword('PASSING')) {
      do {
        const expression = this.parseExpression();
        const format = this.parseJsonFormatClause();
        this.expectKeyword('AS');
        passing.push({
          expression,
          name: this.parseJsonTablePathName(),
          formatJson: format.formatJson,
          ...(format.encoding === undefined ? {} : { encoding: format.encoding }),
        });
      } while (this.consumeSymbol(','));
    }

    this.expectKeyword('COLUMNS');
    const columns = this.parseJsonTableColumns();
    let plan: JsonTableReference['plan'];
    if (this.consumeKeyword('PLAN')) {
      if (this.consumeKeyword('DEFAULT')) {
        this.expectSymbol('(');
        let parentChild: 'OUTER' | 'INNER' | undefined;
        let siblings: 'CROSS' | 'UNION' | undefined;
        const first = this.keywordValue();
        if (first === 'OUTER' || first === 'INNER') {
          parentChild = first;
          this.advance();
        } else if (first === 'CROSS' || first === 'UNION') {
          siblings = first;
          this.advance();
        } else {
          throw this.error('Expected OUTER, INNER, CROSS, or UNION in PLAN DEFAULT');
        }
        if (this.consumeSymbol(',')) {
          const second = this.keywordValue();
          if (second === 'OUTER' || second === 'INNER') {
            if (parentChild !== undefined) throw this.error('PLAN DEFAULT specifies parent-child behavior more than once');
            parentChild = second;
            this.advance();
          } else if (second === 'CROSS' || second === 'UNION') {
            if (siblings !== undefined) throw this.error('PLAN DEFAULT specifies sibling behavior more than once');
            siblings = second;
            this.advance();
          } else {
            throw this.error('Expected OUTER, INNER, CROSS, or UNION after comma in PLAN DEFAULT');
          }
        }
        this.expectSymbol(')');
        plan = { kind: 'default', parentChild: parentChild ?? 'OUTER', siblings: siblings ?? 'UNION' };
      } else {
        this.expectSymbol('(');
        const node = this.parseJsonTablePlan();
        this.expectSymbol(')');
        plan = { kind: 'specific', node };
      }
    }
    let onError: JsonTableReference['onError'] = 'ERROR';
    if (this.consumeKeyword('ERROR')) {
      this.expectKeyword('ON');
      this.expectKeyword('ERROR');
      onError = 'ERROR';
    } else if (this.consumeKeyword('EMPTY')) {
      this.expectKeyword('ON');
      this.expectKeyword('ERROR');
      onError = 'EMPTY';
    }
    this.expectSymbol(')');
    const alias = this.parseTableAlias();
    const columnAliases = this.isSymbol('(') ? this.parseIdentifierList() : undefined;
    return {
      kind: 'jsonTable',
      input,
      path,
      ...(pathName === undefined ? {} : { pathName }),
      passing,
      columns,
      ...(plan === undefined ? {} : { plan }),
      onError,
      ...(alias === undefined ? {} : { alias }),
      ...(columnAliases === undefined ? {} : { columnAliases }),
    };
  }

  private parseJsonTablePathName(): string {
    const token = this.expectIdentifier('Expected a JSON path name');
    return token.kind === 'identifier' ? token.value.toUpperCase() : token.value;
  }

  private parseJsonTableColumns(): readonly JsonTableColumn[] {
    this.expectSymbol('(');
    const columns: JsonTableColumn[] = [];
    do {
      if (this.consumeKeyword('NESTED')) {
        this.consumeKeyword('PATH');
        const path = this.expectString('Expected a JSON path after NESTED').value;
        let pathName: string | undefined;
        if (this.consumeKeyword('AS')) pathName = this.parseJsonTablePathName();
        this.expectKeyword('COLUMNS');
        columns.push({
          kind: 'nested',
          path,
          ...(pathName === undefined ? {} : { pathName }),
          columns: this.parseJsonTableColumns(),
        } satisfies JsonTableNestedColumns);
        continue;
      }

      const nameToken = this.expectIdentifier('Expected a JSON_TABLE column name');
      const name = nameToken.kind === 'identifier' ? nameToken.value.toUpperCase() : nameToken.value;
      if (this.consumeKeyword('FOR')) {
        this.expectKeyword('ORDINALITY');
        columns.push({ kind: 'ordinality', name });
        continue;
      }

      const type = this.parseCastType();
      let path: string | undefined;
      let formatJson = false;
      let encoding: 'UTF8' | 'UTF16' | 'UTF32' | undefined;
      let wrapper: JsonTableValueColumn['wrapper'];
      let quotes: JsonTableValueColumn['quotes'];
      let onEmpty: JsonTableOnEmpty | undefined;
      let onError: JsonTableOnError | undefined;
      while (true) {
        if (this.isKeyword('FORMAT')) {
          const format = this.parseJsonFormatClause();
          formatJson = format.formatJson;
          encoding = format.encoding;
          continue;
        }
        if (this.consumeKeyword('PATH')) {
          path = this.expectString('Expected a JSON path after PATH').value;
          continue;
        }
        if (this.consumeKeyword('WITHOUT')) {
          this.consumeKeyword('ARRAY');
          this.expectKeyword('WRAPPER');
          wrapper = 'WITHOUT';
          continue;
        }
        if (this.consumeKeyword('WITH')) {
          if (this.consumeKeyword('CONDITIONAL')) wrapper = 'CONDITIONAL';
          else if (this.consumeKeyword('UNCONDITIONAL')) wrapper = 'UNCONDITIONAL';
          else wrapper = 'CONDITIONAL';
          this.consumeKeyword('ARRAY');
          this.expectKeyword('WRAPPER');
          continue;
        }
        if (this.consumeKeyword('KEEP')) {
          this.expectKeyword('QUOTES');
          quotes = 'KEEP';
          if (this.consumeKeyword('ON')) {
            this.expectKeyword('SCALAR');
            this.expectKeyword('STRING');
          }
          continue;
        }
        if (this.consumeKeyword('OMIT')) {
          this.expectKeyword('QUOTES');
          quotes = 'OMIT';
          if (this.consumeKeyword('ON')) {
            this.expectKeyword('SCALAR');
            this.expectKeyword('STRING');
          }
          continue;
        }
        const behavior = this.parseJsonTableColumnBehavior();
        if (behavior === undefined) break;
        if (behavior.target === 'EMPTY') {
          if (onEmpty !== undefined) throw this.error('ON EMPTY was specified more than once');
          onEmpty = behavior.value as JsonTableOnEmpty;
        } else {
          if (onError !== undefined) throw this.error('ON ERROR was specified more than once');
          onError = behavior.value as JsonTableOnError;
        }
      }
      columns.push({
        kind: 'value',
        name,
        type,
        ...(path === undefined ? {} : { path }),
        formatJson,
        ...(encoding === undefined ? {} : { encoding }),
        ...(wrapper === undefined ? {} : { wrapper }),
        ...(quotes === undefined ? {} : { quotes }),
        ...(onEmpty === undefined ? {} : { onEmpty }),
        ...(onError === undefined ? {} : { onError }),
      });
    } while (this.consumeSymbol(','));
    this.expectSymbol(')');
    return columns;
  }

  private parseJsonTableColumnBehavior():
    | { readonly target: 'EMPTY'; readonly value: JsonTableOnEmpty }
    | { readonly target: 'ERROR'; readonly value: JsonTableOnError }
    | undefined {
    const action = this.keywordValue();
    if (action === undefined || !['ERROR', 'NULL', 'EMPTY', 'DEFAULT'].includes(action)) return undefined;
    this.advance();
    let parsedAction: JsonTableOnEmpty['action'] | JsonTableOnError['action'] = action as 'ERROR' | 'NULL' | 'DEFAULT';
    if (action === 'EMPTY') {
      if (this.consumeKeyword('ARRAY')) parsedAction = 'EMPTY ARRAY';
      else {
        parsedAction = this.consumeKeyword('OBJECT') ? 'EMPTY OBJECT' : 'EMPTY ARRAY';
      }
    }
    const expression = action === 'DEFAULT' ? this.parseExpression() : undefined;
    this.expectKeyword('ON');
    const target = this.consumeKeyword('EMPTY') ? 'EMPTY' : (this.expectKeyword('ERROR'), 'ERROR');
    if (target === 'ERROR' && (parsedAction === 'EMPTY ARRAY' || parsedAction === 'EMPTY OBJECT')) {
      throw this.error('EMPTY ARRAY and EMPTY OBJECT are only valid ON EMPTY');
    }
    const value = expression === undefined
      ? { action: parsedAction } as const
      : { action: 'DEFAULT' as const, expression };
    return target === 'EMPTY'
      ? { target, value: value as JsonTableOnEmpty }
      : { target, value: value as JsonTableOnError };
  }

  private parseJsonTablePlan(): JsonTablePlanNode {
    let left = this.parseJsonTablePlanPrimary();
    while (this.isKeyword('CROSS') || this.isKeyword('UNION')) {
      const join = this.advance().value.toUpperCase() as 'CROSS' | 'UNION';
      const right = this.parseJsonTablePlanPrimary();
      if (left.kind === 'siblings' && left.join === join) {
        left = { ...left, siblings: [...left.siblings, right] };
      } else {
        left = { kind: 'siblings', join, siblings: [left, right] };
      }
    }
    return left;
  }

  private parseJsonTablePlanPrimary(): JsonTablePlanNode {
    let node: JsonTablePlanNode;
    if (this.consumeSymbol('(')) {
      node = this.parseJsonTablePlan();
      this.expectSymbol(')');
    } else {
      node = { kind: 'leaf', pathName: this.parseJsonTablePathName() };
    }
    if (node.kind === 'leaf' && (this.isKeyword('OUTER') || this.isKeyword('INNER'))) {
      const join = this.advance().value.toUpperCase() as 'OUTER' | 'INNER';
      const child = this.parseJsonTablePlanPrimary();
      return { kind: 'parentChild', join, parent: node, child };
    }
    return node;
  }

  private parseTableAlias(): string | undefined {
    if (this.consumeKeyword('AS')) return this.expectIdentifier('Expected a table alias').value;
    if (this.current().kind === 'identifier' && !aliasTerminators.has(this.current().value.toUpperCase())
      && !(this.#nearestFromDepth > 0 && this.isKeyword('MATCH'))
      && !(this.isKeyword('TABLESAMPLE') && ['BERNOULLI', 'SYSTEM'].includes(this.peekNext().value.toUpperCase()))) {
      return this.expectIdentifier('Expected a table alias').value;
    }
    if (this.current().kind === 'quotedIdentifier') return this.advance().value;
    return undefined;
  }

  private parsePivotAlias(): string | undefined {
    if (this.consumeKeyword('AS')) return this.parseCanonicalPivotIdentifier();
    if (this.current().kind === 'identifier' && !aliasTerminators.has(this.current().value.toUpperCase())) {
      return this.parseCanonicalPivotIdentifier();
    }
    if (this.current().kind === 'quotedIdentifier') return this.parseCanonicalPivotIdentifier();
    return undefined;
  }

  private parseCanonicalPivotIdentifier(): string {
    const token = this.expectIdentifier('Expected a PIVOT alias');
    return token.kind === 'identifier' ? token.value.toUpperCase() : token.value;
  }

  private parseFromRelation(): FromRelation {
    let relation = this.parseJoinedRelation();
    while (this.consumeSymbol(',')) {
      relation = {
        kind: 'join',
        type: 'CROSS',
        left: relation,
        right: this.parseJoinedRelation(),
      };
    }
    return relation;
  }

  private parseJoinedRelation(): FromRelation {
    let relation: FromRelation = this.parseTableReference();
    while (true) {
      const natural = this.consumeKeyword('NATURAL');
      let type: JoinType | undefined;
      if (this.consumeKeyword('CROSS')) {
        type = 'CROSS';
        this.expectKeyword('JOIN');
      } else if (this.consumeKeyword('INNER')) {
        type = 'INNER';
        this.expectKeyword('JOIN');
      } else if (this.consumeKeyword('LEFT')) {
        type = 'LEFT';
        this.consumeKeyword('OUTER');
        this.expectKeyword('JOIN');
      } else if (this.consumeKeyword('RIGHT')) {
        type = 'RIGHT';
        this.consumeKeyword('OUTER');
        this.expectKeyword('JOIN');
      } else if (this.consumeKeyword('FULL')) {
        type = 'FULL';
        this.consumeKeyword('OUTER');
        this.expectKeyword('JOIN');
      } else if (this.consumeKeyword('JOIN')) {
        type = 'INNER';
      }
      if (type === undefined) {
        if (natural) throw this.error('Expected a JOIN after NATURAL');
        return relation;
      }
      if (natural && type === 'CROSS') throw this.error('NATURAL CROSS JOIN is not supported');

      const right = this.parseTableReference();
      let condition: Expression | undefined;
      let using: readonly string[] | undefined;
      if (type !== 'CROSS') {
        if (this.consumeKeyword('ON')) condition = this.parseExpression();
        else if (this.consumeKeyword('USING')) using = this.parseIdentifierList();
        else if (natural) {
          // NATURAL JOIN derives its equality columns during planning.
        }
        else throw this.error('Expected ON after JOIN');
      }
      if (natural && (condition !== undefined || using !== undefined)) {
        throw this.error('NATURAL JOIN cannot also specify ON or USING');
      }
      relation = {
        kind: 'join',
        type,
        left: relation,
        right,
        ...(condition === undefined ? {} : { condition }),
        ...(using === undefined ? {} : { using }),
        ...(natural ? { natural: true } : {}),
      };
    }
  }

  private parseLimit(): number {
    return this.parseIntegerCount('LIMIT', true);
  }

  private parseIntegerCount(clause: string, allowZero: boolean): number {
    const token = this.current();
    if (token.kind !== 'number' || !/^\d+$/.test(token.value)) {
      throw this.error(`${clause} requires a ${allowZero ? 'non-negative' : 'positive'} integer`);
    }
    const value = Number(token.value);
    if (!Number.isSafeInteger(value)) throw this.error(`${clause} is outside the supported integer range`);
    if (!allowZero && value === 0) throw this.error(`${clause} requires a positive integer`);
    this.advance();
    return value;
  }

  private parseFetch(): NonNullable<QueryStatement['fetch']> {
    if (!this.consumeKeyword('FIRST') && !this.consumeKeyword('NEXT')) {
      throw this.error('Expected FIRST or NEXT after FETCH');
    }
    const count = this.current().kind === 'number' ? this.parseIntegerCount('FETCH', false) : 1;
    if (!this.consumeKeyword('ROW') && !this.consumeKeyword('ROWS')) {
      throw this.error('Expected ROW or ROWS after FETCH count');
    }
    let withTies: boolean;
    if (this.consumeKeyword('ONLY')) withTies = false;
    else if (this.consumeKeyword('WITH')) {
      this.expectKeyword('TIES');
      withTies = true;
    } else throw this.error('Expected ONLY or WITH TIES after FETCH row count');
    return { count, withTies };
  }

  private parseExpression(minPrecedence = 0): Expression {
    const start = this.current().position;
    this.#expressionDepth++;
    if (this.#expressionDepth > 32) {
      this.#expressionDepth--;
      throw this.error('SQL expression exceeds the nesting limit of 32');
    }
    try {
      const expression = this.parseExpressionCore(minPrecedence);
      this.recordPivotExpression(expression, start);
      return expression;
    } finally {
      this.#expressionDepth--;
    }
  }

  private parseExpressionCore(minPrecedence: number): Expression {
    const lambdaParameters = minPrecedence === 0 ? this.parseLambdaParameters() : undefined;
    if (lambdaParameters !== undefined) {
      return {
        kind: 'call',
        name: '__lambda__',
        arguments: [this.parseExpression()],
        lambdaParameters,
      };
    }
    let left = this.parsePrefix();
    while (true) {
      if (minPrecedence <= 7 && this.consumeSymbol('.')) {
        const field = this.expectIdentifier('Expected a ROW field name after .').value;
        left = { kind: 'call', name: '__field__', arguments: [left, { kind: 'literal', value: field }] };
        continue;
      }
      if (minPrecedence <= 7 && this.consumeSymbol('[')) {
        const index = this.parseExpression();
        this.expectSymbol(']');
        left = { kind: 'call', name: '__subscript__', arguments: [left, index] };
        continue;
      }
      if (this.isKeyword('IS') && 3 >= minPrecedence) {
        this.advance();
        const negated = this.consumeKeyword('NOT');
        if (this.consumeKeyword('NULL')) {
          left = { kind: 'isNull', expression: left, negated };
        } else {
          this.expectKeyword('DISTINCT');
          this.expectKeyword('FROM');
          left = {
            kind: 'isDistinctFrom',
            left,
            right: this.parseExpression(4),
            negated,
          };
        }
        continue;
      }

      const negatedPredicate = this.isKeyword('NOT')
        && this.peekNext().kind === 'identifier'
        && ['IN', 'BETWEEN', 'LIKE'].includes(this.peekNext().value.toUpperCase());
      const predicate = negatedPredicate ? this.peekNext().value.toUpperCase() : this.keywordValue();
      if ((predicate === 'IN' || predicate === 'BETWEEN' || predicate === 'LIKE') && 3 >= minPrecedence) {
        if (negatedPredicate) this.advance();
        this.advance();
        if (predicate === 'IN') {
          if (this.parenthesizedQueryStarts()) {
            const query = this.parseParenthesizedQuery();
            left = { kind: 'inSubquery', value: left, query, negated: negatedPredicate };
          } else {
            this.expectSymbol('(');
            if (this.consumeSymbol(')')) throw this.error('IN requires at least one value');
            const values = this.parseExpressionList();
            this.expectSymbol(')');
            left = { kind: 'in', value: left, values, negated: negatedPredicate };
          }
        } else if (predicate === 'BETWEEN') {
          let symmetric = false;
          if (this.consumeKeyword('SYMMETRIC')) symmetric = true;
          else this.consumeKeyword('ASYMMETRIC');
          const lower = this.parseExpression(4);
          this.expectKeyword('AND');
          const upper = this.parseExpression(4);
          left = { kind: 'between', value: left, lower, upper, negated: negatedPredicate, symmetric };
        } else {
          const pattern = this.parseExpression(4);
          const escape = this.consumeKeyword('ESCAPE') ? this.parseExpression(4) : undefined;
          left = {
            kind: 'like',
            value: left,
            pattern,
            ...(escape === undefined ? {} : { escape }),
            negated: negatedPredicate,
          };
        }
        continue;
      }

      if (minPrecedence <= 7 && this.isKeyword('AT') && this.peekNext().value.toUpperCase() === 'TIME') {
        this.advance();
        this.expectKeyword('TIME');
        this.expectKeyword('ZONE');
        const zone = this.parseExpression(7);
        left = { kind: 'call', name: '__at_time_zone__', arguments: [left, zone] };
        continue;
      }

      if (minPrecedence <= 7 && this.isKeyword('AT') && this.peekNext().value.toUpperCase() === 'LOCAL') {
        this.advance();
        this.expectKeyword('LOCAL');
        left = { kind: 'call', name: '__at_local__', arguments: [left] };
        continue;
      }

      if (minPrecedence <= 3 && this.consumeKeyword('OVERLAPS')) {
        const right = this.parseExpression(4);
        left = { kind: 'call', name: '__overlaps__', arguments: [left, right] };
        continue;
      }

      const operator = this.binaryOperator();
      const precedence = operator === undefined ? -1 : precedenceOf(operator);
      if (operator === undefined || precedence < minPrecedence) break;
      this.advance();
      if (isSqlComparisonOperator(operator)
        && (this.isKeyword('ALL') || this.isKeyword('ANY') || this.isKeyword('SOME'))) {
        const token = this.advance();
        if (!this.parenthesizedQueryStarts()) {
          throw new SqlParseError(`${token.value.toUpperCase()} requires a subquery in parentheses`, token.position);
        }
        const query = this.parseParenthesizedQuery();
        const expression: QuantifiedComparisonExpression = {
          kind: 'quantifiedComparison',
          value: left,
          operator,
          quantifier: token.value.toUpperCase() === 'ALL' ? 'ALL' : 'ANY',
          source: { kind: 'query', query },
        };
        left = expression;
        continue;
      }
      const right = this.parseExpression(precedence + 1);
      left = { kind: 'binary', operator, left, right };
    }
    return left;
  }

  private parseLambdaParameters(): readonly string[] | undefined {
    const start = this.#index;
    const current = this.tokens[start];
    const next = this.tokens[start + 1];
    if ((current?.kind === 'identifier' || current?.kind === 'quotedIdentifier')
      && next?.kind === 'symbol' && next.value === '->') {
      this.#index += 2;
      return [current.value];
    }
    if (current?.kind !== 'symbol' || current.value !== '(') return undefined;

    const parameters: string[] = [];
    let index = start + 1;
    while (true) {
      const parameter = this.tokens[index];
      if (parameter?.kind !== 'identifier' && parameter?.kind !== 'quotedIdentifier') return undefined;
      parameters.push(parameter.value);
      index++;
      const separator = this.tokens[index];
      if (separator?.kind === 'symbol' && separator.value === ',') {
        index++;
        continue;
      }
      if (separator?.kind !== 'symbol' || separator.value !== ')') return undefined;
      const arrow = this.tokens[index + 1];
      if (arrow?.kind !== 'symbol' || arrow.value !== '->') return undefined;
      if (new Set(parameters.map((parameterName) => parameterName.toLowerCase())).size !== parameters.length) {
        throw new SqlParseError('Lambda parameter names must be unique', current.position);
      }
      this.#index = index + 2;
      return parameters;
    }
  }

  private recordPivotExpression(expression: Expression, start: number): void {
    if (this.pivotExpressionSources !== undefined && !this.pivotExpressionSources.has(expression)) {
      this.pivotExpressionSources.set(expression, this.source.slice(start, this.current().position).trim());
    }
  }

  private parsePrefix(): Expression {
    const start = this.current().position;
    const expression = this.parsePrefixCore();
    this.recordPivotExpression(expression, start);
    return expression;
  }

  private parsePrefixCore(): Expression {
    if (this.consumeKeyword('NOT')) return { kind: 'unary', operator: 'NOT', expression: this.parseExpression(3) };
    if (this.consumeSymbol('+')) return { kind: 'unary', operator: '+', expression: this.parseExpression(6) };
    if (this.isSymbol('-') && this.peekNext().kind === 'number' && /^\d+$/.test(this.peekNext().value)) {
      const minus = this.advance();
      const number = this.advance();
      const value = -BigInt(number.value);
      if (value < -(1n << 63n) || value > (1n << 63n) - 1n) {
        throw new SqlParseError('Integer literal is outside the BIGINT range', minus.position);
      }
      return { kind: 'literal', value, type: value >= -2_147_483_648n ? 'integer' : 'bigint' };
    }
    if (this.consumeSymbol('-')) return { kind: 'unary', operator: '-', expression: this.parseExpression(6) };
    if (this.isSymbol('(') && this.parenthesizedQueryStarts()) {
      return { kind: 'scalarSubquery', query: this.parseParenthesizedQuery() };
    }
    if (this.consumeSymbol('(')) {
      const expression = this.parseExpression();
      if (this.consumeSymbol(',')) {
        const values = [expression, ...this.parseExpressionList()];
        this.expectSymbol(')');
        return { kind: 'call', name: 'row', arguments: values };
      }
      this.expectSymbol(')');
      let disambiguated: Expression = expression;
      if (expression.kind === 'call'
        && expression.intervalQualifierCast === true
        && expression.ambiguousIntervalAlias !== undefined) {
        const { ambiguousIntervalAlias, ...withoutAmbiguousAlias } = expression;
        if (ambiguousIntervalAlias !== undefined) disambiguated = withoutAmbiguousAlias;
      }
      return this.parseIntervalQualifierSuffix(disambiguated);
    }

    const token = this.current();
    if (token.kind === 'symbol' && token.value === '?' && this.preserveParameterMarkers) {
      this.advance();
      return { kind: 'literal', value: null, parameterIndex: this.parameterIndex.value++ };
    }
    if (token.kind === 'number') {
      this.advance();
      if (/^\d+$/.test(token.value)) {
        const integer = BigInt(token.value);
        if (integer > (1n << 63n) - 1n) throw new SqlParseError('Integer literal is outside the BIGINT range', token.position);
        return { kind: 'literal', value: integer, type: integer <= 2_147_483_647n ? 'integer' : 'bigint' };
      }
      if (token.value.includes('.') && !/[eE]/.test(token.value)) {
        try {
          return { kind: 'literal', value: decimalFromNumericLiteral(token.value) };
        } catch (error) {
          throw new SqlParseError(error instanceof Error ? error.message : String(error), token.position);
        }
      }
      const number = Number(token.value);
      return { kind: 'literal', value: number, type: 'double' };
    }
    if (token.kind === 'string') {
      this.advance();
      return { kind: 'literal', value: token.value, type: varcharType(codePointLength(token.value)) };
    }
    if (token.kind === 'identifier') {
      if (this.isKeyword('AUTO')) throw this.error('Expected an expression');
      if (this.consumeKeyword('EXISTS')) {
        if (!this.isSymbol('(')) throw this.error('EXISTS requires a subquery in parentheses');
        return { kind: 'existsSubquery', query: this.parseParenthesizedQuery() };
      }
      if (this.isKeyword('CASE')) return this.parseCase();
      if (this.consumeKeyword('NULL')) return { kind: 'literal', value: null };
      if (this.consumeKeyword('TRUE')) return { kind: 'literal', value: true };
      if (this.consumeKeyword('FALSE')) return { kind: 'literal', value: false };
      const name = this.advance().value;
      const upperName = name.toUpperCase();
      if ([
        'CURRENT_CATALOG', 'CURRENT_DATE', 'CURRENT_PATH', 'CURRENT_SCHEMA', 'CURRENT_TIME',
        'CURRENT_TIMESTAMP', 'CURRENT_USER', 'LOCALTIME', 'LOCALTIMESTAMP',
      ].includes(upperName)) {
        let arguments_: Expression[] = [];
        if (this.consumeSymbol('(')) {
          if (!this.consumeSymbol(')')) {
            arguments_ = [this.parseExpression()];
            this.expectSymbol(')');
          }
        }
        return { kind: 'call', name: name.toLowerCase(), arguments: arguments_ };
      }
      if (upperName === 'JSON' && this.current().kind === 'string') {
        const literal = this.advance();
        try {
          return { kind: 'literal', value: parseJsonText(literal.value) };
        } catch (error) {
          throw new SqlParseError(error instanceof Error ? error.message : String(error), literal.position);
        }
      }
      if ((upperName === 'CHAR' || upperName === 'VARCHAR') && this.current().kind === 'string') {
        const literal = this.advance();
        const length = [...literal.value].length;
        return {
          kind: 'call',
          name: 'cast',
          arguments: [{ kind: 'literal', value: literal.value }],
          castType: upperName === 'CHAR' ? charType(length) : 'varchar',
        };
      }
      if (['TINYINT', 'SMALLINT', 'INTEGER', 'BIGINT', 'REAL', 'DOUBLE', 'BOOLEAN'].includes(upperName)
        && this.current().kind === 'string') {
        const literal = this.advance();
        return {
          kind: 'call',
          name: 'cast',
          arguments: [{ kind: 'literal', value: literal.value }],
          castType: upperName.toLowerCase() as TrinoType,
        };
      }
      if (upperName === 'INTERVAL') {
        const literal = this.current();
        if (literal.kind !== 'string') throw new SqlParseError('INTERVAL requires a string literal', literal.position);
        this.advance();
        const type = this.parseIntervalQualifier();
        try {
          return { kind: 'literal', value: parseIntervalLiteral(literal.value, type) };
        } catch (error) {
          throw new SqlParseError(error instanceof Error ? error.message : String(error), literal.position);
        }
      }
      if (upperName === 'ARRAY' && this.consumeSymbol('[')) {
        const arguments_ = this.consumeSymbol(']') ? [] : this.parseExpressionList();
        if (arguments_.length > 0) this.expectSymbol(']');
        return { kind: 'call', name: 'array', arguments: arguments_ };
      }
      const withTimeZone = (upperName === 'TIME' || upperName === 'TIMESTAMP') && this.consumeKeyword('WITH')
        ? (this.expectKeyword('TIME'), this.expectKeyword('ZONE'), true)
        : false;
      if (['DATE', 'TIME', 'TIMESTAMP'].includes(upperName) && this.current().kind === 'string') {
        const literal = this.advance();
        try {
          return {
            kind: 'literal',
            value: temporalLiteral(
              literal.value,
              upperName.toLowerCase() as 'date' | 'time' | 'timestamp',
              withTimeZone,
            ),
          };
        } catch (error) {
          throw new TrinoSqlError('INVALID_LITERAL', error instanceof Error ? error.message : String(error));
        }
      }
      if (name.toUpperCase() === 'DECIMAL' && this.current().kind === 'string') {
        const literal = this.advance();
        try {
          return { kind: 'literal', value: decimalFromNumericLiteral(literal.value) };
        } catch (error) {
          throw new SqlParseError(error instanceof Error ? error.message : String(error), literal.position);
        }
      }
      if (name.toUpperCase() === 'NUMBER' && this.current().kind === 'string') {
        const literal = this.advance();
        try {
          return { kind: 'literal', value: numberFromString(literal.value) };
        } catch (error) {
          throw new SqlParseError(error instanceof Error ? error.message : String(error), literal.position);
        }
      }
      if (name.toUpperCase() === 'UUID' && this.current().kind === 'string') {
        const literal = this.advance();
        return {
          kind: 'call',
          name: 'cast',
          arguments: [{ kind: 'literal', value: literal.value }],
          castType: 'uuid',
        };
      }
      if (name.toUpperCase() === 'X' && this.current().kind === 'string') {
        const literal = this.advance();
        const hex = literal.value.replace(/\s/g, '');
        if (hex.length % 2 !== 0 || !/^[\da-f]*$/i.test(hex)) {
          throw new SqlParseError('Binary literal must contain an even number of hexadecimal digits', literal.position);
        }
        return { kind: 'literal', value: new Uint8Array(Buffer.from(hex, 'hex')) };
      }
      if (name.toUpperCase() === 'CAST' || name.toUpperCase() === 'TRY_CAST') {
        this.expectSymbol('(');
        const expression = this.parseExpression();
        this.expectKeyword('AS');
        const castType = this.parseCastType();
        this.expectSymbol(')');
        return {
          kind: 'call',
          name: 'cast',
          arguments: [expression],
          castType,
          ...(name.toUpperCase() === 'TRY_CAST' ? { tryCast: true } : {}),
        };
      }
      const parts = [name];
      let quoted = false;
      while (this.consumeSymbol('.')) {
        if (this.consumeSymbol('*')) return { kind: 'star', qualifier: parts.join('.') };
        const part = this.expectIdentifier('Expected a column name after .');
        parts.push(part.value);
        quoted = part.kind === 'quotedIdentifier';
      }
      if (this.consumeSymbol('(')) return this.parseFunctionCall(parts.join('.'), quoted && parts.length === 1);
      return { kind: 'column', parts, ...(quoted ? { quoted: true } : {}) };
    }
    if (token.kind === 'quotedIdentifier') {
      const name = this.advance().value;
      const parts = [name];
      let quoted = true;
      while (this.consumeSymbol('.')) {
        if (this.consumeSymbol('*')) return { kind: 'star', qualifier: parts.join('.') };
        const part = this.expectIdentifier('Expected a column name after .');
        parts.push(part.value);
        quoted = part.kind === 'quotedIdentifier';
      }
      if (this.consumeSymbol('(')) return this.parseFunctionCall(parts.join('.'), quoted && parts.length === 1);
      return { kind: 'column', parts, ...(quoted ? { quoted: true } : {}) };
    }
    if (this.consumeSymbol('*')) return { kind: 'star' };
    throw this.error(`Expected an expression, found ${token.value || 'end of input'}`);
  }

  private parseFunctionCall(name: string, quoted = false): Expression {
    const expression = this.parseCall(name, quoted);
    if (expression.kind !== 'call') return expression;
    const inlineFunctions = this.inlineFunctionScope.get(name.toLowerCase());
    return inlineFunctions === undefined ? expression : { ...expression, inlineFunctions };
  }

  private parseIntervalQualifierSuffix(expression: Expression): Expression {
    const start = this.current();
    if (start.kind !== 'identifier'
      || !['day', 'hour', 'minute', 'second'].includes(start.value.toLowerCase())) return expression;

    let nextIndex = this.#index + 1;
    const hasLeadingPrecision = this.tokens[nextIndex]?.kind === 'symbol' && this.tokens[nextIndex]?.value === '(';
    if (hasLeadingPrecision) {
      while (nextIndex < this.tokens.length
        && !(this.tokens[nextIndex]?.kind === 'symbol' && this.tokens[nextIndex]?.value === ')')) nextIndex++;
      nextIndex++;
    }
    const hasRange = this.tokens[nextIndex]?.kind === 'identifier'
      && this.tokens[nextIndex]?.value.toUpperCase() === 'TO';
    const isBareQualifier = !hasLeadingPrecision && !hasRange;
    const type = this.parseIntervalQualifier(true);
    return {
      kind: 'call',
      name: 'cast',
      arguments: [expression],
      castType: type,
      intervalQualifierCast: true,
      ...(isBareQualifier ? { ambiguousIntervalAlias: start.value } : {}),
    };
  }

  private parseCastType(): TrinoType {
    const token = this.expectIdentifier('Expected a type after AS');
    const name = token.value.toUpperCase();
    if (name === 'INTERVAL') return this.parseIntervalQualifier(true);
    if (name === 'ARRAY') {
      this.expectSymbol('(');
      const elementType = this.parseCastType();
      this.expectSymbol(')');
      return arrayType(elementType);
    }
    if (name === 'MAP') {
      this.expectSymbol('(');
      const keyType = this.parseCastType();
      this.expectSymbol(',');
      const valueType = this.parseCastType();
      this.expectSymbol(')');
      return mapType(keyType, valueType);
    }
    if (name === 'ROW') {
      this.expectSymbol('(');
      const fields: RowTypeField[] = [];
      if (!this.consumeSymbol(')')) {
        do fields.push(this.parseRowTypeField()); while (this.consumeSymbol(','));
        this.expectSymbol(')');
      }
      return rowType(fields);
    }
    if (name === 'DOUBLE' && this.consumeKeyword('PRECISION')) return 'double';
    if (name === 'DATE') return 'date';
    if (name === 'VARCHAR') {
      let length: number | undefined;
      if (this.consumeSymbol('(')) {
        length = this.parseTypeParameter('VARCHAR length');
        this.expectSymbol(')');
        if (length > MAX_VARCHAR_LENGTH) {
          throw new SqlParseError(`VARCHAR length must not exceed ${MAX_VARCHAR_LENGTH}`, token.position);
        }
      }
      return varcharType(length);
    }
    if (name === 'CHAR') {
      const hasLength = this.consumeSymbol('(');
      const length = hasLength ? this.parseTypeParameter('CHAR length') : 1;
      if (hasLength) this.expectSymbol(')');
      if (length > MAX_CHAR_LENGTH) {
        throw new SqlParseError(`CHAR length must not exceed ${MAX_CHAR_LENGTH}`, token.position);
      }
      return charType(length);
    }
    if (name === 'TIME' || name === 'TIMESTAMP') {
      const hasPrecision = this.consumeSymbol('(');
      const precision = hasPrecision ? this.parseTypeParameter('Temporal precision') : 3;
      if (hasPrecision) this.expectSymbol(')');
      if (precision < 0 || precision > 12) {
        throw new SqlParseError('Temporal precision must be between 0 and 12', token.position);
      }
      const withTimeZone = this.consumeKeyword('WITH');
      if (withTimeZone) {
        this.expectKeyword('TIME');
        this.expectKeyword('ZONE');
      }
      return temporalType(name.toLowerCase() as 'time' | 'timestamp', precision, withTimeZone);
    }
    if (name === 'DECIMAL') {
      this.expectSymbol('(');
      const precision = this.parseTypeParameter('Decimal precision');
      const scale = this.consumeSymbol(',') ? this.parseTypeParameter('Decimal scale') : 0;
      this.expectSymbol(')');
      if (precision < 1 || precision > 38) throw new SqlParseError('Decimal precision must be between 1 and 38', token.position);
      if (scale < 0 || scale > precision) throw new SqlParseError('Decimal scale must be between 0 and precision', token.position);
      return decimalType(precision, scale);
    }
    if (name === 'QDIGEST') {
      this.expectSymbol('(');
      const valueType = this.parseCastType();
      this.expectSymbol(')');
      if (valueType !== 'bigint' && valueType !== 'real' && valueType !== 'double') {
        throw new SqlParseError('Unsupported QDigest value type', token.position);
      }
      return `qdigest(${valueType})`;
    }
    switch (name) {
      case 'TINYINT': return 'tinyint';
      case 'SMALLINT': return 'smallint';
      case 'INTEGER':
      case 'INT': return 'integer';
      case 'BIGINT': return 'bigint';
      case 'REAL': return 'real';
      case 'DOUBLE': return 'double';
      case 'NUMBER': return 'number';
      case 'BOOLEAN': return 'boolean';
      case 'VARCHAR': return 'varchar';
      case 'JSON': return 'json';
      case 'UUID': return 'uuid';
      case 'VARBINARY': return 'varbinary';
      case 'HYPERLOGLOG': return 'hyperloglog';
      case 'P4HYPERLOGLOG': return 'p4hyperloglog';
      case 'TDIGEST': return 'tdigest';
      case 'SETDIGEST': return 'setdigest';
      case 'GEOMETRY': return 'geometry';
      case 'SPHERICALGEOGRAPHY': return 'sphericalgeography';
      case 'BINGTILE': return 'bingtile';
      case 'KDBTREE': return 'kdbtree';
      case 'COLOR': return 'color';
      case 'VARIANT': return 'variant';
      default: throw new SqlParseError(`CAST to ${token.value} is not supported`, token.position);
    }
  }

  private parseTypeParameter(description: string): number {
    const token = this.current();
    if (token.kind !== 'number' || !/^\d+$/.test(token.value)) {
      throw new SqlParseError(`${description} must be a non-negative integer`, token.position);
    }
    this.advance();
    const value = Number(token.value);
    if (!Number.isSafeInteger(value)) throw new SqlParseError(`${description} is outside the supported range`, token.position);
    return value;
  }

  private parseIntervalQualifier(defaultPrecision = false): ReturnType<typeof intervalTypeFromParts> {
    const startToken = this.expectIdentifier('Expected an interval field');
    const start = startToken.value.toLowerCase() as IntervalUnit;
    if (!['year', 'month', 'day', 'hour', 'minute', 'second'].includes(start)) {
      throw new SqlParseError('Unsupported interval field ' + startToken.value, startToken.position);
    }
    const hasStartPrecision = this.consumeSymbol('(');
    const startPrecision = hasStartPrecision ? this.parseTypeParameter('Interval precision') : undefined;
    const startFractionalPrecision = hasStartPrecision && this.consumeSymbol(',')
      ? this.parseTypeParameter('Interval fractional precision')
      : undefined;
    if (hasStartPrecision) this.expectSymbol(')');
    if (startFractionalPrecision !== undefined && start !== 'second') {
      throw new SqlParseError('Only SECOND accepts a second precision parameter', startToken.position);
    }
    let end: IntervalUnit = start;
    let endPrecision: number | undefined;
    if (this.consumeKeyword('TO')) {
      const endToken = this.expectIdentifier('Expected an interval field after TO');
      end = endToken.value.toLowerCase() as IntervalUnit;
      if (!['year', 'month', 'day', 'hour', 'minute', 'second'].includes(end)) {
        throw new SqlParseError('Unsupported interval field ' + endToken.value, endToken.position);
      }
      const hasEndPrecision = this.consumeSymbol('(');
      endPrecision = hasEndPrecision ? this.parseTypeParameter('Interval fractional precision') : undefined;
      if (hasEndPrecision) this.expectSymbol(')');
      if (end === start) throw new SqlParseError('The ending interval field must follow the starting field', endToken.position);
      if (endPrecision !== undefined && end !== 'second') {
        throw new SqlParseError('Fractional precision is only valid for SECOND', endToken.position);
      }
    }
    const leadingPrecision = startPrecision ?? (defaultPrecision ? 2 : undefined);
    const fractionalPrecision = start === 'second'
      ? startFractionalPrecision ?? (defaultPrecision ? 6 : undefined)
      : end === 'second' ? endPrecision ?? (defaultPrecision ? 6 : undefined) : undefined;
    try {
      return intervalTypeFromParts(start, end, leadingPrecision, fractionalPrecision);
    } catch (error) {
      throw new SqlParseError(error instanceof Error ? error.message : String(error), startToken.position);
    }
  }

  private parseRowTypeField(): RowTypeField {
    const first = this.current();
    if (first.kind === 'quotedIdentifier') {
      const name = this.advance().value;
      return { name, type: this.parseCastType() };
    }
    const isType = first.kind === 'identifier' && rowTypeWords.has(first.value.toUpperCase());
    const next = this.peekNext();
    const hasTypeSyntax = next.kind === 'symbol' && next.value === '(';
    const isAnonymousType = isType && (next.kind === 'symbol' && [',', ')'].includes(next.value)
      || isType && hasTypeSyntax
      || isType && first.value.toUpperCase() === 'INTERVAL' && next.kind === 'identifier'
      || isType && ['TIME', 'TIMESTAMP'].includes(first.value.toUpperCase()) && next.kind === 'identifier' && next.value.toUpperCase() === 'WITH');
    if (!isAnonymousType) {
      const name = this.expectIdentifier('Expected a ROW field name').value;
      return { name, type: this.parseCastType() };
    }
    return { type: this.parseCastType() };
  }

  private parseCall(name: string, quoted = false): Expression {
    if (name.toUpperCase() === 'EXTRACT') {
      const fieldToken = this.expectIdentifier('Expected an extraction field after EXTRACT(');
      this.expectKeyword('FROM');
      const argument = this.parseExpression();
      this.expectSymbol(')');
      return {
        kind: 'call',
        name: fieldToken.value.toLowerCase(),
        arguments: [argument],
      };
    }
    if (['JSON_EXISTS', 'JSON_QUERY', 'JSON_VALUE'].includes(name.toUpperCase())) {
      return this.parseJsonFunction(name);
    }
    let functionName = name;
    const args: Expression[] = [];
    let distinct = false;
    let aggregateOrderBy: ReturnType<Parser['parseOrderBy']> | undefined;
    let aggregateFilter: Expression | undefined;
    let listaggOptions: ListaggOptions | undefined;
    const upperName = name.toUpperCase();
    if (upperName === 'NORMALIZE' && !quoted) {
      args.push(this.parseExpression());
      let form = 'NFC';
      if (this.consumeSymbol(',')) {
        const token = this.current();
        if (token.kind !== 'identifier' || !['NFC', 'NFD', 'NFKC', 'NFKD'].includes(token.value.toUpperCase())) {
          throw this.error('Expected a Unicode normalization form');
        }
        form = this.advance().value;
      }
      args.push({ kind: 'literal', value: form });
      this.expectSymbol(')');
    } else if (upperName === 'LISTAGG') {
      distinct = this.consumeKeyword('DISTINCT');
      if (!distinct) this.consumeKeyword('ALL');
      args.push(this.parseExpression());
      const separator = this.consumeSymbol(',') ? this.expectString('Expected a separator string').value : '';
      let overflowError = true;
      let filler = '...';
      let withCount = false;
      if (this.consumeKeyword('ON')) {
        this.expectKeyword('OVERFLOW');
        if (!this.consumeKeyword('ERROR')) {
          this.expectKeyword('TRUNCATE');
          overflowError = false;
          if (this.current().kind === 'string') filler = this.advance().value;
          if (this.consumeKeyword('WITH')) withCount = true;
          else this.expectKeyword('WITHOUT');
          this.expectKeyword('COUNT');
        }
      }
      listaggOptions = { separator, overflowError, filler, withCount };
      this.expectSymbol(')');
      this.expectKeyword('WITHIN');
      this.expectKeyword('GROUP');
      this.expectSymbol('(');
      this.expectKeyword('ORDER');
      this.expectKeyword('BY');
      aggregateOrderBy = this.parseOrderBy();
      this.expectSymbol(')');
    } else if (upperName === 'SUBSTRING' || upperName === 'SUBSTR') {
      if (!this.consumeSymbol(')')) {
        args.push(this.parseExpression());
        if (this.consumeKeyword('FROM')) {
          args.push(this.parseExpression());
          if (this.consumeKeyword('FOR')) args.push(this.parseExpression());
          this.expectSymbol(')');
        } else {
          while (this.consumeSymbol(',')) args.push(this.parseExpression());
          this.expectSymbol(')');
        }
      }
    } else if (upperName === 'TRIM' && !this.isSymbol(')')) {
      const specification = this.consumeKeyword('LEADING')
        ? 'leading'
        : this.consumeKeyword('TRAILING')
          ? 'trailing'
          : (this.consumeKeyword('BOTH'), 'both');
      if (this.consumeKeyword('FROM')) {
        functionName = `__trim_${specification}__`;
        args.push(this.parseExpression());
        this.expectSymbol(')');
      } else {
        const first = this.parseExpression();
        if (this.consumeKeyword('FROM')) {
          functionName = `__trim_${specification}__`;
          const source = this.parseExpression();
          args.push(source, first);
          this.expectSymbol(')');
        } else {
          args.push(first);
          while (this.consumeSymbol(',')) args.push(this.parseExpression());
          this.expectSymbol(')');
        }
      }
    } else if (!this.consumeSymbol(')')) {
      distinct = this.consumeKeyword('DISTINCT');
      const all = !distinct && this.consumeKeyword('ALL');
      if ((distinct || all) && this.isSymbol('*')) throw this.error('Expected an expression');
      do args.push(this.parseExpression()); while (this.consumeSymbol(','));
      if (this.consumeKeyword('ORDER')) {
        this.expectKeyword('BY');
        aggregateOrderBy = this.parseOrderBy();
      }
      this.expectSymbol(')');
    }
    if (this.consumeKeyword('FILTER')) {
      this.expectSymbol('(');
      this.expectKeyword('WHERE');
      aggregateFilter = this.parseExpression();
      this.expectSymbol(')');
    }
    let nullTreatment: 'RESPECT' | 'IGNORE' | undefined;
    if (this.consumeKeyword('IGNORE')) {
      this.expectKeyword('NULLS');
      nullTreatment = 'IGNORE';
    } else if (this.consumeKeyword('RESPECT')) {
      this.expectKeyword('NULLS');
      nullTreatment = 'RESPECT';
    }
    let over: WindowReference | undefined;
    if (this.consumeKeyword('OVER')) {
      over = this.isSymbol('(')
        ? { kind: 'specification', specification: this.parseWindowSpecification() }
        : { kind: 'named', name: this.expectIdentifier('Expected a window name after OVER').value };
    } else if (nullTreatment !== undefined) {
      throw this.error('IGNORE NULLS and RESPECT NULLS require OVER');
    }
    return {
      kind: 'call',
      name: functionName,
      arguments: args,
      ...(distinct ? { distinct: true } : {}),
      ...(aggregateOrderBy === undefined ? {} : { aggregateOrderBy }),
      ...(listaggOptions === undefined ? {} : { listaggOptions }),
      ...(aggregateFilter === undefined ? {} : { aggregateFilter }),
      ...(nullTreatment === undefined ? {} : { nullTreatment }),
      ...(over === undefined ? {} : { over }),
    };
  }

  private parseJsonFunction(name: string): Expression {
    const kind = name.toLowerCase().slice('json_'.length) as JsonFunctionSpecification['kind'];
    const arguments_: Expression[] = [this.parseExpression()];
    const inputFormat = this.parseJsonFormatClause();
    this.expectSymbol(',');
    const path = this.parseExpression();
    if (path.kind !== 'literal' || typeof path.value !== 'string') {
      throw this.error('SQL/JSON path must be a string literal');
    }
    arguments_.push(path);

    const passing: JsonFunctionSpecification['passing'][number][] = [];
    if (this.consumeKeyword('PASSING')) {
      do {
        const value = this.parseExpression();
        const format = this.parseJsonFormatClause();
        this.expectKeyword('AS');
        const nameToken = this.expectIdentifier('Expected a variable name after AS in PASSING');
        const index = arguments_.length;
        arguments_.push(value);
        passing.push({
          name: nameToken.kind === 'identifier' ? nameToken.value.toUpperCase() : nameToken.value,
          argumentIndex: index,
          formatJson: format.formatJson,
          ...(format.encoding === undefined ? {} : { encoding: format.encoding }),
        });
      } while (this.consumeSymbol(','));
    }

    let returningType: TrinoType | undefined;
    let outputEncoding: JsonFunctionSpecification['outputEncoding'];
    if (kind !== 'exists' && this.consumeKeyword('RETURNING')) {
      returningType = this.parseCastType();
      if (kind === 'query' && this.current().kind === 'identifier' && this.isKeyword('FORMAT')) {
        const outputFormat = this.parseJsonFormatClause();
        outputEncoding = outputFormat.encoding;
      }
    }

    let wrapper: JsonFunctionSpecification['wrapper'];
    let quotes: JsonFunctionSpecification['quotes'];
    if (kind === 'query') {
      if (this.consumeKeyword('WITHOUT')) {
        this.consumeKeyword('ARRAY');
        this.expectKeyword('WRAPPER');
        wrapper = 'WITHOUT';
      } else if (this.consumeKeyword('WITH')) {
        wrapper = this.consumeKeyword('UNCONDITIONAL')
          ? 'UNCONDITIONAL'
          : (this.consumeKeyword('CONDITIONAL'), 'CONDITIONAL');
        this.consumeKeyword('ARRAY');
        this.expectKeyword('WRAPPER');
      }
      if (this.consumeKeyword('KEEP')) {
        this.expectKeyword('QUOTES');
        quotes = 'KEEP';
        if (this.consumeKeyword('ON')) {
          this.expectKeyword('SCALAR');
          this.expectKeyword('STRING');
        }
      } else if (this.consumeKeyword('OMIT')) {
        this.expectKeyword('QUOTES');
        quotes = 'OMIT';
        if (this.consumeKeyword('ON')) {
          this.expectKeyword('SCALAR');
          this.expectKeyword('STRING');
        }
      }
    }

    let onEmpty: JsonFunctionBehavior | undefined;
    let onError: JsonFunctionBehavior | undefined;
    while (true) {
      const behavior = this.parseJsonBehavior(kind, arguments_);
      if (behavior === undefined) break;
      const target = behavior.target;
      if (target === 'EMPTY') {
        if (onEmpty !== undefined) throw this.error('ON EMPTY was specified more than once');
        onEmpty = behavior.value;
      } else {
        if (onError !== undefined) throw this.error('ON ERROR was specified more than once');
        onError = behavior.value;
      }
    }

    this.expectSymbol(')');
    const specification: JsonFunctionSpecification = {
      kind,
      formatInput: inputFormat.formatJson,
      ...(inputFormat.encoding === undefined ? {} : { inputEncoding: inputFormat.encoding }),
      passing,
      ...(returningType === undefined ? {} : { returningType }),
      ...(onEmpty === undefined ? {} : { onEmpty }),
      ...(onError === undefined ? {} : { onError }),
      ...(wrapper === undefined ? {} : { wrapper }),
      ...(quotes === undefined ? {} : { quotes }),
      ...(outputEncoding === undefined ? {} : { outputEncoding }),
    };
    return {
      kind: 'call',
      name: `json_${kind}`,
      arguments: arguments_,
      jsonFunction: specification,
    };
  }

  private parseJsonFormatClause(): {
    readonly formatJson: boolean;
    readonly encoding?: 'UTF8' | 'UTF16' | 'UTF32';
  } {
    if (!this.consumeKeyword('FORMAT')) return { formatJson: false };
    this.expectKeyword('JSON');
    if (!this.consumeKeyword('ENCODING')) return { formatJson: true };
    if (this.consumeKeyword('UTF8')) return { formatJson: true, encoding: 'UTF8' };
    if (this.consumeKeyword('UTF16')) return { formatJson: true, encoding: 'UTF16' };
    if (this.consumeKeyword('UTF32')) return { formatJson: true, encoding: 'UTF32' };
    throw this.error('Expected UTF8, UTF16, or UTF32 after ENCODING');
  }

  private parseJsonBehavior(
    kind: JsonFunctionSpecification['kind'],
    arguments_: Expression[],
  ): { readonly target: 'EMPTY' | 'ERROR'; readonly value: JsonFunctionBehavior } | undefined {
    const action = this.keywordValue();
    const allowed = kind === 'exists'
      ? ['TRUE', 'FALSE', 'UNKNOWN', 'ERROR']
      : kind === 'value' ? ['ERROR', 'NULL', 'DEFAULT'] : ['ERROR', 'NULL', 'EMPTY'];
    if (action === undefined || !allowed.includes(action)) return undefined;
    this.advance();
    let parsedAction: JsonFunctionBehavior['action'] = action as JsonFunctionBehavior['action'];
    let argumentIndex: number | undefined;
    if (action === 'EMPTY') {
      if (this.consumeKeyword('ARRAY')) parsedAction = 'EMPTY ARRAY';
      else if (this.consumeKeyword('OBJECT')) parsedAction = 'EMPTY OBJECT';
      else throw this.error('Expected ARRAY or OBJECT after EMPTY');
    } else if (action === 'DEFAULT') {
      argumentIndex = arguments_.length;
      arguments_.push(this.parseExpression());
    }
    this.expectKeyword('ON');
    const target = this.consumeKeyword('EMPTY')
      ? 'EMPTY'
      : (this.expectKeyword('ERROR'), 'ERROR');
    if (kind === 'exists' && target !== 'ERROR') {
      throw this.error('JSON_EXISTS supports only ON ERROR behavior');
    }
    return {
      target,
      value: {
        action: parsedAction,
        ...(argumentIndex === undefined ? {} : { argumentIndex }),
      },
    };
  }

  private parseWindowSpecification(): WindowSpecification {
    this.expectSymbol('(');
    let baseName: string | undefined;
    if (this.current().kind === 'identifier'
      && !['PARTITION', 'ORDER', 'ROWS', 'RANGE', 'GROUPS'].includes(this.current().value.toUpperCase())) {
      baseName = this.advance().value;
    }
    let partitionBy: readonly Expression[] = [];
    let orderBy: ReturnType<Parser['parseOrderBy']> = [];
    let frame: WindowFrame | undefined;
    if (this.consumeKeyword('PARTITION')) {
      this.expectKeyword('BY');
      partitionBy = this.parseExpressionList();
    }
    if (this.consumeKeyword('ORDER')) {
      this.expectKeyword('BY');
      orderBy = this.parseOrderBy();
    }
    if (this.isKeyword('ROWS') || this.isKeyword('RANGE') || this.isKeyword('GROUPS')) {
      frame = this.parseWindowFrame();
    }
    this.expectSymbol(')');
    return {
      ...(baseName === undefined ? {} : { baseName }),
      partitionBy,
      orderBy,
      ...(frame === undefined ? {} : { frame }),
    };
  }

  private parseWindowFrame(): WindowFrame {
    const unit = this.consumeKeyword('ROWS')
      ? 'ROWS'
      : this.consumeKeyword('RANGE')
        ? 'RANGE'
        : (this.expectKeyword('GROUPS'), 'GROUPS');
    let start: WindowFrameBound;
    let end: WindowFrameBound;
    if (this.consumeKeyword('BETWEEN')) {
      start = this.parseWindowFrameBound();
      this.expectKeyword('AND');
      end = this.parseWindowFrameBound();
    } else {
      start = this.parseWindowFrameBound();
      end = { kind: 'CURRENT ROW' };
    }
    let exclude: WindowFrame['exclude'];
    if (this.consumeKeyword('EXCLUDE')) {
      if (this.consumeKeyword('CURRENT')) {
        this.expectKeyword('ROW');
        exclude = 'CURRENT ROW';
      } else if (this.consumeKeyword('GROUP')) exclude = 'GROUP';
      else if (this.consumeKeyword('TIES')) exclude = 'TIES';
      else {
        this.expectKeyword('NO');
        this.expectKeyword('OTHERS');
        exclude = 'NO OTHERS';
      }
    }
    return { unit, start, end, ...(exclude === undefined ? {} : { exclude }) };
  }

  private parseWindowFrameBound(): WindowFrameBound {
    if (this.consumeKeyword('UNBOUNDED')) {
      if (this.consumeKeyword('PRECEDING')) return { kind: 'UNBOUNDED PRECEDING' };
      if (this.consumeKeyword('FOLLOWING')) return { kind: 'UNBOUNDED FOLLOWING' };
      throw this.error('Expected PRECEDING or FOLLOWING after UNBOUNDED');
    }
    if (this.consumeKeyword('CURRENT')) {
      this.expectKeyword('ROW');
      return { kind: 'CURRENT ROW' };
    }
    const offset = this.parseExpression();
    if (this.consumeKeyword('PRECEDING')) return { kind: 'PRECEDING', offset };
    if (this.consumeKeyword('FOLLOWING')) return { kind: 'FOLLOWING', offset };
    throw this.error('Expected PRECEDING or FOLLOWING in window frame');
  }

  private parseCase(): Expression {
    this.expectKeyword('CASE');
    const operand = this.isKeyword('WHEN') ? undefined : this.parseExpression();
    const branches: { condition: Expression; result: Expression }[] = [];
    while (this.consumeKeyword('WHEN')) {
      const condition = this.parseExpression();
      this.expectKeyword('THEN');
      const result = this.parseExpression();
      branches.push({ condition, result });
    }
    if (branches.length === 0) throw this.error('CASE requires at least one WHEN clause');
    const elseExpression = this.consumeKeyword('ELSE') ? this.parseExpression() : undefined;
    this.expectKeyword('END');
    return {
      kind: 'case',
      ...(operand === undefined ? {} : { operand }),
      branches,
      ...(elseExpression === undefined ? {} : { elseExpression }),
    };
  }

  private binaryOperator(): string | undefined {
    const token = this.current();
    if (token.kind === 'symbol' && ['=', '<>', '!=', '<', '>', '<=', '>=', '+', '-', '*', '/', '%', '||'].includes(token.value)) {
      return token.value;
    }
    if (token.kind === 'identifier') {
      const keyword = token.value.toUpperCase();
      if (keyword === 'AND' || keyword === 'OR') return keyword;
    }
    return undefined;
  }

  private expectIdentifier(message: string): Token {
    const token = this.current();
    if ((token.kind !== 'identifier' && token.kind !== 'quotedIdentifier') || this.isKeyword('AUTO')) throw this.error(message);
    return this.advance();
  }

  private expectString(message: string): Token {
    if (this.current().kind !== 'string') throw this.error(message);
    return this.advance();
  }

  private expectKeyword(keyword: string): void {
    if (!this.consumeKeyword(keyword)) throw this.error(`Expected ${keyword}`);
  }

  private consumeKeyword(keyword: string): boolean {
    if (!this.isKeyword(keyword)) return false;
    this.advance();
    return true;
  }

  private isKeyword(keyword: string): boolean {
    const token = this.current();
    return token.kind === 'identifier' && token.value.toUpperCase() === keyword;
  }

  private keywordValue(): string | undefined {
    const token = this.current();
    return token.kind === 'identifier' ? token.value.toUpperCase() : undefined;
  }

  private parenthesizedQueryStarts(): boolean {
    if (!this.isSymbol('(')) return false;
    const next = this.tokens[this.#index + 1];
    return next?.kind === 'identifier' && ['SELECT', 'WITH', 'VALUES', 'TABLE'].includes(next.value.toUpperCase());
  }

  private expectSymbol(symbol: string): void {
    if (!this.consumeSymbol(symbol)) throw this.error(`Expected ${symbol}`);
  }

  private consumeSymbol(symbol: string): boolean {
    const token = this.current();
    if (token.kind !== 'symbol' || token.value !== symbol) return false;
    this.advance();
    return true;
  }

  private at(kind: Token['kind']): boolean {
    return this.current().kind === kind;
  }

  private current(): Token {
    return this.tokens[this.#index] ?? this.tokens.at(-1)!;
  }

  private peekNext(offset = 1): Token {
    return this.tokens[this.#index + offset] ?? this.tokens.at(-1)!;
  }

  private isSymbol(symbol: string): boolean {
    const token = this.current();
    return token.kind === 'symbol' && token.value === symbol;
  }

  private advance(): Token {
    const token = this.current();
    if (token.kind !== 'eof') this.#index++;
    return token;
  }

  private error(message: string): SqlParseError {
    return new SqlParseError(message, this.current().position);
  }
}

function tokenEndPosition(source: string, token: Token): number {
  const delimiter = token.kind === 'string' ? "'" : token.kind === 'quotedIdentifier' ? '"' : undefined;
  if (delimiter === undefined) return token.position + token.value.length;
  let index = token.position + 1;
  while (index < source.length) {
    if (source[index] === delimiter) {
      if (source[index + 1] === delimiter) {
        index += 2;
        continue;
      }
      return index + 1;
    }
    index++;
  }
  return source.length;
}

function hasTopLevelFunctionReturn(statement: InlineFunctionStatement): boolean {
  if (statement.kind === 'return') return true;
  return statement.kind === 'block' && statement.statements.at(-1)?.kind === 'return';
}

function isSqlComparisonOperator(operator: string): operator is QuantifiedComparisonExpression['operator'] {
  return ['=', '<>', '!=', '<', '>', '<=', '>='].includes(operator);
}

function precedenceOf(operator: string): number {
  if (operator === 'OR') return 1;
  if (operator === 'AND') return 2;
  if (['=', '<>', '!=', '<', '>', '<=', '>='].includes(operator)) return 3;
  if (operator === '+' || operator === '-' || operator === '||') return 4;
  if (operator === '*' || operator === '/' || operator === '%') return 5;
  return 5;
}

