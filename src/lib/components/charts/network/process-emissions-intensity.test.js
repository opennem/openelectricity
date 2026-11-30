import { describe, it, expect } from 'vitest';
import {
	processEmissionsIntensity,
	selectIntensityComponents,
	deriveIntensityDisplayRows
} from './process-emissions-intensity.js';

/**
 * @param {string} metric
 * @param {Array<{ fueltech: string, values: Array<[string, number | null]> }>} seriesDefs
 */
function metricEntry(metric, seriesDefs) {
	return {
		metric,
		results: seriesDefs.map(({ fueltech, values }) => ({
			name: `${metric}_NSW1|${fueltech}`,
			columns: { fueltech },
			data: values
		}))
	};
}

/** @param {Record<string, any>} row */
const withoutTotal = ({ total_energy_mwh: _total, ...row }) => row;

const T0 = '2026-08-05T12:00:00+10:00';
const T1 = '2026-08-05T12:05:00+10:00';

describe('processEmissionsIntensity', () => {
	it('emits summed component series with a power basis converted to MWh', () => {
		const response = {
			data: [
				metricEntry('emissions', [
					{
						fueltech: 'coal_black',
						values: [
							[T0, 60],
							[T1, 66]
						]
					},
					{
						fueltech: 'gas_ccgt',
						values: [
							[T0, 12],
							[T1, 6]
						]
					},
					{
						fueltech: 'wind',
						values: [
							[T0, 0],
							[T1, 0]
						]
					}
				]),
				metricEntry('power', [
					{
						fueltech: 'coal_black',
						values: [
							[T0, 6000],
							[T1, 6600]
						]
					},
					{
						fueltech: 'wind',
						values: [
							[T0, 1200],
							[T1, 1200]
						]
					}
				])
			]
		};

		const result = processEmissionsIntensity(response, { intervalHours: 5 / 60 });
		expect(result).not.toBeNull();
		expect(result?.seriesNames).toEqual(['emissions', 'energy_mwh']);
		expect(result?.data).toHaveLength(2);
		// Emissions: 60 + 12 + 0 = 72 t; energy: (6000 + 1200) MW × (5/60) h = 600 MWh
		expect(result?.data[0].emissions).toBe(72);
		expect(result?.data[0].energy_mwh).toBeCloseTo(600, 6);
	});

	it('passes an energy basis through without conversion', () => {
		const response = {
			data: [
				metricEntry('emissions', [{ fueltech: 'coal_black', values: [[T0, 500]] }]),
				metricEntry('energy', [{ fueltech: 'coal_black', values: [[T0, 700]] }])
			]
		};
		const result = processEmissionsIntensity(response, { intervalHours: 24 });
		expect(result?.data[0].energy_mwh).toBe(700);
	});

	it('excludes the aggregate battery series from both sides', () => {
		const response = {
			data: [
				metricEntry('emissions', [
					{ fueltech: 'coal_black', values: [[T0, 100]] },
					{ fueltech: 'battery', values: [[T0, 999]] }
				]),
				metricEntry('power', [
					{ fueltech: 'coal_black', values: [[T0, 1200]] },
					{ fueltech: 'battery', values: [[T0, 9999]] }
				])
			]
		};
		const result = processEmissionsIntensity(response, { intervalHours: 1 });
		expect(result?.data[0].emissions).toBe(100);
		expect(result?.data[0].energy_mwh).toBe(1200);
	});

	it('applies grouping membership and hidden groups to both ratio components', () => {
		const response = {
			data: [
				metricEntry('emissions', [
					{ fueltech: 'coal_black', values: [[T0, 100]] },
					{ fueltech: 'wind', values: [[T0, 0]] },
					{ fueltech: 'unmapped_source', values: [[T0, 999]] }
				]),
				metricEntry('power', [
					{ fueltech: 'coal_black', values: [[T0, 100]] },
					{ fueltech: 'wind', values: [[T0, 200]] },
					{ fueltech: 'unmapped_source', values: [[T0, 999]] }
				])
			]
		};

		const result = processEmissionsIntensity(response, {
			intervalHours: 1,
			groupMap: { coal: ['coal_black'], wind: ['wind'] },
			excludedGroups: ['coal']
		});

		expect(result?.data[0].emissions).toBe(0);
		expect(result?.data[0].energy_mwh).toBe(200);
		expect(deriveIntensityDisplayRows(result?.data ?? [])[0].intensity).toBe(0);
	});

	it('returns null when either component is missing', () => {
		const emissionsOnly = {
			data: [metricEntry('emissions', [{ fueltech: 'coal_black', values: [[T0, 1]] }])]
		};
		expect(processEmissionsIntensity(emissionsOnly, { intervalHours: 1 })).toBeNull();
		expect(processEmissionsIntensity({ data: [] }, { intervalHours: 1 })).toBeNull();
	});
});

