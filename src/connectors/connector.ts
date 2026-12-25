import type {
  Column,
  ConnectorSession,
  ConnectorSplit,
  Row,
  TableHandle,
  TableStatistics,
  TrinoType,
  TrinoValue,
  IntervalValue,
} from '../types.js';
import type { Expression, InlineFunctionDefinition, QueryStatement, SqlObjectPrivilege } from '../sql/ast.js';
import { InformationSchemaConnector, INFORMATION_SCHEMA_SCHEMA } from './information-schema.js';

export interface ViewDefinition {
  readonly query: QueryStatement;
  readonly queryText: string;
  readonly columns: readonly Column[];
  readonly comment?: string | null;
  readonly catalog?: string;
  readonly schema?: string;
}

export interface MaterializedViewDefinition extends ViewDefinition {
  readonly properties?: Readonly<Record<string, TrinoValue>>;
  readonly createSql?: string;
  readonly owner?: SecurityPrincipal;
  readonly gracePeriod?: IntervalValue;
  readonly staleBehavior?: 'INLINE' | 'FAIL';
}

export type MaterializedViewPropertyChange =
  | { readonly kind: 'set'; readonly value: TrinoValue }
  | { readonly kind: 'default' };

export interface MaterializedViewProcedureArgument {
  readonly name?: string;
  readonly value: TrinoValue;
}

export type ConnectorCommentTarget =
  | { readonly kind: 'table'; readonly schema: string; readonly name: string }
  | { readonly kind: 'view'; readonly schema: string; readonly name: string }
  | { readonly kind: 'materializedView'; readonly schema: string; readonly name: string }
  | { readonly kind: 'column'; readonly schema: string; readonly relation: string; readonly column: string };

export interface StoredCatalogFunction {
  readonly definition: InlineFunctionDefinition;
  readonly createSql: string;
}

export interface SecurityPrincipal {
  readonly kind: 'USER' | 'ROLE';
  readonly name: string;
}

export interface SchemaDefinition {
  readonly owner?: SecurityPrincipal;
  readonly properties?: Readonly<Record<string, TrinoValue>>;
}

export interface StoredRoleGrant {
  readonly role: string;
  readonly grantee: SecurityPrincipal;
  readonly grantor: SecurityPrincipal;
  readonly adminOption: boolean;
}

export type ObjectPrivilege = SqlObjectPrivilege;

export type PrivilegeObject =
  | { readonly kind: 'SCHEMA'; readonly schema: string }
  | { readonly kind: 'TABLE'; readonly schema: string; readonly table: string };

export interface StoredPrivilegeGrant {
  readonly object: PrivilegeObject;
  readonly privilege: ObjectPrivilege;
  readonly grantee: SecurityPrincipal;
  readonly grantor: SecurityPrincipal;
  readonly grantOption: boolean;
}

export interface StoredPrivilegeDeny {
  readonly object: PrivilegeObject;
  readonly privilege: ObjectPrivilege;
  readonly grantee: SecurityPrincipal;
  readonly grantor: SecurityPrincipal;
}

export interface PrivilegeGrantFilter {
  readonly schema?: string;
  readonly table?: string;
}

export interface PrivilegeOperations {
  listPrivilegeGrants(filter?: PrivilegeGrantFilter): readonly StoredPrivilegeGrant[] | Promise<readonly StoredPrivilegeGrant[]>;
  grantPrivileges(
    object: PrivilegeObject,
    privileges: readonly ObjectPrivilege[],
    grantees: readonly SecurityPrincipal[],
    grantor: SecurityPrincipal,
    grantOption: boolean,
  ): void | Promise<void>;
  revokePrivileges(
    object: PrivilegeObject,
    privileges: readonly ObjectPrivilege[],
    grantees: readonly SecurityPrincipal[],
    grantor: SecurityPrincipal,
    grantOptionOnly: boolean,
  ): void | Promise<void>;
}

export interface PrivilegeDenyOperations {
  listPrivilegeDenials(filter?: PrivilegeGrantFilter): readonly StoredPrivilegeDeny[] | Promise<readonly StoredPrivilegeDeny[]>;
  denyPrivileges(
    object: PrivilegeObject,
    privileges: readonly ObjectPrivilege[],
    grantees: readonly SecurityPrincipal[],
    grantor: SecurityPrincipal,
  ): void | Promise<void>;
  removeDeniedPrivileges(
    object: PrivilegeObject,
    privileges: readonly ObjectPrivilege[],
    grantees: readonly SecurityPrincipal[],
  ): void | Promise<void>;
}

export interface PrivilegeAccessControl extends PrivilegeOperations {
  checkCanAccess(
    object: PrivilegeObject,
    privilege: ObjectPrivilege,
    session: ConnectorSession,
  ): void | Promise<void>;
  checkCanManagePrivileges(
    action: 'GRANT' | 'REVOKE' | 'REVOKE_GRANT_OPTION' | 'DENY',
    object: PrivilegeObject,
    privileges: readonly ObjectPrivilege[],
    grantees: readonly SecurityPrincipal[],
    session: ConnectorSession,
  ): void | Promise<void>;
}

export interface TableManagementAccessControl {
  checkCanManageTable(
    action: 'ALTER' | 'DROP',
    object: Extract<PrivilegeObject, { readonly kind: 'TABLE' }>,
    session: ConnectorSession,
  ): void | Promise<void>;
  checkCanManageFunction(
    action: 'CREATE' | 'DROP',
    schema: string,
    functionName: string,
    session: ConnectorSession,
  ): void | Promise<void>;
}

