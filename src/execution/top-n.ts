interface Entry<T> {
  readonly value: T;
  readonly position: number;
}

// The worst retained row sits at the root. Later rows lose ties so the result
// matches a stable Array.sort followed by slice, even after heap replacements.
export class TopN<T> {
  private readonly heap: Entry<T>[] = [];
  private nextPosition = 0;

  constructor(
    private readonly capacity: number,
    private readonly compare: (left: T, right: T) => number,
  ) {}

  get size(): number {
    return this.heap.length;
  }

  add(value: T): void {
    const position = this.nextPosition++;
    if (position < this.capacity) {
      this.heap.push({ value, position });
      return;
    }
    // Delay heap construction until there are actually rows to discard.
    if (position === this.capacity) {
      for (let i = Math.floor(this.heap.length / 2) - 1; i >= 0; i--) this.siftDown(i);
    }
    if (this.heap.length === 0 || this.compare(value, this.heap[0]!.value) >= 0) return;
    this.heap[0] = { value, position };
    this.siftDown(0);
  }

  sorted(): T[] {
    return this.heap.toSorted((a, b) => this.order(a, b)).map(entry => entry.value);
  }

  private order(a: Entry<T>, b: Entry<T>): number {
    return this.compare(a.value, b.value) || a.position - b.position;
  }

  private siftDown(index: number): void {
    const entry = this.heap[index]!;
    while (index * 2 + 1 < this.heap.length) {
      let child = index * 2 + 1;
      if (child + 1 < this.heap.length && this.order(this.heap[child + 1]!, this.heap[child]!) > 0) child++;
      if (this.order(entry, this.heap[child]!) >= 0) break;
      this.heap[index] = this.heap[child]!;
      index = child;
    }
    this.heap[index] = entry;
  }
}
