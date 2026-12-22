import { TrinoSqlError } from '../sql/errors.js';
import type { QuantileValueType } from '../types.js';

const sign = 1n << 63n;
const minimum = -sign;
const maximum = sign - 1n;
const zeroWeight = 1e-5;

// Trino orders floating-point values by their sortable IEEE 754 representation.
export function quantileToLong(value: number | bigint, type: QuantileValueType): bigint {
  if (type === 'bigint') return BigInt(value);
  const buffer = Buffer.allocUnsafe(8);
  if (type === 'real') {
    if (Number.isNaN(Number(value))) buffer.writeUInt32BE(0x7fc00000);
    else buffer.writeFloatBE(Math.fround(Number(value)));
    const bits = buffer.readInt32BE();
    return BigInt(bits ^ ((bits >> 31) & 0x7fffffff));
  }
  if (Number.isNaN(Number(value))) buffer.writeBigUInt64BE(0x7ff8000000000000n);
  else buffer.writeDoubleBE(Number(value));
  const bits = buffer.readBigInt64BE();
  return bits ^ ((bits >> 63n) & maximum);
}

export function longToQuantile(value: bigint, type: QuantileValueType): number | bigint {
  if (type === 'bigint') return value;
  const buffer = Buffer.allocUnsafe(8);
  if (type === 'real') {
    const bits = Number(BigInt.asIntN(32, value));
    buffer.writeInt32BE(bits ^ ((bits >> 31) & 0x7fffffff));
    return buffer.readFloatBE();
  }
  buffer.writeBigInt64BE(value ^ ((value >> 63n) & maximum));
  return buffer.readDoubleBE();
}

interface Node {
  readonly bits: bigint;
  readonly level: number;
  count: number;
  left?: Node | undefined;
  right?: Node | undefined;
}

function inSubtree(a: bigint, b: bigint, level: number): boolean {
  return level === 64 || (a >> BigInt(level)) === (b >> BigInt(level));
}

function branch(bits: bigint, level: number): boolean {
  return (bits & (1n << BigInt(level - 1))) !== 0n;
}

function siblings(first: Node, second: Node): Node {
  const level = (first.bits ^ second.bits).toString(2).length;
  const parent: Node = { bits: first.bits, level, count: 0 };
  if (branch(first.bits, level)) {
    parent.left = second;
    parent.right = first;
  } else {
    parent.left = first;
    parent.right = second;
  }
  return parent;
}

function insert(node: Node | undefined, bits: bigint, count: number): Node {
  if (node === undefined) return { bits, level: 0, count };
  if (!inSubtree(bits, node.bits, node.level)) return siblings(node, { bits, level: 0, count });
  if (node.level === 0) {
    node.count += count;
    return node;
  }
  if (branch(bits, node.level)) node.right = insert(node.right, bits, count);
  else node.left = insert(node.left, bits, count);
  return node;
}

function copy(node: Node | undefined): Node | undefined {
  if (node === undefined) return undefined;
  const result: Node = { bits: node.bits, level: node.level, count: node.count };
  if (node.left !== undefined) result.left = copy(node.left);
  if (node.right !== undefined) result.right = copy(node.right);
  return result;
}

function mergeNodes(node: Node | undefined, other: Node | undefined): Node | undefined {
  if (other === undefined) return node;
  if (node === undefined) return copy(other);
  if (!inSubtree(node.bits, other.bits, Math.max(node.level, other.level))) return siblings(node, copy(other)!);
  if (node.level > other.level) {
    if (branch(other.bits, node.level)) node.right = mergeNodes(node.right, other);
    else node.left = mergeNodes(node.left, other);
    return node;
  }
  if (node.level < other.level) {
    const result: Node = { bits: other.bits, level: other.level, count: other.count };
    if (branch(node.bits, other.level)) {
      result.left = copy(other.left);
      result.right = mergeNodes(node, other.right);
    } else {
      result.left = mergeNodes(node, other.left);
      result.right = copy(other.right);
    }
    return result;
  }
  node.count += other.count;
  node.left = mergeNodes(node.left, other.left);
  node.right = mergeNodes(node.right, other.right);
  return node;
}

function remove(node: Node): Node | undefined {
  if (node.left !== undefined && node.right !== undefined) {
    node.count = 0;
    return node;
  }
  return node.left ?? node.right;
}

function compress(node: Node | undefined, bound: number): void {
  if (node === undefined) return;
  compress(node.left, bound);
  compress(node.right, bound);
  const left = node.left;
  const right = node.right;
  const leftCount = left?.count ?? 0;
  const rightCount = right?.count ?? 0;
  const shouldCompress = node.count + leftCount + rightCount < bound;
  if (left !== undefined && (shouldCompress || leftCount < zeroWeight)) {
    node.left = remove(left);
    node.count += leftCount;
  }
  if (right !== undefined && (shouldCompress || rightCount < zeroWeight)) {
    node.right = remove(right);
    node.count += rightCount;
  }
}

function visit(node: Node | undefined, callback: (node: Node) => boolean): boolean {
  if (node === undefined) return true;
  return visit(node.left, callback) && visit(node.right, callback) && callback(node);
}

function upperBound(node: Node): bigint {
  const mask = node.level === 0 ? 0n : (1n << BigInt(node.level)) - 1n;
  return BigInt.asIntN(64, (node.bits | mask) ^ sign);
}

function invalidDigest(message = 'Invalid Q-Digest'): never {
  throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', message);
}

// Based on the Apache-licensed Airlift 451 QuantileDigest.
export class QuantileDigest {
  private root: Node | undefined;
  private total = 0;
  private min = maximum;
  private max = minimum;
  private alpha = 0;
  private landmark = 0n;

