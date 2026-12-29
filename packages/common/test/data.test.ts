import { describe, expect, it } from 'vitest';
import {
    cartesianDataSeriesToChartJSDatasets,
    computeCartesianDataSeries,
    computeDiscreteDataSeries,
    computeRadarDataSeries,
    computeSampledDataSeries
} from '../src/lib/chart-data';
import { aggregateData, countDiscreteData } from '../src/lib/data-transforms';
import { computeSortRanking, filterOutKeys, getNumberWithOrdinal, getRankedStyle, sortDictionaryValues } from '../src/lib/util';

const rows = [
    { team: '973', fuel: 10, climb: 1 },
    { team: '254', fuel: 30, climb: 3 },
    { team: '973', fuel: 20, climb: 2 }
];
const average = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;

describe('data transforms', () => {
    it('aggregates every other column by group', () => {
        const byTeam = Object.fromEntries(aggregateData(rows, 'team', average).map((r: any) => [r.team, r]));
        expect(byTeam).toEqual({ '973': { team: '973', fuel: 15, climb: 1.5 }, '254': { team: '254', fuel: 30, climb: 3 } });
        expect(aggregateData([], 'team', average)).toEqual([]);
        expect(aggregateData(null, 'team', average)).toEqual([]);
    });

    it('counts values', () => {
        const counted = countDiscreteData([{ card: 'red' }, { card: 'none' }, { card: 'red' }], 'kind', 'card');
        expect(counted).toEqual([{ kind: 'red', card: 2 }, { kind: 'none', card: 1 }]);
    });
});

describe('chart series', () => {
    it('sorts highest first, normalizes, and limits', () => {
        const series = computeDiscreteDataSeries(rows, 'team', 'fuel', true, true, 2);
        expect(series.labels).toEqual(['254', '973']);
        expect(series.y[0]).toBeCloseTo(0.5);
        expect(series.y[1]).toBeCloseTo(1 / 3);
    });

    it('keeps the data order when not sorted, and survives an all-zero total', () => {
        const zero = [{ team: 'a', fuel: 0 }, { team: 'b', fuel: 0 }];
        expect(computeDiscreteDataSeries(zero, 'team', 'fuel', false, true)).toMatchObject({ labels: ['a', 'b'], y: [0, 0] });
    });

    it('groups samples by key, sorted by their mean', () => {
        const [series] = computeSampledDataSeries(rows, 'team', 'fuel', true);
        expect(series).toMatchObject({ labels: ['254', '973'], values: [[30], [10, 20]] });
    });

    it('turns x and y columns into points', () => {
        const series = computeCartesianDataSeries(rows, 'fuel', 'climb', 'team');
        expect(cartesianDataSeriesToChartJSDatasets([series])).toEqual([
            { label: 'climb', data: [{ x: 10, y: 1 }, { x: 30, y: 3 }, { x: 20, y: 2 }] }
        ]);
        expect(cartesianDataSeriesToChartJSDatasets([])).toEqual([]);
    });

    it('makes one radar series per compared item', () => {
        const dims = [{ name: 'fuel' }, { name: 'climb' }];
        expect(computeRadarDataSeries(rows, 'team', ['254'], dims)).toEqual([{ labels: ['fuel', 'climb'], name: '254', y: [30, 3] }]);
        expect(computeRadarDataSeries(rows, 'team', [], dims)).toEqual([]);
    });
});

describe('util', () => {
    it('ranks numbers numerically, lists by mean, and text alphabetically', () => {
        expect(computeSortRanking(9, 10, false)).toBeLessThan(0);
        expect(computeSortRanking(9, 10, true)).toBeGreaterThan(0);
        expect(computeSortRanking([1, 3], [5], true)).toBeGreaterThan(0);
        expect(computeSortRanking('a', 'b', false)).toBeLessThan(0);
        expect(sortDictionaryValues({ a: 1, b: 10, c: 9 })).toEqual([['b', 10], ['c', 9], ['a', 1]]);
    });

    it('names ordinals, including the teens', () => {
        expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 101, 111].map(getNumberWithOrdinal)).toEqual([
            '1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '101st', '111th'
        ]);
    });

    it('colors the top green, the bottom red, and the middle not at all', () => {
        expect(getRankedStyle(0).color).toBe('rgb(0, 255, 0)');
        expect(getRankedStyle(1).color).toBe('rgb(255, 0, 0)');
        expect(getRankedStyle(0.5)).toEqual({});
    });

    it('filters keys out without touching the original', () => {
        const data = { a: 1, b: 2 };
        expect(filterOutKeys(data, ['a'])).toEqual({ b: 2 });
        expect(data).toEqual({ a: 1, b: 2 });
    });
});
