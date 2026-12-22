export class QueryCapacityError extends Error {
  constructor(maximumQueries: number) {
    super(
      `Query manager reached its limit of ${maximumQueries} retained queries`,
    );
    this.name = 'QueryCapacityError';
  }
}

export class SqlParseError extends Error {
  constructor(
    message: string,
    readonly position: number,
  ) {
    super(`${message} at position ${position}`);
    this.name = 'SqlParseError';
  }
}