export interface RoleOperations {
  listRoles(): readonly string[] | Promise<readonly string[]>;
  listRoleGrants(grantee?: SecurityPrincipal): readonly StoredRoleGrant[] | Promise<readonly StoredRoleGrant[]>;
  createRole(role: string, admin: SecurityPrincipal): void | Promise<void>;
  dropRole(role: string, ifExists: boolean): void | Promise<void>;
  grantRoles(
    roles: readonly string[],
    grantees: readonly SecurityPrincipal[],
    grantor: SecurityPrincipal,
    adminOption: boolean,
  ): void | Promise<void>;
  revokeRoles(
    roles: readonly string[],
    grantees: readonly SecurityPrincipal[],
    grantor: SecurityPrincipal,
    adminOptionOnly: boolean,
  ): void | Promise<void>;
}

export interface RoleAccessControl {
  checkCanManageRoles(
    action: 'CREATE' | 'DROP' | 'GRANT' | 'REVOKE',
    roles: readonly string[],
    session: ConnectorSession,
  ): void | Promise<void>;
}

interface StoredRoleDefinition {
  readonly name: string;
  readonly admin: SecurityPrincipal;
}

export interface RoleStoreSnapshot {
  readonly roles: ReadonlyMap<string, StoredRoleDefinition>;
  readonly grants: ReadonlyMap<string, StoredRoleGrant>;
  readonly privilegeGrants: ReadonlyMap<string, StoredPrivilegeGrant>;
  readonly privilegeDenials: ReadonlyMap<string, StoredPrivilegeDeny>;
}

/** In-memory role metadata shared by the system scope and memory catalogs. */
export class RoleStore implements RoleOperations, PrivilegeDenyOperations {
  readonly #roles = new Map<string, StoredRoleDefinition>();
  readonly #grants = new Map<string, StoredRoleGrant>();
  readonly #privilegeGrants = new Map<string, StoredPrivilegeGrant>();
  readonly #privilegeDenials = new Map<string, StoredPrivilegeDeny>();

