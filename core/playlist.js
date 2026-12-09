export class Playlist {
	constructor({
		items = [],
		order = 'sequential',
		startWith = 'first-by-name',
		lastPlayed = '',
	} = {}) {
		this._items = Array.isArray(items) ? [...items] : [];
		this._order = order;
		this._startWith = startWith;
		this._lastPlayed = lastPlayed ?? '';
		this._currentIndex = -1;
		this._shuffleOrder = [];
		this._shuffleCursor = 0;

		this.reset();
	}

	get items() {
		return this._items;
	}

	get count() {
		return this._items.length;
	}

	get hasMultiple() {
		return this._items.length > 1;
	}

	get order() {
		return this._order;
	}

	reset() {
		const n = this._items.length;
		if (n === 0) {
			this._currentIndex = -1;
			this._shuffleOrder = [];
			this._shuffleCursor = 0;
			return null;
		}

		if (n === 1) {
			this._currentIndex = 0;
			this._shuffleOrder = [0];
			this._shuffleCursor = 0;
			return this._items[0];
		}

		let startIndex = 0;
		if (this._startWith === 'random') {
			startIndex = Math.floor(Math.random() * n);
		} else if (this._startWith === 'last-played' && this._lastPlayed) {
			const idx = this._items.indexOf(this._lastPlayed);
			startIndex = idx >= 0 ? idx : 0;
		} else {
			startIndex = 0;
		}

		this._currentIndex = startIndex;
		if (this._order === 'shuffle') {
			this._buildShuffleCycle(startIndex);
		} else {
			this._shuffleOrder = [];
			this._shuffleCursor = 0;
		}

		return this._items[this._currentIndex];
	}

	_buildShuffleCycle(firstIndex = null) {
		const n = this._items.length;
		const indices = [];
		for (let i = 0; i < n; i++) {
			if (i !== firstIndex) {
				indices.push(i);
			}
		}

		for (let i = indices.length - 1; i > 0; i--) {
			const j = Math.floor(Math.random() * (i + 1));
			[indices[i], indices[j]] = [indices[j], indices[i]];
		}

		if (firstIndex !== null && firstIndex >= 0 && firstIndex < n) {
			indices.unshift(firstIndex);
		} else if (n > 1 && indices[0] === this._currentIndex) {
			[indices[0], indices[indices.length - 1]] = [indices[indices.length - 1], indices[0]];
		}

		this._shuffleOrder = indices;
		this._shuffleCursor = 0;
	}

	setOrder(order) {
		if (order === this._order) {
			return;
		}
		this._order = order;
		if (this._order === 'shuffle' && this._items.length > 1) {
			this._buildShuffleCycle(this._currentIndex >= 0 ? this._currentIndex : 0);
		} else {
			this._shuffleOrder = [];
			this._shuffleCursor = 0;
		}
	}

	setStartWith(startWith) {
		this._startWith = startWith;
	}

	current() {
		if (this._currentIndex < 0 || this._currentIndex >= this._items.length) {
			return null;
		}
		return this._items[this._currentIndex];
	}

	peekNext() {
		const n = this._items.length;
		if (n === 0) {
			return null;
		}
		if (n === 1) {
			return this._items[0];
		}

		if (this._order === 'shuffle') {
			if (this._shuffleOrder.length !== n) {
				return this._items[(this._currentIndex + 1) % n];
			}
			const nextCursor = this._shuffleCursor + 1;
			if (nextCursor < this._shuffleOrder.length) {
				return this._items[this._shuffleOrder[nextCursor]];
			}
			return null;
		}

		if (this._order === 'random') {
			return null;
		}

		return this._items[(this._currentIndex + 1) % n];
	}

	next() {
		const n = this._items.length;
		if (n === 0) {
			return null;
		}
		if (n === 1) {
			this._currentIndex = 0;
			return this._items[0];
		}

		if (this._order === 'shuffle') {
			if (this._shuffleOrder.length !== n) {
				this._buildShuffleCycle(this._currentIndex >= 0 ? this._currentIndex : 0);
			}
			this._shuffleCursor++;
			if (this._shuffleCursor >= this._shuffleOrder.length) {
				this._buildShuffleCycle(null);
			}
			this._currentIndex = this._shuffleOrder[this._shuffleCursor];
			return this._items[this._currentIndex];
		}

		if (this._order === 'random') {
			let nextIdx = Math.floor(Math.random() * n);
			if (nextIdx === this._currentIndex) {
				nextIdx = (nextIdx + 1 + Math.floor(Math.random() * (n - 1))) % n;
			}
			this._currentIndex = nextIdx;
			return this._items[this._currentIndex];
		}

		this._currentIndex = (this._currentIndex + 1) % n;
		return this._items[this._currentIndex];
	}

	previous() {
		const n = this._items.length;
		if (n === 0) {
			return null;
		}
		if (n === 1) {
			this._currentIndex = 0;
			return this._items[0];
		}

		if (this._order === 'shuffle' && this._shuffleOrder.length === n) {
			this._shuffleCursor = (this._shuffleCursor - 1 + n) % n;
			this._currentIndex = this._shuffleOrder[this._shuffleCursor];
			return this._items[this._currentIndex];
		}

		this._currentIndex = (this._currentIndex - 1 + n) % n;
		return this._items[this._currentIndex];
	}
}
