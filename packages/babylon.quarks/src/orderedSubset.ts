/** Some of a collection's items, kept in the collection's order while they come and go. @internal */
export class OrderedSubset<T> {
    readonly items: T[] = [];

    /** @param compare - Below zero when `a` stands before `b` in the collection, zero for one item only. */
    constructor(private readonly compare: (a: T, b: T) => number) {}

    /** Takes `item` in or leaves it out. */
    set(item: T, included: boolean): void {
        const index = this.search(item, 0);
        if (included === (this.items[index] === item)) {
            return;
        }
        if (included) {
            this.items.splice(index, 0, item);
        } else {
            this.items.splice(index, 1);
        }
    }

    /** The first past where `item` stands, whether or not it is still in. */
    after(item: T): T | undefined {
        return this.items[this.search(item, 1)];
    }

    /** How many items stand before `item`; at `past` 1, `item` counts too. */
    private search(item: T, past: 0 | 1): number {
        let index = 0;
        for (let end = this.items.length; index < end;) {
            const middle = (index + end) >> 1;
            if (this.compare(this.items[middle], item) < past) {
                index = middle + 1;
            } else {
                end = middle;
            }
        }
        return index;
    }
}
