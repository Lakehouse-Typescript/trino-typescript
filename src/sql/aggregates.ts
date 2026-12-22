const names = new Set([
  'count', 'count_if', 'sum', 'avg', 'min', 'max', 'bool_and', 'bool_or', 'every',
  'arbitrary', 'any_value', 'array_agg', 'approx_distinct', 'approx_set', 'merge', 'tdigest_agg', 'qdigest_agg', 'make_set_digest', 'merge_set_digest', 'approx_percentile', 'approx_most_frequent', 'numeric_histogram',
  'geometric_mean', 'listagg', 'reduce_agg',
  'bitwise_and_agg', 'bitwise_or_agg', 'bitwise_xor_agg',
  'min_by', 'max_by', 'map_agg', 'multimap_agg', 'map_union', 'histogram', 'checksum',
  'variance', 'var_samp', 'var_pop', 'stddev', 'stddev_samp', 'stddev_pop', 'skewness', 'kurtosis',
  'corr', 'covar_pop', 'covar_samp', 'regr_slope', 'regr_intercept',
  'convex_hull_agg', 'geometry_collect_agg', 'geometry_union_agg', 'spatial_partitioning',
]);

const singleStatistics = new Set(['variance', 'var_samp', 'var_pop', 'stddev', 'stddev_samp', 'stddev_pop', 'skewness', 'kurtosis']);
const pairedStatistics = new Set(['corr', 'covar_pop', 'covar_samp', 'regr_slope', 'regr_intercept']);

export function isSingleStatistic(name: string): boolean {
  return singleStatistics.has(name);
}

export function isPairedStatistic(name: string): boolean {
  return pairedStatistics.has(name);
}

export function isAggregateFunction(name: string): boolean {
  return names.has(name.toLowerCase());
}

export function validAggregateArity(name: string, count: number): boolean {
  if (isPairedStatistic(name.toLowerCase())) return count === 2;
  switch (name.toLowerCase()) {
    case 'count': return count <= 1;
    case 'approx_distinct': return count === 1 || count === 2;
    case 'tdigest_agg': return count === 1 || count === 2;
    case 'qdigest_agg': return count >= 1 && count <= 3;
    case 'make_set_digest':
    case 'merge_set_digest': return count === 1;
    case 'approx_set':
    case 'merge': return count === 1;
    case 'approx_percentile': return count === 2 || count === 3;
    case 'approx_most_frequent': return count === 3;
    case 'numeric_histogram': return count === 2 || count === 3;
    case 'reduce_agg': return count === 4;
    case 'min_by':
    case 'max_by': return count === 2 || count === 3;
    case 'min':
    case 'max': return count === 1 || count === 2;
    case 'map_agg':
    case 'multimap_agg': return count === 2;
    default: return count === 1;
  }
}