  constructor(private readonly maxError = 0.01) {
    if (!(maxError >= 0 && maxError <= 1)) invalidDigest('maxError must be in range [0, 1]');
  }

  private compressionFactor(): number {
    if (this.root === undefined) return 1;
    return Math.max(1, Math.min(2147483647, Math.floor((this.root.level + 1) / this.maxError)));
  }

  private compress(): void {
    compress(this.root, Math.floor(this.total / this.compressionFactor()));
    if (this.root !== undefined && this.root.count < zeroWeight) this.root = remove(this.root);
  }

  add(value: bigint, weight: number): void {
    if (!(weight > 0)) invalidDigest('weight must be > 0');
    if (value < this.min) this.min = value;
    if (value > this.max) this.max = value;
    const previous = this.total;
    if (weight >= zeroWeight) {
      this.root = insert(this.root, BigInt.asUintN(64, value ^ sign), weight);
      this.total += weight;
    }
    const factor = this.compressionFactor();
    if (Math.floor(previous / factor) !== Math.floor(this.total / factor)) this.compress();
  }

  private rescale(landmark: bigint): void {
    const factor = Math.exp(this.alpha * Number(landmark - this.landmark));
    this.total /= factor;
    visit(this.root, (node) => {
      node.count /= factor;
      return true;
    });
    this.landmark = landmark;
  }

  merge(other: QuantileDigest): void {
    if (this.alpha !== other.alpha) invalidDigest(`Expected QuantileDigest to have alpha ${this.alpha}, but was ${other.alpha}`);
    if (this.alpha !== 0) {
      let target = this.landmark > other.landmark ? this.landmark : other.landmark;
      const now = BigInt(Math.floor(Date.now() / 1000));
      if (now - target >= 50n) target = now;
      if (this.landmark !== target) this.rescale(target);
      if (other.landmark !== target) other.rescale(target);
    }
    this.root = mergeNodes(this.root, other.root);
    this.total += other.total;
    if (other.min < this.min) this.min = other.min;
    if (other.max > this.max) this.max = other.max;
    this.compress();
  }

  valueAt(quantile: number): bigint {
    if (!(quantile >= 0 && quantile <= 1)) invalidDigest('quantile must be between [0,1]');
    let sum = 0;
    let result = this.max;
    visit(this.root, (node) => {
      sum += node.count;
      if (sum > quantile * this.total) {
        const upper = upperBound(node);
        result = upper < this.max ? upper : this.max;
        return false;
      }
      return true;
    });
    return result;
  }

  quantileAt(value: bigint): number | null {
    if (this.total === 0 || value < this.min || value > this.max) return null;
    let sum = 0;
    visit(this.root, (node) => {
      if (value <= upperBound(node)) return false;
      sum += node.count;
      return true;
    });
    return sum / this.total;
  }

  serialize(): Uint8Array {
    this.compress();
    const nodes: Node[] = [];
    visit(this.root, (node) => {
      nodes.push(node);
      return true;
    });
    const bytes = Buffer.allocUnsafe(45 + nodes.length * 17);
    bytes[0] = 0;
    bytes.writeDoubleLE(this.maxError, 1);
    bytes.writeDoubleLE(this.alpha, 9);
    bytes.writeBigInt64LE(this.landmark, 17);
    bytes.writeBigInt64LE(this.min, 25);
    bytes.writeBigInt64LE(this.max, 33);
    bytes.writeInt32LE(nodes.length, 41);
    nodes.forEach((node, index) => {
      const offset = 45 + index * 17;
      bytes[offset] = (Math.max(node.level - 1, 0) << 2) | (node.left === undefined ? 0 : 1) | (node.right === undefined ? 0 : 2);
      bytes.writeDoubleLE(node.count, offset + 1);
      bytes.writeBigUInt64LE(node.bits, offset + 9);
    });
    return Uint8Array.from(bytes);
  }

  static deserialize(value: Uint8Array): QuantileDigest {
    try {
      const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      if (bytes.length < 45 || bytes[0] !== 0) invalidDigest('Invalid format');
      const digest = new QuantileDigest(bytes.readDoubleLE(1));
      digest.alpha = bytes.readDoubleLE(9);
      if (!Number.isFinite(digest.alpha) || digest.alpha < 0) invalidDigest('Invalid decay factor');
      digest.landmark = bytes.readBigInt64LE(17);
      digest.min = bytes.readBigInt64LE(25);
      digest.max = bytes.readBigInt64LE(33);
      const count = bytes.readInt32LE(41);
      if (count < 0 || count > Math.floor((bytes.length - 45) / 17)) invalidDigest('Invalid node count');
      const stack: Node[] = [];
      for (let index = 0; index < count; index++) {
        const offset = 45 + index * 17;
        const flags = bytes[offset]!;
        const hasLeft = (flags & 1) !== 0;
        const hasRight = (flags & 2) !== 0;
        const node: Node = {
          bits: bytes.readBigUInt64LE(offset + 9),
          level: (flags >>> 2) + (hasLeft || hasRight ? 1 : 0),
          count: bytes.readDoubleLE(offset + 1),
        };
        if (hasRight) {
          const right = stack.pop();
          if (right === undefined) invalidDigest('Invalid right child');
          node.right = right;
        }
        if (hasLeft) {
          const left = stack.pop();
          if (left === undefined) invalidDigest('Invalid left child');
          node.left = left;
        }
        digest.total += node.count;
        stack.push(node);
      }
      if (stack.length > 1) invalidDigest('Tree is corrupted. Expected a single root node');
      digest.root = stack.pop();
      return digest;
    } catch (error) {
      if (error instanceof TrinoSqlError) throw error;
      return invalidDigest(error instanceof Error ? error.message : 'Invalid Q-Digest');
    }
  }
}