  listRoles(): readonly string[] {
    return [...this.#roles.values()].map((role) => role.name).sort((left, right) => left.localeCompare(right));
  }

  listRoleGrants(grantee?: SecurityPrincipal): readonly StoredRoleGrant[] {
    return [...this.#grants.values()]
      .filter((grant) => grantee === undefined || samePrincipal(grant.grantee, grantee))
      .sort((left, right) => left.role.localeCompare(right.role)
        || left.grantee.name.localeCompare(right.grantee.name)
        || left.grantor.name.localeCompare(right.grantor.name))
      .map((grant) => ({ ...grant, grantee: { ...grant.grantee }, grantor: { ...grant.grantor } }));
  }

  isRoleAdmin(role: string, principals: readonly SecurityPrincipal[]): boolean {
    const definition = this.requireRole(role);
    if (principals.some((principal) => samePrincipal(principal, definition.admin))) return true;
    return [...this.#grants.values()].some((grant) =>
      normalizeName(grant.role) === normalizeName(role)
      && grant.adminOption
      && principals.some((principal) => samePrincipal(principal, grant.grantee)));
  }

  createRole(role: string, admin: SecurityPrincipal): void {
    const key = normalizeName(role);
    if (this.#roles.has(key)) throw new Error(`Role ${role} already exists`);
    this.#roles.set(key, { name: key, admin: { ...admin } });
  }

  dropRole(role: string, ifExists: boolean): void {
    const key = normalizeName(role);
    if (!this.#roles.has(key)) {
      if (ifExists) return;
      throw new Error(`Role ${role} does not exist`);
    }
    this.#roles.delete(key);
    for (const [grantKey, grant] of this.#grants) {
      if (normalizeName(grant.role) === key
        || (grant.grantee.kind === 'ROLE' && normalizeName(grant.grantee.name) === key)) {
        this.#grants.delete(grantKey);
      }
    }
    for (const [grantKey, grant] of this.#privilegeGrants) {
      if ((grant.grantee.kind === 'ROLE' && normalizeName(grant.grantee.name) === key)
        || (grant.grantor.kind === 'ROLE' && normalizeName(grant.grantor.name) === key)) {
        this.#privilegeGrants.delete(grantKey);
      }
    }
    for (const [denyKey, denial] of this.#privilegeDenials) {
      if ((denial.grantee.kind === 'ROLE' && normalizeName(denial.grantee.name) === key)
        || (denial.grantor.kind === 'ROLE' && normalizeName(denial.grantor.name) === key)) {
        this.#privilegeDenials.delete(denyKey);
      }
    }
  }

  renamePrivilegeSchema(schema: string, newSchema: string): void {
    const oldName = normalizeName(schema);
    const renamedSchema = normalizeName(newSchema);
    for (const [key, grant] of [...this.#privilegeGrants]) {
      if (normalizeName(grant.object.schema) !== oldName) continue;
      this.#privilegeGrants.delete(key);
      const object: PrivilegeObject = grant.object.kind === 'SCHEMA'
        ? { kind: 'SCHEMA', schema: renamedSchema }
        : { kind: 'TABLE', schema: renamedSchema, table: grant.object.table };
      const renamed = { ...grant, object };
      this.#privilegeGrants.set(privilegeGrantKey(object, grant.privilege, grant.grantee, grant.grantor), renamed);
    }
    for (const [key, denial] of [...this.#privilegeDenials]) {
      if (normalizeName(denial.object.schema) !== oldName) continue;
      this.#privilegeDenials.delete(key);
      const object: PrivilegeObject = denial.object.kind === 'SCHEMA'
        ? { kind: 'SCHEMA', schema: renamedSchema }
        : { kind: 'TABLE', schema: renamedSchema, table: denial.object.table };
      const renamed = { ...denial, object };
      this.#privilegeDenials.set(privilegeDenialKey(object, denial.privilege, denial.grantee), renamed);
    }
  }

  renamePrivilegeObject(object: PrivilegeObject, newObject: PrivilegeObject): void {
    const oldKey = privilegeObjectKey(object);
    const normalizedObject = normalizePrivilegeObject(newObject);
    for (const [key, grant] of [...this.#privilegeGrants]) {
      if (privilegeObjectKey(grant.object) !== oldKey) continue;
      this.#privilegeGrants.delete(key);
      const renamed = { ...grant, object: normalizedObject };
      this.#privilegeGrants.set(
        privilegeGrantKey(normalizedObject, grant.privilege, grant.grantee, grant.grantor),
        renamed,
      );
    }
    for (const [key, denial] of [...this.#privilegeDenials]) {
      if (privilegeObjectKey(denial.object) !== oldKey) continue;
      this.#privilegeDenials.delete(key);
      const renamed = { ...denial, object: normalizedObject };
      this.#privilegeDenials.set(
        privilegeDenialKey(normalizedObject, denial.privilege, denial.grantee),
        renamed,
      );
    }
  }

  dropPrivilegeObject(object: PrivilegeObject): void {
    const key = privilegeObjectKey(object);
    const schema = normalizeName(object.schema);
    for (const [grantKey, grant] of this.#privilegeGrants) {
      if (privilegeObjectKey(grant.object) === key
        || (object.kind === 'SCHEMA' && normalizeName(grant.object.schema) === schema)) {
        this.#privilegeGrants.delete(grantKey);
      }
    }
    for (const [denyKey, denial] of this.#privilegeDenials) {
      if (privilegeObjectKey(denial.object) === key
        || (object.kind === 'SCHEMA' && normalizeName(denial.object.schema) === schema)) {
        this.#privilegeDenials.delete(denyKey);
      }
    }
  }

  grantRoles(
    roles: readonly string[],
    grantees: readonly SecurityPrincipal[],
    grantor: SecurityPrincipal,
    adminOption: boolean,
  ): void {
    for (const role of roles) this.requireRole(role);
    for (const grantee of grantees) {
      if (grantee.kind === 'ROLE') {
        this.requireRole(grantee.name);
        for (const role of roles) {
          if (this.wouldCreateRoleCycle(role, grantee.name)) {
            throw new Error(`Granting role ${role} to role ${grantee.name} would create a role cycle`);
          }
        }
      }
    }
    for (const role of roles) {
      for (const grantee of grantees) {
        const key = roleGrantKey(role, grantee, grantor);
        const existing = this.#grants.get(key);
        this.#grants.set(key, {
          role: normalizeName(role),
          grantee: { ...grantee, name: normalizeName(grantee.name) },
          grantor: { ...grantor, name: normalizeName(grantor.name) },
          adminOption: adminOption || existing?.adminOption === true,
        });
      }
    }
  }

  revokeRoles(
    roles: readonly string[],
    grantees: readonly SecurityPrincipal[],
    grantor: SecurityPrincipal,
    adminOptionOnly: boolean,
  ): void {
    for (const role of roles) this.requireRole(role);
    const roleKeys = new Set(roles.map(normalizeName));
    const granteesByKey = new Set(grantees.map(principalKey));
    const grantorKey = principalKey(grantor);
    for (const [key, grant] of this.#grants) {
      if (!roleKeys.has(normalizeName(grant.role))
        || !granteesByKey.has(principalKey(grant.grantee))
        || principalKey(grant.grantor) !== grantorKey) continue;
      if (adminOptionOnly) {
        if (grant.adminOption) this.#grants.set(key, { ...grant, adminOption: false });
      } else {
        this.#grants.delete(key);
      }
    }
  }

  listPrivilegeGrants(filter?: PrivilegeGrantFilter): readonly StoredPrivilegeGrant[] {
    return [...this.#privilegeGrants.values()]
      .filter((grant) => filter === undefined
        || (filter.schema === undefined || normalizeName(grant.object.schema) === normalizeName(filter.schema))
        && (filter.table === undefined || (filter.schema !== undefined && grant.object.kind === 'SCHEMA') || (grant.object.kind === 'TABLE'
          && normalizeName(grant.object.table) === normalizeName(filter.table))))
      .sort((left, right) => left.object.schema.localeCompare(right.object.schema)
        || (left.object.kind === right.object.kind ? 0 : left.object.kind.localeCompare(right.object.kind))
        || (left.object.kind === 'TABLE' && right.object.kind === 'TABLE'
          ? left.object.table.localeCompare(right.object.table) : 0)
        || left.privilege.localeCompare(right.privilege)
        || principalKey(left.grantee).localeCompare(principalKey(right.grantee)))
      .map((grant) => ({
        ...grant,
        object: { ...grant.object },
        grantee: { ...grant.grantee },
        grantor: { ...grant.grantor },
      }));
  }

  grantPrivileges(
    object: PrivilegeObject,
    privileges: readonly ObjectPrivilege[],
    grantees: readonly SecurityPrincipal[],
    grantor: SecurityPrincipal,
    grantOption: boolean,
  ): void {
    const normalizedObject = normalizePrivilegeObject(object);
    for (const grantee of grantees) this.requirePrivilegeRole(grantee);
    for (const privilege of privileges) {
      for (const grantee of grantees) {
        const key = privilegeGrantKey(normalizedObject, privilege, grantee, grantor);
        const existing = this.#privilegeGrants.get(key);
        this.#privilegeGrants.set(key, {
          object: normalizedObject,
          privilege,
          grantee: { ...grantee, name: normalizeName(grantee.name) },
          grantor: { ...grantor, name: normalizeName(grantor.name) },
          grantOption: grantOption || existing?.grantOption === true,
        });
      }
    }
  }

  revokePrivileges(
    object: PrivilegeObject,
    privileges: readonly ObjectPrivilege[],
    grantees: readonly SecurityPrincipal[],
    grantor: SecurityPrincipal,
    grantOptionOnly: boolean,
  ): void {
    const objectKey = privilegeObjectKey(object);
    const privilegeKeys = new Set(privileges);
    const granteeKeys = new Set(grantees.map(principalKey));
    for (const [key, grant] of this.#privilegeGrants) {
      if (privilegeObjectKey(grant.object) !== objectKey
        || !privilegeKeys.has(grant.privilege)
        || !granteeKeys.has(principalKey(grant.grantee))) continue;
      if (grantOptionOnly) {
        if (grant.grantOption) this.#privilegeGrants.set(key, { ...grant, grantOption: false });
      } else {
        this.#privilegeGrants.delete(key);
      }
    }
  }

  listPrivilegeDenials(filter?: PrivilegeGrantFilter): readonly StoredPrivilegeDeny[] {
    return [...this.#privilegeDenials.values()]
      .filter((denial) => filter === undefined
        || (filter.schema === undefined || normalizeName(denial.object.schema) === normalizeName(filter.schema))
        && (filter.table === undefined || (filter.schema !== undefined && denial.object.kind === 'SCHEMA')
          || (denial.object.kind === 'TABLE' && normalizeName(denial.object.table) === normalizeName(filter.table))))
      .sort((left, right) => left.object.schema.localeCompare(right.object.schema)
        || (left.object.kind === right.object.kind ? 0 : left.object.kind.localeCompare(right.object.kind))
        || (left.object.kind === 'TABLE' && right.object.kind === 'TABLE'
          ? left.object.table.localeCompare(right.object.table) : 0)
        || left.privilege.localeCompare(right.privilege)
        || principalKey(left.grantee).localeCompare(principalKey(right.grantee)))
      .map((denial) => ({
        ...denial,
        object: { ...denial.object },
        grantee: { ...denial.grantee },
        grantor: { ...denial.grantor },
      }));
  }

  denyPrivileges(
    object: PrivilegeObject,
    privileges: readonly ObjectPrivilege[],
    grantees: readonly SecurityPrincipal[],
    grantor: SecurityPrincipal,
  ): void {
    const normalizedObject = normalizePrivilegeObject(object);
    for (const grantee of grantees) this.requirePrivilegeRole(grantee);
    for (const privilege of privileges) {
      for (const grantee of grantees) {
        const normalizedGrantee = { ...grantee, name: normalizeName(grantee.name) };
        const key = privilegeDenialKey(normalizedObject, privilege, normalizedGrantee);
        const existing = this.#privilegeDenials.get(key);
        this.#privilegeDenials.set(key, {
          object: normalizedObject,
          privilege,
          grantee: normalizedGrantee,
          grantor: existing?.grantor ?? { ...grantor, name: normalizeName(grantor.name) },
        });
      }
    }
  }

  removeDeniedPrivileges(
    object: PrivilegeObject,
    privileges: readonly ObjectPrivilege[],
    grantees: readonly SecurityPrincipal[],
  ): void {
    const objectKey = privilegeObjectKey(object);
    const privilegeKeys = new Set(privileges);
    const granteeKeys = new Set(grantees.map(principalKey));
    for (const [key, denial] of this.#privilegeDenials) {
      if (privilegeObjectKey(denial.object) === objectKey
        && privilegeKeys.has(denial.privilege)
        && granteeKeys.has(principalKey(denial.grantee))) this.#privilegeDenials.delete(key);
    }
  }

  snapshot(): RoleStoreSnapshot {
    return {
      roles: new Map(this.#roles),
      grants: new Map(this.#grants),
      privilegeGrants: new Map(this.#privilegeGrants),
      privilegeDenials: new Map(this.#privilegeDenials),
    };
  }

  restore(snapshot: RoleStoreSnapshot): void {
    this.#roles.clear();
    snapshot.roles.forEach((role, key) => this.#roles.set(key, role));
    this.#grants.clear();
    snapshot.grants.forEach((grant, key) => this.#grants.set(key, grant));
    this.#privilegeGrants.clear();
    snapshot.privilegeGrants.forEach((grant, key) => this.#privilegeGrants.set(key, grant));
    this.#privilegeDenials.clear();
    snapshot.privilegeDenials.forEach((denial, key) => this.#privilegeDenials.set(key, denial));
  }

  hasSameSnapshot(snapshot: RoleStoreSnapshot): boolean {
    return this.#roles.size === snapshot.roles.size
      && [...this.#roles].every(([key, role]) => snapshot.roles.get(key) === role)
      && this.#grants.size === snapshot.grants.size
      && [...this.#grants].every(([key, grant]) => snapshot.grants.get(key) === grant)
      && this.#privilegeGrants.size === snapshot.privilegeGrants.size
      && [...this.#privilegeGrants].every(([key, grant]) => snapshot.privilegeGrants.get(key) === grant)
      && this.#privilegeDenials.size === snapshot.privilegeDenials.size
      && [...this.#privilegeDenials].every(([key, denial]) => snapshot.privilegeDenials.get(key) === denial);
  }

  private requireRole(role: string): StoredRoleDefinition {
    const definition = this.#roles.get(normalizeName(role));
    if (definition === undefined) throw new Error(`Role ${role} does not exist`);
    return definition;
  }

  private requirePrivilegeRole(principal: SecurityPrincipal): void {
    if (principal.kind === 'ROLE' && normalizeName(principal.name) !== 'public') this.requireRole(principal.name);
  }

  private wouldCreateRoleCycle(role: string, grantee: string): boolean {
    const target = normalizeName(grantee);
    const pending = [normalizeName(role)];
    const visited = new Set<string>();
    while (pending.length > 0) {
      const current = pending.pop()!;
      if (current === target) return true;
      if (visited.has(current)) continue;
      visited.add(current);
      for (const grant of this.#grants.values()) {
        if (grant.grantee.kind === 'ROLE' && normalizeName(grant.grantee.name) === current) {
          pending.push(normalizeName(grant.role));
        }
      }
    }
    return false;
  }
}

function principalKey(principal: SecurityPrincipal): string {
  return `${principal.kind}:${normalizeName(principal.name)}`;
}

function roleGrantKey(role: string, grantee: SecurityPrincipal, grantor: SecurityPrincipal): string {
  return `${normalizeName(role)}|${principalKey(grantee)}|${principalKey(grantor)}`;
}

function normalizePrivilegeObject(object: PrivilegeObject): PrivilegeObject {
  return object.kind === 'SCHEMA'
    ? { kind: 'SCHEMA', schema: normalizeName(object.schema) }
    : { kind: 'TABLE', schema: normalizeName(object.schema), table: normalizeName(object.table) };
}

function privilegeObjectKey(object: PrivilegeObject): string {
  const normalized = normalizePrivilegeObject(object);
  return normalized.kind === 'SCHEMA'
    ? `SCHEMA:${normalized.schema}`
    : `TABLE:${normalized.schema}.${normalized.table}`;
}

function privilegeGrantKey(
  object: PrivilegeObject,
  privilege: ObjectPrivilege,
  grantee: SecurityPrincipal,
  grantor: SecurityPrincipal,
): string {
  return `${privilegeObjectKey(object)}|${privilege}|${principalKey(grantee)}|${principalKey(grantor)}`;
}

function privilegeDenialKey(object: PrivilegeObject, privilege: ObjectPrivilege, grantee: SecurityPrincipal): string {
  return `${privilegeObjectKey(object)}|${privilege}|${principalKey(grantee)}`;
}

function samePrincipal(left: SecurityPrincipal, right: SecurityPrincipal): boolean {
  return left.kind === right.kind && normalizeName(left.name) === normalizeName(right.name);
}

export type TableAlteration =
  | { readonly kind: 'renameTable'; readonly schema: string; readonly name: string }
  | {
      readonly kind: 'addColumn';
      readonly column: Column;
      readonly defaultValue?: TrinoValue;
      readonly position?: { readonly kind: 'FIRST' | 'LAST' } | { readonly kind: 'AFTER'; readonly column: string };
    }
  | { readonly kind: 'dropColumn'; readonly column: string }
  | { readonly kind: 'renameColumn'; readonly column: string; readonly newName: string };

export interface ConnectorBranch {
  readonly name: string;
  readonly snapshotId: bigint;
  readonly maxReferenceAgeInMs?: bigint;
  readonly minSnapshotsToKeep?: number;
  readonly maxSnapshotAgeInMs?: bigint;
}

/** Convert positive whole units to the exact millisecond counts used by branch retention. */
export function retentionMilliseconds(value: number | bigint, unit: 'ms' | 'seconds' | 'minutes' | 'hours' | 'days'): bigint {
  if ((typeof value !== 'bigint' && !Number.isSafeInteger(value)) || value <= 0) {
    throw new RangeError('Retention duration must be a positive whole number');
  }
  const factors = { ms: 1n, seconds: 1000n, minutes: 60_000n, hours: 3_600_000n, days: 86_400_000n };
  if (!Object.hasOwn(factors, unit)) throw new RangeError('Unknown retention duration unit');
  const result = BigInt(value) * factors[unit];
  if (result > 9_223_372_036_854_775_807n) throw new RangeError('Retention duration exceeds signed 64-bit milliseconds');
  return result;
}

export interface ConnectorBranchRetention {
  readonly maxReferenceAgeInMs?: bigint;
  readonly minSnapshotsToKeep?: number;
  readonly maxSnapshotAgeInMs?: bigint;
}

export interface ConnectorBranchCreateOptions {
  readonly replace: boolean;
  readonly ifNotExists: boolean;
  readonly sourceBranch?: string;
  readonly retention: ConnectorBranchRetention;
}

export interface TableFunctionParameter {
  readonly name: string;
  readonly kind: 'scalar' | 'descriptor' | 'table';
  readonly type?: TrinoType;
  readonly required?: boolean;
  readonly defaultValue?: TrinoValue;
}

export type TableFunctionArgumentMetadata =
  | { readonly kind: 'scalar'; readonly type: TrinoType }
  | { readonly kind: 'descriptor'; readonly fields: readonly { readonly name: string; readonly type?: TrinoType }[] | null }
  | { readonly kind: 'table'; readonly columns: readonly Column[] };

export type TableFunctionArgumentValue =
  | { readonly kind: 'scalar'; readonly type: TrinoType; readonly value: TrinoValue }
  | { readonly kind: 'descriptor'; readonly fields: readonly { readonly name: string; readonly type?: TrinoType }[] | null }
  | {
      readonly kind: 'table';
      readonly columns: readonly Column[];
      readonly rows: readonly Row[];
      readonly partitionBy?: readonly string[];
      readonly orderBy?: readonly { readonly column: string; readonly direction: 'ASC' | 'DESC'; readonly nulls: 'FIRST' | 'LAST' }[];
      readonly emptyBehavior?: 'KEEP' | 'PRUNE';
    };

export interface TableFunctionAnalysis {
  readonly columns: readonly Column[];
  readonly handle?: unknown;
}

export interface ConnectorTableFunction {
  readonly parameters: readonly TableFunctionParameter[];
  analyze(
    arguments_: Readonly<Record<string, TableFunctionArgumentMetadata>>,
    session: ConnectorSession,
  ): TableFunctionAnalysis | Promise<TableFunctionAnalysis>;
  execute(
    arguments_: Readonly<Record<string, TableFunctionArgumentValue>>,
    analysis: TableFunctionAnalysis,
    session: ConnectorSession,
    signal: AbortSignal,
  ): AsyncIterable<Row>;
}

export interface ConnectorProcedureParameter {
  readonly name: string;
  readonly type: TrinoType;
  readonly required?: boolean;
  readonly defaultValue?: TrinoValue;
}

export interface ConnectorProcedure {
  readonly parameters: readonly ConnectorProcedureParameter[];
  readonly requiresNamedArguments?: boolean;
  execute(
    arguments_: Readonly<Record<string, TrinoValue>>,
    session: ConnectorSession,
    signal: AbortSignal,
  ): void | Promise<void>;
}

export interface Connector extends Partial<RoleOperations>, Partial<RoleAccessControl>, Partial<PrivilegeAccessControl>, Partial<PrivilegeDenyOperations>, Partial<TableManagementAccessControl> {
  readonly supportsRemoteExecution?: boolean;
  close?(): void | Promise<void>;
  beginTransaction?(transactionId: string, readOnly: boolean): void | Promise<void>;
  prepareTransaction?(transactionId: string): void | Promise<void>;
  commitTransaction?(transactionId: string): void | Promise<void>;
  rollbackTransaction?(transactionId: string): void | Promise<void>;
  getTransactionConnector?(transactionId: string): Connector | undefined;
  listSchemas(): Promise<readonly string[]>;
  getSchemaDefinition?(schema: string): SchemaDefinition | undefined | Promise<SchemaDefinition | undefined>;
  listTables(schema: string): Promise<readonly string[]>;
  getTable(schema: string, table: string, session?: ConnectorSession): Promise<TableHandle | undefined>;
  getTableForVersion?(
    table: TableHandle,
    version: TrinoValue,
    session?: ConnectorSession,
    options?: { readonly useCurrentSchema?: boolean },
  ): TableHandle | Promise<TableHandle>;
  getTableForTimestamp?(
    table: TableHandle,
    timestamp: TrinoValue,
    session?: ConnectorSession,
  ): TableHandle | Promise<TableHandle>;
  getTableVersionId?(table: TableHandle): bigint | null | undefined;
  getTableStatistics?(table: TableHandle, session?: ConnectorSession): Promise<TableStatistics | undefined>;
  commentOn?(
    target: ConnectorCommentTarget,
    comment: string | null,
    session?: ConnectorSession,
  ): void | Promise<void>;
  analyzeTable?(
    table: TableHandle,
    properties: Readonly<Record<string, TrinoValue>>,
    session?: ConnectorSession,
  ): void | Promise<void>;
  getTableFunction?(schema: string, name: string, session?: ConnectorSession): ConnectorTableFunction | undefined | Promise<ConnectorTableFunction | undefined>;
  getProcedure?(schema: string, name: string, session?: ConnectorSession): ConnectorProcedure | undefined | Promise<ConnectorProcedure | undefined>;
  listViews?(schema: string): Promise<readonly string[]>;
  getView?(schema: string, view: string, session?: ConnectorSession): Promise<ViewDefinition | undefined>;
  listMaterializedViews?(schema: string): Promise<readonly string[]>;
  getMaterializedView?(
    schema: string,
    view: string,
    session?: ConnectorSession,
  ): Promise<MaterializedViewDefinition | undefined>;
  isMaterializedViewStale?(
    schema: string,
    view: string,
    session?: ConnectorSession,
  ): boolean | Promise<boolean>;
  createMaterializedView?(
    schema: string,
    view: string,
    definition: MaterializedViewDefinition,
    ifNotExists: boolean,
    replace: boolean,
  ): boolean | Promise<boolean>;
  refreshMaterializedView?(
    schema: string,
    view: string,
    rows: AsyncIterable<Row>,
    signal: AbortSignal,
    session?: ConnectorSession,
  ): number | void | Promise<number | void>;
  dropMaterializedView?(
    schema: string,
    view: string,
    ifExists: boolean,
  ): boolean | Promise<boolean>;
  renameMaterializedView?(
    schema: string,
    view: string,
    newSchema: string,
    newView: string,
    session?: ConnectorSession,
  ): void | Promise<void>;
  setMaterializedViewProperties?(
    schema: string,
    view: string,
    properties: Readonly<Record<string, MaterializedViewPropertyChange>>,
    session?: ConnectorSession,
  ): void | Promise<void>;
  setMaterializedViewAuthorization?(
    schema: string,
    view: string,
    owner: SecurityPrincipal,
    session?: ConnectorSession,
  ): void | Promise<void>;
  executeMaterializedViewProcedure?(
    schema: string,
    view: string,
    procedure: string,
    arguments_: readonly MaterializedViewProcedureArgument[],
    signal: AbortSignal,
    session?: ConnectorSession,
    where?: Expression,
  ): void | Promise<void>;
  createView?(
    schema: string,
    view: string,
    definition: ViewDefinition,
    ifNotExists: boolean,
    replace: boolean,
  ): boolean | Promise<boolean>;
  dropView?(schema: string, view: string, ifExists: boolean): boolean | Promise<boolean>;
  listFunctions?(schema: string, name?: string): Promise<readonly StoredCatalogFunction[]>;
  createFunction?(
    schema: string,
    catalogFunction: StoredCatalogFunction,
    replace: boolean,
  ): boolean | Promise<boolean>;
  dropFunction?(
    schema: string,
    name: string,
    parameterTypes: readonly TrinoType[],
    ifExists: boolean,
  ): boolean | Promise<boolean>;
  getSplits(table: TableHandle, session?: ConnectorSession): Promise<readonly ConnectorSplit[]>;
  listBranches?(table: TableHandle, session?: ConnectorSession): Promise<readonly ConnectorBranch[]>;
  createBranch?(
    table: TableHandle,
    branch: string,
    options: ConnectorBranchCreateOptions,
    session?: ConnectorSession,
  ): void | Promise<void>;
  fastForwardBranch?(
    table: TableHandle,
    branch: string,
    targetBranch: string,
    session?: ConnectorSession,
  ): void | Promise<void>;
  dropBranch?(
    table: TableHandle,
    branch: string,
    ifExists: boolean,
    session?: ConnectorSession,
  ): void | Promise<void>;
  readSplit(
    table: TableHandle,
    split: ConnectorSplit,
    columns: readonly Column[],
    signal: AbortSignal,
    session?: ConnectorSession,
  ): AsyncIterable<Row>;
  createSchema?(
    schema: string,
    ifNotExists: boolean,
    properties?: Readonly<Record<string, TrinoValue>>,
    owner?: SecurityPrincipal,
  ): boolean | Promise<boolean>;
  renameSchema?(schema: string, newName: string): void | Promise<void>;
  setSchemaAuthorization?(
    schema: string,
    owner: SecurityPrincipal,
    session?: ConnectorSession,
  ): void | Promise<void>;
  dropSchema?(schema: string, ifExists: boolean, cascade: boolean): boolean | Promise<boolean>;
  renameView?(schema: string, view: string, newSchema: string, newView: string): void | Promise<void>;
  dropTable?(
    schema: string,
    table: string,
    ifExists: boolean,
    signal?: AbortSignal,
  ): boolean | Promise<boolean>;
  alterTable?(table: TableHandle, alteration: TableAlteration, signal?: AbortSignal): void | Promise<void>;
  createTable?(
    schema: string,
    name: string,
    columns: readonly Column[],
    ifNotExists: boolean,
    initialRows?: AsyncIterable<Row>,
    signal?: AbortSignal,
    properties?: Readonly<Record<string, TrinoValue>>,
  ): Promise<{ readonly table: TableHandle; readonly created: boolean; readonly updateCount: number }>;
  createOrReplaceTable?(
    schema: string,
    name: string,
    columns: readonly Column[],
    initialRows?: AsyncIterable<Row>,
    signal?: AbortSignal,
    properties?: Readonly<Record<string, TrinoValue>>,
  ): Promise<{ readonly table: TableHandle; readonly created: boolean; readonly updateCount: number }>;
  insertRows?(
    table: TableHandle,
    rows: AsyncIterable<Row>,
    signal: AbortSignal,
  ): Promise<number>;
  insertRowsOnBranch?(
    table: TableHandle,
    branch: string,
    rows: AsyncIterable<Row>,
    signal: AbortSignal,
  ): Promise<number>;
  /** Atomically replaces the table contents if the supplied table handle is still current. */
  replaceRows?(
    table: TableHandle,
    rows: AsyncIterable<Row>,
    signal: AbortSignal,
  ): Promise<void>;
  replaceRowsOnBranch?(
    table: TableHandle,
    branch: string,
    rows: AsyncIterable<Row>,
    signal: AbortSignal,
  ): Promise<void>;
}

export type CatalogFactory = (
  properties: Readonly<Record<string, string>>,
) => Connector | Promise<Connector>;

export interface DynamicCatalogDefinition {
  readonly connectorType: string;
  readonly properties: Readonly<Record<string, string>>;
}

export class CatalogManager {
  readonly #catalogs = new Map<string, Connector>();
  readonly #informationSchemas = new Map<string, Connector>();
  readonly #factories = new Map<string, CatalogFactory>();
  readonly #dynamicCatalogs = new Map<string, DynamicCatalogDefinition>();
  readonly #pendingCatalogs = new Set<string>();
  readonly #activeTransactions = new Set<string>();
  readonly #systemRoles = new RoleStore();

  register(name: string, connector: Connector): this {
    const key = normalizeName(name);
    if (this.#catalogs.has(key) || this.#pendingCatalogs.has(key)) throw new Error(`Catalog ${name} is already registered`);
    this.#catalogs.set(key, connector);
    return this;
  }

  registerFactory(connectorType: string, factory: CatalogFactory): this {
    const key = normalizeName(connectorType);
    if (this.#factories.has(key)) throw new Error(`Connector factory ${connectorType} is already registered`);
    this.#factories.set(key, factory);
    return this;
  }

  async createCatalog(
    name: string,
    connectorType: string,
    properties: Readonly<Record<string, string>> = {},
  ): Promise<void> {
    const key = normalizeName(name);
    if (this.#activeTransactions.size > 0) throw new Error('Catalogs cannot be created while transactions are active');
    if (this.#catalogs.has(key) || this.#pendingCatalogs.has(key)) throw new Error(`Catalog ${name} already exists`);
    const factory = this.#factories.get(normalizeName(connectorType));
    if (factory === undefined) throw new Error(`Connector type ${connectorType} is not registered`);
    this.#pendingCatalogs.add(key);
    try {
      const connector = await factory(Object.freeze({ ...properties }));
      if (this.#catalogs.has(key)) {
        await connector.close?.();
        throw new Error(`Catalog ${name} already exists`);
      }
      this.#catalogs.set(key, connector);
      this.#dynamicCatalogs.set(key, {
        connectorType: normalizeName(connectorType),
        properties: Object.freeze({ ...properties }),
      });
    } finally {
      this.#pendingCatalogs.delete(key);
    }
  }

  async dropCatalog(name: string, ifExists = false): Promise<boolean> {
    const key = normalizeName(name);
    if (this.#activeTransactions.size > 0) throw new Error('Catalogs cannot be dropped while transactions are active');
    const connector = this.#catalogs.get(key);
    if (connector === undefined) {
      if (ifExists) return false;
      throw new Error(`Catalog ${name} does not exist`);
    }
    if (!this.#dynamicCatalogs.has(key)) throw new Error(`Catalog ${name} is configured statically`);
    await connector.close?.();
    this.#catalogs.delete(key);
    this.#dynamicCatalogs.delete(key);
    this.#informationSchemas.delete(key);
    return true;
  }

  getDynamicCatalogDefinition(name: string): DynamicCatalogDefinition | undefined {
    const definition = this.#dynamicCatalogs.get(normalizeName(name));
    if (definition === undefined) return undefined;
    return { ...definition, properties: { ...definition.properties } };
  }

  isDynamicCatalog(name: string): boolean {
    return this.#dynamicCatalogs.has(normalizeName(name));
  }

  get(name: string, transactionId?: string): Connector {
    const connector = this.#catalogs.get(normalizeName(name));
    if (connector === undefined) throw new Error(`Catalog ${name} does not exist`);
    if (transactionId === undefined) return connector;
    const transactionConnector = connector.getTransactionConnector?.(transactionId);
    if (transactionConnector === undefined) {
      throw new Error(`Catalog ${name} does not support transactions or transaction ${transactionId} is not active`);
    }
    return transactionConnector;
  }

  getForSchema(name: string, schema: string, transactionId?: string): Connector {
    const catalog = normalizeName(name);
    const connector = this.get(catalog, transactionId);
    if (normalizeName(schema) !== INFORMATION_SCHEMA_SCHEMA) return connector;
    if (transactionId !== undefined) {
      return new InformationSchemaConnector(catalog, connector, () => this.#systemRoles.listRoles());
    }
    let informationSchema = this.#informationSchemas.get(catalog);
    if (informationSchema === undefined) {
      informationSchema = new InformationSchemaConnector(catalog, connector, () => this.#systemRoles.listRoles());
      this.#informationSchemas.set(catalog, informationSchema);
    }
    return informationSchema;
  }

  async beginTransaction(transactionId: string, readOnly: boolean): Promise<void> {
    if (this.#activeTransactions.has(transactionId)) return;
    const begun: Connector[] = [];
    try {
      for (const connector of this.#catalogs.values()) {
        if (connector.beginTransaction === undefined) continue;
        await connector.beginTransaction(transactionId, readOnly);
        begun.push(connector);
      }
      this.#activeTransactions.add(transactionId);
    } catch (error) {
      await Promise.allSettled(begun.map((connector) => connector.rollbackTransaction?.(transactionId)));
      throw error;
    }
  }

  async prepareTransaction(transactionId: string): Promise<void> {
    for (const connector of this.#catalogs.values()) await connector.prepareTransaction?.(transactionId);
  }

  async commitTransaction(transactionId: string): Promise<void> {
    for (const connector of this.#catalogs.values()) await connector.commitTransaction?.(transactionId);
    this.#activeTransactions.delete(transactionId);
  }

  async rollbackTransaction(transactionId: string): Promise<void> {
    await Promise.allSettled([...this.#catalogs.values()].map((connector) => connector.rollbackTransaction?.(transactionId)));
    this.#activeTransactions.delete(transactionId);
  }

  listCatalogs(): readonly string[] {
    return [...this.#catalogs.keys()].sort();
  }

  getRoleOperations(catalog?: string): RoleOperations | undefined {
    if (catalog === undefined) return this.#systemRoles;
    const connector = this.get(catalog);
    return isRoleOperations(connector) ? connector : undefined;
  }

  getPrivilegeOperations(catalog: string): (Connector & PrivilegeOperations) | undefined {
    const connector = this.get(catalog);
    return isPrivilegeOperations(connector) ? connector : undefined;
  }

  listSystemRoles(): readonly string[] {
    return this.#systemRoles.listRoles();
  }

  listSystemRoleGrants(grantee?: SecurityPrincipal): readonly StoredRoleGrant[] {
    return this.#systemRoles.listRoleGrants(grantee);
  }
}

function isRoleOperations(connector: Connector): connector is Connector & RoleOperations {
  return connector.listRoles !== undefined
    && connector.listRoleGrants !== undefined
    && connector.createRole !== undefined
    && connector.dropRole !== undefined
    && connector.grantRoles !== undefined
    && connector.revokeRoles !== undefined;
}

function isPrivilegeOperations(connector: Connector): connector is Connector & PrivilegeOperations {
  return connector.listPrivilegeGrants !== undefined
    && connector.grantPrivileges !== undefined
    && connector.revokePrivileges !== undefined;
}

export function normalizeName(name: string): string {
  return name.toLocaleLowerCase('en-US');
}
