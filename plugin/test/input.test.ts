import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { systemClock } from '../src/clock';
import { LONG_PRESS_MS, PressTracker } from '../src/input/press';
import { RotationAccumulator } from '../src/input/rotation';

beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
afterEach(() => vi.useRealTimers());

describe('long press', () => {
	it('short press when released before the threshold', () => {
		const t = new PressTracker(systemClock);
		const onLong = vi.fn();
		t.down('k', onLong);
		vi.advanceTimersByTime(LONG_PRESS_MS - 1);
		expect(t.up('k')).toBe('short');
		vi.advanceTimersByTime(1000);
		expect(onLong).not.toHaveBeenCalled();
	});

	it('long action fires while held and the release is swallowed', () => {
		const t = new PressTracker(systemClock);
		const onLong = vi.fn();
		t.down('k', onLong);
		vi.advanceTimersByTime(LONG_PRESS_MS);
		expect(onLong).toHaveBeenCalledTimes(1);
		expect(t.up('k')).toBe('long');
		expect(t.up('k')).toBe('none');
	});

	it('keys are independent and cancel clears a pending long press', () => {
		const t = new PressTracker(systemClock);
		const a = vi.fn();
		const b = vi.fn();
		t.down('a', a);
		t.down('b', b);
		t.cancel('a');
		vi.advanceTimersByTime(LONG_PRESS_MS);
		expect(a).not.toHaveBeenCalled();
		expect(b).toHaveBeenCalled();
		expect(t.up('a')).toBe('none');
	});
});

describe('rotation accumulator', () => {
	function deferred() {
		let resolve!: () => void;
		const promise = new Promise<void>((r) => (resolve = r));
		return { promise, resolve };
	}

	it('dispatches the first tick at once', () => {
		const sent: number[] = [];
		const acc = new RotationAccumulator((d) => void sent.push(d), systemClock);
		acc.add(1);
		expect(sent).toEqual([1]);
	});

	it('sums ticks while a dispatch is in flight', async () => {
		const sent: number[] = [];
		let pending = deferred();
		const acc = new RotationAccumulator((d) => {
			sent.push(d);
			return pending.promise;
		}, systemClock);
		acc.add(1);
		acc.add(1);
		acc.add(2);
		acc.add(-1);
		expect(sent).toEqual([1]);
		const first = pending;
		pending = deferred();
		first.resolve();
		await vi.advanceTimersByTimeAsync(100);
		expect(sent).toEqual([1, 2]);
		pending.resolve();
		await vi.advanceTimersByTimeAsync(100);
		expect(sent).toEqual([1, 2]);
	});

	it('caps a fast spin and drops the excess', async () => {
		const sent: number[] = [];
		const gate = deferred();
		const acc = new RotationAccumulator((d) => {
			sent.push(d);
			return sent.length === 1 ? gate.promise : undefined;
		}, systemClock, { maxStep: 5 });
		acc.add(-1);
		for (let i = 0; i < 40; i++) acc.add(-1);
		gate.resolve();
		await vi.advanceTimersByTimeAsync(1000);
		expect(sent).toEqual([-1, -5]);
	});

	it('keeps dispatches at least the minimum interval apart', async () => {
		const at: number[] = [];
		const acc = new RotationAccumulator(() => void at.push(Date.now()), systemClock, { minIntervalMs: 60 });
		acc.add(1);
		await vi.advanceTimersByTimeAsync(0);
		acc.add(1);
		acc.add(1);
		await vi.advanceTimersByTimeAsync(200);
		expect(at).toHaveLength(2);
		expect((at[1] as number) - (at[0] as number)).toBeGreaterThanOrEqual(60);
	});

	it('a full reversal while busy sends nothing; a throwing dispatch does not jam it', async () => {
		const sent: number[] = [];
		const acc = new RotationAccumulator((d) => {
			sent.push(d);
			if (sent.length === 1) throw new Error('nope');
		}, systemClock);
		acc.add(1);
		acc.add(2);
		acc.add(-2);
		await vi.advanceTimersByTimeAsync(100);
		acc.add(3);
		await vi.advanceTimersByTimeAsync(100);
		expect(sent).toEqual([1, 3]);
	});
});