describe('deriveIntensityDisplayRows', () => {
	it('computes kgCO₂e/MWh as a ratio of sums', () => {
		const rows = [{ date: new Date(0), time: 0, emissions: 72, energy_mwh: 600 }];
		expect(deriveIntensityDisplayRows(rows)[0].intensity).toBeCloseTo(120, 6);
	});

	it('nulls buckets without positive energy', () => {
		const rows = [
			{ date: new Date(0), time: 0, emissions: 10, energy_mwh: 0 },
			{ date: new Date(1), time: 1, emissions: null, energy_mwh: 500 }
		];
		const derived = deriveIntensityDisplayRows(rows);
		expect(derived[0].intensity).toBeNull();
		expect(derived[1].intensity).toBeNull();
	});

	it('nulls buckets below 0.5% of total generation in the same bucket', () => {
		// A 5-minute bucket at 0.02 MW (≈ 0.0017 MWh) still carrying 0.49 t of
		// emissions would read ~290,000 kgCO₂e/MWh.
		const rows = [
			{ date: new Date(0), time: 0, emissions: 0.4879, energy_mwh: 0.02 / 12, total_energy_mwh: 100 },
			{ date: new Date(1), time: 1, emissions: 0.5, energy_mwh: 1, total_energy_mwh: 100 }
		];
		const derived = deriveIntensityDisplayRows(rows);
		expect(derived[0].intensity).toBeNull();
		expect(derived[1].intensity).toBe(500); // exactly 1% of the total is kept
	});

	it('gives a bucket the same value whatever window it is shown in', () => {
		const idle = { date: new Date(1), time: 1, emissions: 0.01, energy_mwh: 0.02, total_energy_mwh: 2 };
		const peak = { date: new Date(2), time: 2, emissions: 50, energy_mwh: 100, total_energy_mwh: 200 };
		const alone = deriveIntensityDisplayRows([idle])[0].intensity;
		const withPeak = deriveIntensityDisplayRows([idle, peak])[0].intensity;
		expect(alone).toBe(500);
		expect(withPeak).toBe(alone);
	});

	it('keeps the energy > 0 rule for rows without a total', () => {
		const derived = deriveIntensityDisplayRows([
			{ date: new Date(0), time: 0, emissions: 1, energy_mwh: 0.001 }
		]);
		expect(derived[0].intensity).toBe(1e6);
	});
});

describe('cached intensity selection', () => {
	it.each(['power', 'energy'])(
		'filters both %s components without reprocessing the response',
		(basis) => {
			const response = {
				data: [
					metricEntry('emissions', [
						{
							fueltech: 'coal_black',
							values: [
								[T0, 100],
								[T1, null]
							]
						},
						{
							fueltech: 'wind',
							values: [
								[T0, 0],
								[T1, 0]
							]
						}
					]),
					metricEntry(basis, [
						{
							fueltech: 'coal_black',
							values: [
								[T0, 100],
								[T1, 100]
							]
						},
						{
							fueltech: 'wind',
							values: [
								[T0, 200],
								[T1, null]
							]
						}
					])
				]
			};
			const config = { intervalHours: 0.5, groupMap: { coal: ['coal_black'], wind: ['wind'] } };
			const cached = processEmissionsIntensity(response, { ...config, retainGroups: true });
			if (!cached) throw new Error('Expected grouped components');
			const original = structuredClone(cached);
			for (const excludedGroups of [[], ['coal'], ['wind'], []]) {
				const { data, ...meta } = selectIntensityComponents(cached, excludedGroups);
				const expected = processEmissionsIntensity(response, { ...config, excludedGroups });
				expect(data.map(withoutTotal)).toEqual(expected?.data);
				expect(meta.seriesNames).toEqual([...(expected?.seriesNames ?? []), 'total_energy_mwh']);
			}
			expect(
				deriveIntensityDisplayRows(selectIntensityComponents(cached, ['coal', 'wind']).data).map(
					(row) => row.intensity
				)
			).toEqual([null, null]);
			expect(cached).toEqual(original);
		}
	);

	it('passes ungrouped components through unfiltered', () => {
		const response = {
			data: [
				metricEntry('emissions', [{ fueltech: 'coal_black', values: [[T0, 100]] }]),
				metricEntry('power', [{ fueltech: 'coal_black', values: [[T0, 200]] }])
			]
		};
		const cached = processEmissionsIntensity(response, { intervalHours: 0.5, retainGroups: true });
		if (!cached) throw new Error('Expected components');
		expect(cached.seriesNames).toEqual(['emissions', 'energy_mwh']);
		expect(selectIntensityComponents(cached, ['coal']).data.map(withoutTotal)).toEqual(cached.data);
	});

	it('totals generation across every group before the visibility filter', () => {
		const response = {
			data: [
				metricEntry('emissions', [
					{ fueltech: 'gas_ocgt', values: [[T0, 0.49]] },
					{ fueltech: 'wind', values: [[T0, 0]] }
				]),
				metricEntry('power', [
					{ fueltech: 'gas_ocgt', values: [[T0, 0.02]] },
					{ fueltech: 'wind', values: [[T0, 1000]] },
					{ fueltech: 'battery_charging', values: [[T0, -300]] }
				])
			]
		};
		const groupMap = { gas: ['gas_ocgt'], wind: ['wind'], battery: ['battery_charging'] };
		const cached = processEmissionsIntensity(response, {
			intervalHours: 1 / 12,
			groupMap,
			retainGroups: true
		});
		if (!cached) throw new Error('Expected grouped components');
		const gasOnly = selectIntensityComponents(cached, ['wind', 'battery']);
		expect(gasOnly.data[0].total_energy_mwh).toBeCloseTo(1000.02 / 12); // loads excluded
		expect(deriveIntensityDisplayRows(gasOnly.data)[0].intensity).toBeNull();
	});
});
